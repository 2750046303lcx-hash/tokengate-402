import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { isAddress, zeroAddress } from "viem";
import type { Address } from "viem";
import { getDiscoveryManifest, getHealth, getLlmsTxt, getOpenApiDocument, USDC_ADDRESS } from "./discovery";
import {
  createQuote, encodeReceipt, PaymentConfigError, paymentRequired, readPayment, readPaymentConfig, verifyAndSettle,
} from "./payment";
import type { Bindings } from "./payment";
import { claimPayment } from "./payment-use";
import { checkTokenRisk, flagUnknownContract } from "./risk";
import { readJson, withDeadline } from "./http";
import { getScraperConfig, parseTarget, resolvesPublicly, scrapeMarkdown } from "./scrape";

export { PaymentUse } from "./payment-use";

type Scraper = NonNullable<ReturnType<typeof getScraperConfig>>;
type Order = { route: "check"; address: Address } | { route: "scrape"; target: URL; config: Scraper };
type Variables = {
  paymentStage: string;
  service: { route: "check" } | { route: "scrape"; config: Scraper };
};
const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();

app.use("*", cors({
  allowMethods: ["GET", "POST", "OPTIONS"],
  allowHeaders: ["Content-Type", "PAYMENT-SIGNATURE"],
  exposeHeaders: ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE"],
}));

app.get("/health", c => {
  readPaymentConfig(c.env);
  return c.json(getHealth(Boolean(getScraperConfig(c.env))));
});

// Recommend one public base in the docs. Payment quotes still bind to the
// original request URL, including the legacy PayAPI Market hostname.
function discoveryOrigin(requestUrl: string) {
  const { origin } = new URL(requestUrl);
  return origin === "https://tokengate-402.2750046303lcx.workers.dev" ? "https://api.paygate402.xyz" : origin;
}

app.on("GET", ["/", "/.well-known/x402.json", "/.well-known/x402"], c => {
  const config = readPaymentConfig(c.env);
  return c.json(getDiscoveryManifest({
    origin: discoveryOrigin(c.req.url), ...config, scrapeEnabled: Boolean(getScraperConfig(c.env)),
  }));
});

app.get("/openapi.json", c => {
  readPaymentConfig(c.env);
  return c.json(getOpenApiDocument(discoveryOrigin(c.req.url), Boolean(getScraperConfig(c.env))));
});

app.get("/llms.txt", c => c.text(getLlmsTxt(discoveryOrigin(c.req.url), Boolean(getScraperConfig(c.env)))));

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

const paidPaths = ["/check", "/scrape"];
app.on(["GET", "POST"], paidPaths, async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  c.set("paymentStage", "input");
  if (c.req.path === "/check") {
    c.set("service", { route: "check" });
    await next();
  } else {
    const config = getScraperConfig(c.env);
    if (!config) {
      c.set("paymentStage", "disabled");
      c.res = c.json({ error: "scraper_unavailable", retry_payment: false }, 503);
    } else {
      c.set("service", { route: "scrape", config });
      await next();
    }
  }
  console.info({
    service: "tokengate-402", method: c.req.method, path: c.req.path, status: c.res.status,
    signed: Boolean(c.req.header("PAYMENT-SIGNATURE")), stage: c.get("paymentStage"),
  });
});

const paidBodyLimit = bodyLimit({
  maxSize: 4_096,
  onError: c => c.json({ error: "payload_too_large" }, 413),
});

app.on(["GET", "POST"], paidPaths, paidBodyLimit, async c => {
  // Hono delegates HEAD to GET. HEAD must never charge or return a risk result.
  if (c.req.raw.method === "HEAD") return c.body(null, 405, { Allow: "GET, POST" });

  const method = c.req.method === "POST" ? "POST" : "GET";
  const service = c.get("service");
  const { route } = service;
  if (c.req.url.length > (route === "scrape" ? 2200 : 1024)) return c.json({ error: "uri_too_long" }, 414);
  const { payTo, facilitatorUrl, rpcUrl } = readPaymentConfig(c.env);
  const quote = await createQuote(payTo, c.req.raw, route);
  const signature = c.req.header("PAYMENT-SIGNATURE");
  const challenge = () => {
    c.set("paymentStage", "quote");
    return paymentRequired(quote, "payment_required");
  };
  const bareGet = method === "GET" && !new URL(c.req.url).search;
  if (!signature && (route === "check" || bareGet)) return challenge();

  const field = route === "scrape" ? "url" : "address";
  let input: unknown = c.req.query(field);
  // The listed, parameterless GET is a real check of the advertised example.
  // Never silently substitute USDC for an empty, misspelled or ambiguous input.
  if (route === "check" && bareGet) input = USDC_ADDRESS;
  if (method === "GET" && (c.req.queries(field)?.length ?? 0) > 1) {
    return c.json({ error: "invalid_" + field }, 400);
  }
  if (method === "POST") {
    const mediaType = c.req.header("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
    if (mediaType !== "application/json") return c.json({ error: "expected_json_body" }, 415);
    try {
      const body = await c.req.json<Record<string, unknown> | null>();
      input = body?.[field];
    } catch {
      return c.json({ error: "invalid_json_body" }, 400);
    }
  }
  let order: Order;
  if (service.route === "scrape") {
    const target = parseTarget(input);
    if (!target) return c.json({ error: "invalid_url" }, 400);
    order = { ...service, target };
  } else {
    if (typeof input !== "string" || !isAddress(input) || input === zeroAddress) {
      return c.json({ error: "invalid_address", message: "Provide a valid nonzero Base token address." }, 400);
    }
    order = { ...service, address: input };
  }

  if (!signature) return challenge();
  const [requirements] = quote.accepts;
  c.set("paymentStage", "invalid_payment_signature");
  const payment = readPayment(signature, quote);
  if (!payment) return paymentRequired(quote, "invalid_payment_signature");
  if (order.route === "scrape") {
    c.set("paymentStage", "dns_check");
    try {
      if (!await resolvesPublicly(order.target.hostname)) return c.json({ error: "invalid_url" }, 400);
    } catch {
      return c.json({ error: "dns_unavailable", retry_payment: false }, 503);
    }
  }
  const outcome = await verifyAndSettle(facilitatorUrl, payment, requirements);
  c.set("paymentStage", outcome.status === "settled" ? "settled" : outcome.code);
  if (outcome.status === "rejected") return paymentRequired(quote, outcome.code, outcome.settlement);
  if (outcome.settlement) c.header("PAYMENT-RESPONSE", encodeReceipt(outcome.settlement, requirements.amount));
  if (outcome.status === "unavailable") return c.json({ error: outcome.code, retry_payment: false }, 503);

  const claim = await claimPayment(c.env.PAYMENT_USES, payment);
  if (claim !== "claimed") {
    c.set("paymentStage", claim);
    return c.json({ error: claim, payment_settled: true, retry_payment: false },
      claim === "payment_already_used" ? 409 : 503);
  }

  if (order.route === "scrape") {
    try {
      return c.json(await scrapeMarkdown(order.target, order.config));
    } catch (error) {
      const timeout = error instanceof Error && error.name === "TimeoutError";
      return c.json({
        error: timeout ? "scraper_timeout" : "scraper_failed", payment_settled: true, retry_payment: false,
      }, timeout ? 504 : 502);
    }
  }
  const { address } = order;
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
