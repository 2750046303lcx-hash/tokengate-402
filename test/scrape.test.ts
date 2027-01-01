import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { validateDiscoveryExtension, type DiscoveryExtension } from "@x402/extensions/bazaar";
import app from "../src/index";
import { offlinePaymentUses } from "./payment-uses";

const env = {
  PAYMENT_USES: offlinePaymentUses(),
  PAY_TO_ADDRESS: "0x2140ef918699e6C8Fe40Ac3bE05eCB274753c5F9",
  FACILITATOR_URL: "https://facilitator.test",
  BASE_RPC_URL: "https://rpc.test",
  SCRAPER_API_KEY: "offline-fixture-only",
};
const target = "https://www.iana.org/domains/reserved?from=docs&v=1";
const payer = "0x0000000000000000000000000000000000000012";
const settled = { success: true, network: "eip155:8453", transaction: "0x" + "a".repeat(64), amount: "20000", payer };
const markdown = "# Reserved domains";

function scrape({ method = "POST", url = target, signature = "", bindings = {} }: {
  method?: "GET" | "POST"; url?: string; signature?: string; bindings?: Record<string, string | undefined>;
} = {}) {
  const endpoint = new URL("https://service.test/scrape");
  const headers = new Headers({ "Content-Type": "application/json" });
  if (signature) headers.set("PAYMENT-SIGNATURE", signature);
  if (method === "GET") endpoint.searchParams.set("url", url);
  const body = method === "POST" ? JSON.stringify({ url }) : undefined;
  return app.request(endpoint.href, { method, headers, body }, { ...env, ...bindings });
}

async function authorization(method: "GET" | "POST" = "POST", value = "20000") {
  const response = await scrape({ method });
  assert.equal(response.status, 402);
  assert.ok(!response.headers.has("PAYMENT-RESPONSE"));
  const header = response.headers.get("PAYMENT-REQUIRED");
  assert.ok(header && header.length <= 6000);
  const quote = decodePaymentRequiredHeader(header);
  assert.deepEqual(await response.json(), quote);
  assert.equal(quote.accepts.length, 1);
  const [accepted] = quote.accepts;
  assert.equal(accepted.amount, "20000");
  assert.equal(accepted.network, settled.network);
  assert.equal(accepted.payTo, env.PAY_TO_ADDRESS);
  assert.equal(accepted.asset, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  const bazaar = quote.extensions?.bazaar as DiscoveryExtension;
  assert.deepEqual(validateDiscoveryExtension(bazaar), { valid: true });
  assert.ok(bazaar.info.input.type === "http" && bazaar.info.input.method === method);
  return encodePaymentSignatureHeader({
    x402Version: 2, resource: quote.resource, accepted, extensions: quote.extensions,
    payload: {
      signature: "0x" + "b".repeat(130),
      authorization: {
        from: payer, to: accepted.payTo, value, nonce: "0x" + "c".repeat(64),
        validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 60),
      },
    },
  });
}

function mockServices(t: TestContext, scenario: {
  dns?: "mixed" | "down"; denied?: boolean; settlement?: object; providerResponse?: Response;
} = {}) {
  env.PAYMENT_USES = offlinePaymentUses();
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin === "https://cloudflare-dns.com" && url.pathname === "/dns-query") {
      const type = url.searchParams.get("type");
      calls.push("dns:" + type);
      assert.equal(url.searchParams.get("name"), "www.iana.org");
      if (scenario.dns === "down") return new Response(null, { status: 503 });
      const answer = type === "A" ? { type: 1, data: "93.184.216.34" }
        : { type: 28, data: scenario.dns === "mixed" ? "fd00::1" : "2606:4700:4700::1111" };
      return Response.json({ Status: 0, Answer: [answer] });
    }
    if (url.origin === env.FACILITATOR_URL) {
      calls.push(url.pathname);
      const data = await req.json() as { paymentRequirements: { amount: string } };
      assert.equal(data.paymentRequirements.amount, "20000");
      if (url.pathname === "/verify") {
        return Response.json(scenario.denied ? { isValid: false, invalidReason: "invalid_signature" } : { isValid: true, payer });
      }
      return Response.json(scenario.settlement ?? settled);
    }
    calls.push(url.hostname);
    assert.equal(req.headers.get("authorization"), "Bearer " + env.SCRAPER_API_KEY);
    assert.equal(req.redirect, "error");
    assert.ok(init?.signal || input instanceof Request);
    assert.ok(!url.href.includes(env.SCRAPER_API_KEY));
    if (scenario.providerResponse) return scenario.providerResponse;
    if (url.origin === "https://api.firecrawl.dev") {
      assert.equal(url.pathname, "/v2/scrape");
      assert.equal(req.method, "POST");
      const body = await req.json() as { url: string; formats: string[] };
      assert.equal(body.url, target);
      assert.deepEqual(body.formats, ["markdown"]);
      return Response.json({ success: true, data: { markdown, metadata: { title: "Test", statusCode: 200, sourceURL: target } } });
    }
    assert.equal(url.origin, "https://app.scrapingbee.com");
    assert.equal(req.method, "GET");
    assert.equal(url.pathname.replace(/\/$/, ""), "/api/v1");
    assert.equal(url.searchParams.get("url"), target);
    assert.equal(url.searchParams.get("render_js"), "true");
    assert.equal(url.searchParams.get("return_page_markdown"), "true");
    return new Response(markdown, { headers: { "Spb-resolved-url": target } });
  };
  t.mock.method(globalThis, "fetch", fetcher);
  return calls;
}

