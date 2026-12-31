import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { isAddress, zeroAddress } from "viem";
import type { Address } from "viem";
import { getDiscoveryManifest, getHealth, getLlmsTxt, USDC_ADDRESS } from "./discovery";
import {
  createQuote, encodeReceipt, PaymentConfigError, paymentRequired, readPayment, readPaymentConfig, verifyAndSettle,
} from "./payment";
import type { Bindings } from "./payment";
import { checkTokenRisk, flagUnknownContract } from "./risk";
import { readJson, withDeadline } from "./http";

const app = new Hono<{ Bindings: Bindings; Variables: { paymentStage: string } }>();

app.use("*", cors({
  allowMethods: ["GET", "POST", "OPTIONS"],
  allowHeaders: ["Content-Type", "PAYMENT-SIGNATURE"],
  exposeHeaders: ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE"],
}));

app.get("/health", c => {
  readPaymentConfig(c.env);
  return c.json(getHealth());
});

app.on("GET", ["/", "/.well-known/x402.json", "/.well-known/x402"], c => {
  const config = readPaymentConfig(c.env);
  return c.json(getDiscoveryManifest({ origin: new URL(c.req.url).origin, ...config }));
});

app.get("/llms.txt", c => c.text(getLlmsTxt(new URL(c.req.url).origin)));

async function hasBaseContractCode(address: Address, rpcUrl: string): Promise<boolean> {
  const data = await withDeadline(5_000, async signal => {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [address, "latest"] }),
      signal,
      redirect: "error",
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error("Base RPC request failed");
    }
    return await readJson(response, 128 * 1024, signal) as {
      jsonrpc?: unknown; id?: unknown; result?: unknown; error?: unknown;
    };
  });
  if (data?.jsonrpc !== "2.0" || data.id !== 1 || data.error || typeof data.result !== "string" ||
      !/^0x(?:[0-9a-fA-F]{2})*$/.test(data.result)) throw new Error("Invalid Base RPC response");
  return data.result !== "0x";
}

app.use("/check", async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  c.set("paymentStage", "input");
  await next();
  console.info({
    service: "tokengate-402", method: c.req.method, path: c.req.path, status: c.res.status,
    signed: Boolean(c.req.header("PAYMENT-SIGNATURE")), stage: c.get("paymentStage"),
  });
});

const checkBodyLimit = bodyLimit({
  maxSize: 4_096,
  onError: c => c.json({ error: "payload_too_large" }, 413),
});

app.on(["GET", "POST"], "/check", checkBodyLimit, async c => {
  // Hono delegates HEAD to GET. HEAD must never charge or return a risk result.
  if (c.req.raw.method === "HEAD") return c.body(null, 405, { Allow: "GET, POST" });

  const method = c.req.method === "POST" ? "POST" : "GET";
  if (c.req.url.length > 1024) return c.json({ error: "uri_too_long" }, 414);
  const { payTo, facilitatorUrl, rpcUrl } = readPaymentConfig(c.env);
  const quote = await createQuote(payTo, c.req.raw);
  const signature = c.req.header("PAYMENT-SIGNATURE");
  if (!signature) {
    c.set("paymentStage", "quote");
    return paymentRequired(quote, "payment_required");
  }

  let address: unknown = c.req.query("address");
  // The listed, parameterless GET is a real check of the advertised example.
  // Never silently substitute USDC for an empty, misspelled or ambiguous input.
  if (method === "GET" && !new URL(c.req.url).search) address = USDC_ADDRESS;
  if (method === "GET" && (c.req.queries("address")?.length ?? 0) > 1) {
    return c.json({ error: "invalid_address" }, 400);
  }
  if (method === "POST") {
    const mediaType = c.req.header("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
    if (mediaType !== "application/json") return c.json({ error: "expected_json_body" }, 415);
    try {
      const body = await c.req.json<{ address?: unknown } | null>();
      address = body?.address;
    } catch {
      return c.json({ error: "invalid_json_body" }, 400);
    }
  }
  if (typeof address !== "string" || !isAddress(address) || address === zeroAddress) {
    return c.json({ error: "invalid_address", message: "Provide a valid nonzero Base token address." }, 400);
  }

  const [requirements] = quote.accepts;
  c.set("paymentStage", "invalid_payment_signature");
  const payment = readPayment(signature, quote);
  if (!payment) return paymentRequired(quote, "invalid_payment_signature");
  const outcome = await verifyAndSettle(facilitatorUrl, payment, requirements);
  c.set("paymentStage", outcome.status === "settled" ? "settled" : outcome.code);
  if (outcome.status === "rejected") return paymentRequired(quote, outcome.code, outcome.settlement);
  if (outcome.settlement) c.header("PAYMENT-RESPONSE", encodeReceipt(outcome.settlement));
  if (outcome.status === "unavailable") return c.json({ error: outcome.code, retry_payment: false }, 503);

  let isContract: boolean | undefined;
  try {
    isContract = await hasBaseContractCode(address, rpcUrl);
  } catch {
    // The payment is final. A rate-limited RPC must not discard the other sources.
    isContract = undefined;
  }
  if (isContract === false) return c.json({ error: "no_base_contract_code", payment_settled: true }, 422);

  const report = await checkTokenRisk(address);
  return c.json(isContract ? report : flagUnknownContract(report));
});

app.onError((error, c) => {
  if (error instanceof PaymentConfigError) {
    console.error(`[tokengate-402] ${error.message}`);
    return c.json({ error: "payment_configuration_unavailable" }, 503, { "Cache-Control": "no-store" });
  }
  console.error(`[tokengate-402] ${error.name}`);
  return c.json({ error: "internal_error" }, 500, { "Cache-Control": "private, no-store" });
});

export default app;
