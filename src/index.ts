import { encodePaymentResponseHeader } from "@x402/core/http";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isAddress, zeroAddress } from "viem";
import type { Address } from "viem";
import { getDiscoveryManifest, getHealth, getLlmsTxt } from "./discovery";
import { createQuote, paymentRequired, readPayment, readPaymentConfig, verifyAndSettle } from "./payment";
import type { Bindings } from "./payment";
import { checkTokenRisk } from "./risk";

const app = new Hono<{ Bindings: Bindings }>();

app.get("/health", c => c.json(getHealth()));

app.on("GET", ["/.well-known/x402.json", "/.well-known/x402"], c => {
  const config = readPaymentConfig(c.env);
  return c.json(getDiscoveryManifest({ origin: new URL(c.req.url).origin, ...config }));
});

app.get("/llms.txt", c => c.text(getLlmsTxt(new URL(c.req.url).origin)));

async function hasBaseContractCode(address: Address, rpcUrl: string): Promise<boolean> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [address, "latest"] }),
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error("Base RPC request failed");
  const data = await response.json() as { jsonrpc?: unknown; id?: unknown; result?: unknown; error?: unknown };
  if (data?.jsonrpc !== "2.0" || data.id !== 1 || data.error || typeof data.result !== "string" ||
      !/^0x(?:[0-9a-fA-F]{2})*$/.test(data.result)) throw new Error("Invalid Base RPC response");
  return data.result !== "0x";
}

app.on(["GET", "POST"], "/check", bodyLimit({ maxSize: 4_096 }), async c => {
  c.header("Cache-Control", "private, no-store");
  // Hono delegates HEAD to GET. HEAD must never charge or return a risk result.
  if (c.req.raw.method === "HEAD") return c.body(null, 405, { Allow: "GET, POST" });

  const method = c.req.method === "POST" ? "POST" : "GET";
  const { payTo, facilitatorUrl, rpcUrl } = readPaymentConfig(c.env);
  const quote = await createQuote(payTo, c.req.raw);
  const signature = c.req.header("PAYMENT-SIGNATURE");
  if (!signature) return paymentRequired(quote, "payment_required");

  let address: unknown = c.req.query("address");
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
  const payment = readPayment(signature, quote);
  if (!payment) return paymentRequired(quote, "invalid_payment_signature");
  const outcome = await verifyAndSettle(facilitatorUrl, payment, requirements);
  if (outcome.status === "rejected") return paymentRequired(quote, outcome.code, outcome.settlement);
  if (outcome.settlement) c.header("PAYMENT-RESPONSE", encodePaymentResponseHeader(outcome.settlement));
  if (outcome.status === "unavailable") return c.json({ error: outcome.code }, 503);

  let isContract: boolean;
  try {
    isContract = await hasBaseContractCode(address, rpcUrl);
  } catch {
    return c.json({ error: "base_contract_lookup_unavailable", payment_settled: true }, 503);
  }
  if (!isContract) return c.json({ error: "no_base_contract_code", payment_settled: true }, 422);

  return c.json(await checkTokenRisk(address));
});

app.onError((error, c) => {
  console.error(`[tokengate-402] ${error.name}`);
  return c.json({ error: "internal_error" }, 500, { "Cache-Control": "private, no-store" });
});

export default app;