test("a disabled scraper never quotes, verifies or charges, even on a signed retry", async t => {
  const calls = mockServices(t);
  const signature = await authorization();
  for (const bindings of [{ SCRAPER_API_KEY: undefined }, { SCRAPER_API_KEY: " " }, { SCRAPER_PROVIDER: "unknown" }]) {
    for (const response of [await scrape({ method: "GET", bindings }), await scrape({ signature, bindings })]) {
      assert.equal(response.status, 503);
      assert.ok(!response.headers.has("PAYMENT-REQUIRED") && !response.headers.has("PAYMENT-RESPONSE"));
    }
  }
  assert.deepEqual(calls, []);
});

test("concurrent cached settlements and later retries can spend only one provider call", async t => {
  const calls = mockServices(t);
  const signature = await authorization();
  const responses = await Promise.all([scrape({ signature }), scrape({ signature })]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  // The same nonce cannot unlock a different URL, even with another HTTP method.
  const replay = await scrape({ method: "GET", signature: await authorization("GET") });
  assert.equal(replay.status, 409);
  assert.equal(replay.headers.has("PAYMENT-REQUIRED"), false);
  assert.equal(decodePaymentResponseHeader(replay.headers.get("PAYMENT-RESPONSE")!).transaction, settled.transaction);
  assert.deepEqual(await replay.json(), { error: "payment_already_used", payment_settled: true, retry_payment: false });
  assert.equal(calls.filter(c => c === "api.firecrawl.dev").length, 1);
});

test("claim outage after settlement keeps the receipt and blocks provider access", async t => {
  const calls = mockServices(t);
  env.PAYMENT_USES = { getByName() { throw new Error("offline"); } };
  const response = await scrape({ signature: await authorization() });
  assert.equal(response.status, 503);
  assert.equal(response.headers.has("PAYMENT-REQUIRED"), false);
  assert.equal(decodePaymentResponseHeader(response.headers.get("PAYMENT-RESPONSE")!).transaction, settled.transaction);
  assert.deepEqual(await response.json(), { error: "payment_claim_unavailable", payment_settled: true, retry_payment: false });
  assert.deepEqual(calls.filter(c => !c.startsWith("dns:")), ["/verify", "/settle"]);
});

test("discovery lists the two-cent route only when configured", async t => {
  const calls = mockServices(t);
  for (const enabled of [false, true]) {
    const bindings = { ...env, SCRAPER_API_KEY: enabled ? env.SCRAPER_API_KEY : undefined };
    const manifest = await app.request("/.well-known/x402.json", {}, bindings);
    assert.equal(manifest.status, 200);
    const body = await manifest.json() as { endpoints: { path: string; payment: { amount: string } }[] };
    const entries = body.endpoints.filter(entry => entry.path === "/scrape");
    assert.deepEqual(entries.map(entry => entry.payment.amount), enabled ? ["20000", "20000"] : []);
    assert.ok(!JSON.stringify(body).includes(env.SCRAPER_API_KEY));
  }
  assert.deepEqual(calls, []);
});

test("invalid targets and a one-cent authorization cannot reach settlement", async t => {
  const calls = mockServices(t);
  const signature = await authorization();
  for (const url of ["http://localhost/", "http://127.1", "https://[::1]/", "http://169.254.169.254/",
    "http://10.0.0.1", "http://intranet.local/", "file:///test", "https://x:y@www.iana.org", "https://www.iana.org:9000"]) {
    assert.equal((await scrape({ signature, url })).status, 400, url);
  }
  assert.equal((await scrape({ signature: await authorization("POST", "10000") })).status, 402);
  assert.deepEqual(calls, []);
});

for (const dns of ["mixed", "down"] as const) {
  test(`DNS ${dns} blocks payment and provider access`, async t => {
    const calls = mockServices(t, { dns });
    const response = await scrape({ signature: await authorization() });
    assert.equal(response.status, dns === "mixed" ? 400 : 503);
    assert.ok(!response.headers.has("PAYMENT-RESPONSE"));
    assert.ok(calls.length && calls.every(call => call.startsWith("dns:")));
  });
}

for (const [provider, method, host] of [
  ["firecrawl", "POST", "api.firecrawl.dev"], ["scrapingbee", "GET", "app.scrapingbee.com"],
] as const) {
  test(`${provider} receives the URL only after confirmed two-cent settlement`, async t => {
    const calls = mockServices(t);
    const signature = await authorization(method);
    assert.equal(calls.length, 0);
    const bindings = provider === "firecrawl" ? {} : { SCRAPER_PROVIDER: provider };
    const response = await scrape({ method, signature, bindings });
    assert.equal(response.status, 200);
    assert.ok(calls.includes("dns:A") && calls.includes("dns:AAAA"));
    assert.deepEqual(calls.filter(call => !call.startsWith("dns:")), ["/verify", "/settle", host]);
    const receipt = decodePaymentResponseHeader(response.headers.get("PAYMENT-RESPONSE")!);
    assert.equal(receipt.amount, "20000");
    assert.equal(receipt.transaction, settled.transaction);
    const result = await response.json() as { markdown: string; metadata: { provider: string } };
    assert.equal(result.markdown, markdown);
    assert.equal(result.metadata.provider, provider);
    assert.ok(!JSON.stringify(result).includes(env.SCRAPER_API_KEY));
  });
}

for (const [label, scenario, status] of [
  ["invalid signature", { denied: true }, 402],
  ["rejected payment", { settlement: { ...settled, success: false, transaction: "", errorReason: "invalid_transaction" } }, 402],
  ["pending payment", { settlement: { ...settled, success: false, transaction: "", errorReason: "settlement_pending" } }, 503],
  ["wrong amount", { settlement: { ...settled, amount: "10000" } }, 503],
] as const) {
  test(`${label} blocks both providers`, async t => {
    const calls = mockServices(t, scenario);
    const response = await scrape({ signature: await authorization() });
    assert.equal(response.status, status);
    assert.deepEqual(calls.filter(call => !call.startsWith("dns:")), "denied" in scenario ? ["/verify"] : ["/verify", "/settle"]);
  });
}

for (const [label, providerResponse] of [
  ["provider error", new Response(env.SCRAPER_API_KEY, { status: 429 })],
  ["private redirect", Response.json({ success: true, data: { markdown, metadata: { url: "http://127.0.0.1/" } } })],
  ["empty page", Response.json({ success: true, data: { markdown: "  " } })],
  ["echoed credential", Response.json({ success: true, data: { markdown: env.SCRAPER_API_KEY } })],
  ["oversize page", Response.json({ success: true, data: { markdown: "a".repeat(2 * 1024 * 1024) } })],
  ["body timeout", new Response(new ReadableStream({
    pull(controller) { controller.error(new DOMException("Mock timeout", "TimeoutError")); },
  }))],
] as const) {
  test(`paid ${label} preserves the receipt and hides upstream diagnostics`, async t => {
    const calls = mockServices(t, { providerResponse });
    const response = await scrape({ signature: await authorization() });
    assert.equal(response.status, label === "body timeout" ? 504 : 502);
    assert.equal(calls.at(-1), "api.firecrawl.dev");
    assert.ok(!response.headers.has("PAYMENT-REQUIRED"));
    assert.equal(decodePaymentResponseHeader(response.headers.get("PAYMENT-RESPONSE")!).transaction, settled.transaction);
    const data = await response.json() as Record<string, unknown>;
    assert.equal(data.payment_settled, true);
    assert.equal(data.retry_payment, false);
    assert.ok(!JSON.stringify(data).includes(env.SCRAPER_API_KEY));
  });
}
