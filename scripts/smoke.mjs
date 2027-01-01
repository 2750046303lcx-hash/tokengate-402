import assert from "node:assert/strict";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { PaymentRequiredV2Schema } from "@x402/core/schemas";
import { validateDiscoveryExtension } from "@x402/extensions/bazaar";

const baseUrl = new URL(process.argv[2] ?? "http://127.0.0.1:8787");
const docsBase = baseUrl.origin === "https://tokengate-402.2750046303lcx.workers.dev"
  ? "https://api.paygate402.xyz" : baseUrl;
const checkUrl = new URL("/check", docsBase).href;
const manifestUrl = new URL("/.well-known/x402.json", baseUrl).href;
const llmsUrl = new URL("/llms.txt", baseUrl).href;
const publicWorker = baseUrl.protocol === "https:" &&
  (baseUrl.hostname === "api.paygate402.xyz" || baseUrl.hostname.endsWith(".workers.dev"));
const loopbackUrl = /https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?=[:/?#"')\s]|$)/i;
const token = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const network = "eip155:8453";

function request(path, options) {
  return fetch(new URL(path, baseUrl), { ...options, signal: AbortSignal.timeout(10_000) });
}

const health = await request("/health");
assert.equal(health.status, 200);
const status = await health.json();
assert.equal(status.status, "ok");
assert.equal(status.network, network);
assert.match(status.version, /^\d+\.\d+\.\d+$/);
console.log(`测试 1 通过  /health 返回 HTTP 200，版本 ${status.version}，Base 主网 ${status.network}`);

async function testQuote(response, method) {
  assert.equal(response.status, 402);
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  const body = await response.json();
  const header = response.headers.get("payment-required");
  assert.ok(header, "Missing PAYMENT-REQUIRED");
  assert.deepEqual(decodePaymentRequiredHeader(header), body);
  const quote = PaymentRequiredV2Schema.parse(body);
  assert.equal(quote.resource?.url, response.url);
  assert.ok(header.length <= 6000);
  assert.match(response.headers.get("access-control-expose-headers") ?? "", /PAYMENT-REQUIRED.*PAYMENT-RESPONSE/i);
  assert.deepEqual(validateDiscoveryExtension(quote.extensions.bazaar), { valid: true });
  if (publicWorker) assert.doesNotMatch(JSON.stringify(body), loopbackUrl);
  assert.equal(quote.accepts.length, 1);
  const [offer] = quote.accepts;
  assert.equal(offer.scheme, "exact");
  assert.equal(offer.network, network);
  assert.equal(offer.asset, token);
  assert.equal(offer.amount, "10000");
  assert.equal(offer.payTo, "0x2140ef918699e6C8Fe40Ac3bE05eCB274753c5F9");
  assert.equal(offer.extra.name, "USD Coin");
  assert.equal(offer.extra.version, "2");
  assert.equal(quote.extensions.bazaar.info.input.method, method);
  assert.equal(response.headers.get("payment-response"), null);
  for (const key of ["verdict", "risk_score", "liquidity_usd", "sources_status"]) assert.ok(!(key in body));
  return { network: offer.network, asset: offer.asset, amount: offer.amount, payTo: offer.payTo };
}

const quote = await testQuote(await request(`/check?address=${token}`), "GET");
assert.deepEqual(await testQuote(await request("/check"), "GET"), quote);
await testQuote(await request("/check", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ address: token }),
}), "POST");
console.log(`测试 2 通过  GET 和 POST 未付款均为 HTTP 402，报价 ${JSON.stringify(quote)}`);

const manifest = await request("/.well-known/x402.json");
assert.equal(manifest.status, 200);
assert.equal(manifest.url, manifestUrl);
const discovery = await manifest.json();
assert.equal(discovery.payment.amount, quote.amount);
assert.equal(discovery.payment.network, network);
assert.equal(discovery.payment.payTo, quote.payTo);
const scrapeUrl = new URL("/scrape", baseUrl).href;
assert.equal(typeof status.scrape_enabled, "boolean");
assert.equal(discovery.scrape_enabled, status.scrape_enabled);
const resources = status.scrape_enabled ? [checkUrl, new URL("/scrape", docsBase).href] : [checkUrl];
assert.deepEqual(discovery.resources, resources);
assert.deepEqual(discovery.endpoints.map(endpoint => endpoint.url), resources.flatMap(url => [url, url]));
assert.equal(discovery.docs, new URL("/llms.txt", docsBase).href);
const llms = await request("/llms.txt");
assert.equal(llms.status, 200);
assert.equal(llms.url, llmsUrl);
assert.match(llms.headers.get("content-type") ?? "", /^text\/plain/);
const llmsText = await llms.text();
assert.match(llmsText, /\$0\.01/);
if (publicWorker) {
  assert.doesNotMatch(JSON.stringify(discovery), loopbackUrl);
  assert.doesNotMatch(llmsText, loopbackUrl);
  assert.ok(llmsText.includes(checkUrl), `Missing public check URL ${checkUrl} in llms.txt`);
  assert.ok(llmsText.includes(new URL("/.well-known/x402.json", docsBase).href));
  if (status.scrape_enabled) assert.ok(llmsText.includes(new URL("/scrape", docsBase).href));
}
console.log("附加检查通过  发现清单和 llms.txt 可免费读取");

const scrape = await request("/scrape", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ url: "https://example.com/" }),
});
assert.equal(scrape.headers.has("payment-response"), false);
if (status.scrape_enabled) {
  assert.equal(scrape.status, 402);
  const terms = decodePaymentRequiredHeader(scrape.headers.get("payment-required"));
  assert.deepEqual(terms, await scrape.json());
  assert.equal(terms.accepts[0].amount, "20000");
  assert.equal(terms.accepts[0].payTo, quote.payTo);
  assert.equal(terms.accepts[0].asset, token);
  assert.equal(terms.accepts[0].network, network);
  assert.equal(terms.resource.url, scrapeUrl);
  assert.deepEqual(validateDiscoveryExtension(terms.extensions.bazaar), { valid: true });
  assert.match(llmsText, /\$0\.02/);
} else {
  assert.equal(scrape.status, 503);
  assert.equal(scrape.headers.has("payment-required"), false);
  assert.equal((await scrape.json()).error, "scraper_unavailable");
}
console.log(`测试 3 通过  /scrape 返回 HTTP ${scrape.status}，没有付款`);
