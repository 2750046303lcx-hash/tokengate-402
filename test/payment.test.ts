import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  decodePaymentSignatureHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import { validateDiscoveryExtension, type DiscoveryExtension } from "@x402/extensions/bazaar";
import app from "../src/index";
import { offlinePaymentUses } from "./payment-uses";

const asset = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const payTo = "0x2140ef918699e6C8Fe40Ac3bE05eCB274753c5F9";
const payer = "0x0000000000000000000000000000000000000012";
const network = "eip155:8453";
const transaction = `0x${"a".repeat(64)}`;
const origin = "http://localhost";
const environment = {
  PAYMENT_USES: offlinePaymentUses(),
  PAY_TO_ADDRESS: payTo,
  FACILITATOR_URL: "https://facilitator.test",
  BASE_RPC_URL: "https://rpc.test",
};
const confirmedPayment = { success: true, network, transaction, payer };
const expectedRequests = ["verify", "settle", "eth_getCode", "goplus", "honeypot_is", "dexscreener"];

interface UpstreamScenario {
  verify?: object;
  verifyStatus?: number;
  settlement?: object;
  settleStatus?: number;
  contractCode?: string;
  rpcResponse?: () => Response;
  riskOffline?: boolean;
  beforeVerifyResponse?: () => Promise<void>;
  beforeSettleResponse?: () => Promise<void>;
}

function mockUpstreams(context: TestContext, scenario: UpstreamScenario = {}) {
  environment.PAYMENT_USES = offlinePaymentUses();
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.origin === environment.FACILITATOR_URL) {
      assert.equal(init?.method, "POST");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.x402Version, 2);
      assert.equal(body.paymentRequirements.amount, "10000");
      assert.equal(body.paymentRequirements.payTo.toLowerCase(), payTo.toLowerCase());
      assert.equal(body.paymentRequirements.asset.toLowerCase(), asset.toLowerCase());
      assert.equal(body.paymentRequirements.network, network);

      if (url.pathname === "/verify") {
        calls.push("verify");
        await scenario.beforeVerifyResponse?.();
        return Response.json(scenario.verify ?? { isValid: true, payer }, { status: scenario.verifyStatus ?? 200 });
      }
      if (url.pathname === "/settle") {
        calls.push("settle");
        await scenario.beforeSettleResponse?.();
        return Response.json(scenario.settlement ?? confirmedPayment, { status: scenario.settleStatus ?? 200 });
      }
    }
    if (url.origin === environment.BASE_RPC_URL) {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.method, "eth_getCode");
      assert.equal(body.params[0].toLowerCase(), asset.toLowerCase());
      calls.push("eth_getCode");
      if (scenario.rpcResponse) return scenario.rpcResponse();
      return Response.json({ jsonrpc: "2.0", id: body.id, result: scenario.contractCode ?? "0x6000" });
    }
    if (scenario.riskOffline) {
      calls.push(url.hostname);
      throw new Error("Simulated risk service outage");
    }
    if (url.hostname === "api.gopluslabs.io") {
      calls.push("goplus");
      return Response.json({
        code: 1,
        result: { [asset.toLowerCase()]: { is_honeypot: "0", buy_tax: "0", sell_tax: "0" } },
      });
    }
    if (url.hostname === "api.honeypot.is") {
      calls.push("honeypot_is");
      return Response.json({
        token: { address: asset },
        chain: { id: "8453" },
        simulationSuccess: true,
        honeypotResult: { isHoneypot: false },
        simulationResult: { buyTax: 0, sellTax: 0 },
      });
    }
    if (url.hostname === "api.dexscreener.com") {
      calls.push("dexscreener");
      return Response.json([{
        chainId: "base",
        pairAddress: "pool-a",
        baseToken: { address: asset },
        liquidity: { usd: 50_000 },
      }]);
    }
    calls.push(`unexpected ${url.href}`);
    throw new Error(`Unexpected upstream request to ${url.href}`);
  };
  context.mock.method(globalThis, "fetch", fetcher);
  return calls;
}

function check(method: "GET" | "POST", signature?: string) {
  const url = new URL("/check", origin);
  const headers = new Headers();
  if (signature !== undefined) headers.set("PAYMENT-SIGNATURE", signature);
  if (method === "GET") {
    url.searchParams.set("address", asset);
    return app.request(url.href, { method, headers }, environment);
  }
  headers.set("Content-Type", "application/json");
  return app.request(url.href, { method, headers, body: JSON.stringify({ address: asset }) }, environment);
}

async function readQuote(method: "GET" | "POST") {
  const response = await check(method);
  await assertNoRiskResult(response);
  assert.equal(response.headers.get("PAYMENT-RESPONSE"), null);
  const header = response.headers.get("PAYMENT-REQUIRED");
  assert.ok(header, "A 402 response must carry the x402 quote header");
  const quote = decodePaymentRequiredHeader(header);
  assert.ok(header.length <= 6000);
  assert.equal(quote.resource.url, origin + "/check" + (method === "GET" ? "?address=" + asset : ""));
  assert.match(response.headers.get("access-control-expose-headers") ?? "", /PAYMENT-REQUIRED.*PAYMENT-RESPONSE/i);
  const discovery = quote.extensions?.bazaar as DiscoveryExtension | undefined;
  assert.ok(discovery, "The 402 quote must include Bazaar discovery metadata");
  assert.ok(discovery.info.input.type === "http");
  assert.equal(discovery.info.input.method, method);
  assert.deepEqual(validateDiscoveryExtension(discovery), { valid: true });
  return quote;
}

async function mockSignature(method: "GET" | "POST") {
  const quote = await readQuote(method);
  const requirements = quote.accepts[0];
  assert.ok(requirements);
  const now = Math.floor(Date.now() / 1000);
  return encodePaymentSignatureHeader({
    x402Version: quote.x402Version,
    accepted: requirements,
    resource: quote.resource,
    extensions: quote.extensions,
    payload: {
      // Synthetic bytes are used only with the mocked facilitator.
      signature: `0x${"b".repeat(130)}`,
      authorization: {
        from: payer,
        to: requirements.payTo,
        value: requirements.amount,
        validAfter: String(now - 10),
        validBefore: String(now + 60),
        nonce: `0x${"c".repeat(64)}`,
      },
    },
  });
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

async function assertNoRiskResult(response: Response, expectedStatus = 402) {
  assert.equal(response.status, expectedStatus);
  const body = await response.json() as Record<string, unknown>;
  assert.ok(!Object.hasOwn(body, "verdict"), "A denied payment must not return a risk verdict");
}

async function assertRiskResult(response: Response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.has("PAYMENT-REQUIRED"), false);
  const receipt = response.headers.get("PAYMENT-RESPONSE");
  assert.ok(receipt, "A paid response must carry the x402 settlement receipt header");
  const settled = decodePaymentResponseHeader(receipt);
  assert.equal(settled.success, true);
  assert.equal(settled.transaction, transaction);
  assert.equal(settled.network, network);
  assert.deepEqual(await response.json(), {
    verdict: "SAFE",
    risk_score: 0,
    red_flags: [],
    liquidity_usd: 50_000,
    is_honeypot: false,
    buy_tax: 0,
    sell_tax: 0,
    sources_status: { goplus: "ok", honeypot_is: "ok", dexscreener: "ok" },
  });
}

test("mock quotes exactly one cent of Base USDC without requesting upstream data", async context => {
  const calls = mockUpstreams(context);
  const quote = await readQuote("GET");

  assert.equal(quote.x402Version, 2);
  assert.equal(quote.accepts.length, 1);
  assert.equal(quote.accepts[0].scheme, "exact");
  assert.equal(quote.accepts[0].network, network);
  assert.equal(quote.accepts[0].asset, asset);
  assert.equal(quote.accepts[0].amount, "10000");
  assert.equal(quote.accepts[0].payTo, payTo);
  assert.equal(quote.accepts[0].extra.name, "USD Coin");
  assert.equal(quote.accepts[0].extra.version, "2");
  const bare = await app.request("/check", {}, environment);
  assert.equal(bare.status, 402);
  assert.deepEqual(decodePaymentRequiredHeader(bare.headers.get("PAYMENT-REQUIRED")!).accepts, quote.accepts);
  assert.deepEqual(calls, []);
});

test("production bindings target this Worker, recipient, facilitator and Base mainnet", () => {
  const config = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  assert.match(config, /^name = "tokengate-402"\s*$/m);
  assert.equal(config.match(/^PAY_TO_ADDRESS\s*=\s*"([^"]+)"/m)?.[1], payTo);
  assert.equal(config.match(/^BASE_RPC_URL\s*=\s*"([^"]+)"/m)?.[1], "https://mainnet.base.org");
  assert.equal(config.match(/^FACILITATOR_URL\s*=\s*"([^"]+)"/m)?.[1], "https://facilitator.payai.network");
});

test("missing bindings fail health, discovery and checkout without quoting or contacting a service", async context => {
  const calls = mockUpstreams(context);
  for (const key of Object.keys(environment)) {
    const env = { ...environment, [key]: undefined };
    for (const path of ["/health", "/.well-known/x402.json", "/check"]) {
      const response = await app.request(path, {}, env);
      assert.equal(response.status, 503);
      assert.equal(response.headers.has("PAYMENT-REQUIRED"), false);
      assert.deepEqual(await response.json(), { error: "payment_configuration_unavailable" });
    }
  }
  assert.deepEqual(calls, []);
});

test("oversized POST bodies return 413 with or without Content-Length before any payment step", async context => {
  const calls = mockUpstreams(context);
  const signature = await mockSignature("POST");
  for (const hasLength of [true, false]) {
    const headers = new Headers({ "Content-Type": "application/json", "PAYMENT-SIGNATURE": signature });
    if (hasLength) headers.set("Content-Length", "4097");
    const response = await app.request("/check", { method: "POST", headers, body: "a".repeat(4097) }, environment);
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), { error: "payload_too_large" });
  }
  assert.deepEqual(calls, []);
});

test("mock rejects a malformed payment header before any outbound call", async context => {
  const calls = mockUpstreams(context);
  await assertNoRiskResult(await check("GET", "!invalid-base64!"));
  assert.deepEqual(calls, []);
});

test("browser preflight and HEAD never trigger payment", async context => {
  const calls = mockUpstreams(context);
  const preflight = await app.request("/check", { method: "OPTIONS" }, environment);
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers")!, /PAYMENT-SIGNATURE/);
  assert.equal((await app.request("/check", { method: "HEAD" }, environment)).status, 405);
  assert.deepEqual(calls, []);
});

test("a bare signed GET checks the advertised USDC example only after settlement", async context => {
  const calls = mockUpstreams(context);
  const payload = decodePaymentSignatureHeader(await mockSignature("GET"));
  const bare = await app.request("/check", {}, environment);
  payload.resource = decodePaymentRequiredHeader(bare.headers.get("PAYMENT-REQUIRED")!).resource;
  const headers = { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload) };
  for (const query of ["?address=", "?addr=abc", "?address=" + asset + "&address=" + asset]) {
    await assertNoRiskResult(await app.request("/check" + query, { headers }, environment), 400);
  }
  assert.deepEqual(calls, []);
  await assertRiskResult(await app.request("/check", { headers }, environment));
  assert.deepEqual(calls, expectedRequests);
});

test("rejects self transfers, malformed EIP-3009 fields and mismatched resources locally", async context => {
  const calls = mockUpstreams(context);
  const signature = await mockSignature("GET");
  for (const field of [{ from: payTo }, { nonce: "x" }, { validBefore: null }, { validAfter: "-1" }]) {
    const payload = decodePaymentSignatureHeader(signature);
    Object.assign(payload.payload.authorization as object, field);
    await assertNoRiskResult(await check("GET", encodePaymentSignatureHeader(payload)));
  }
  const other = decodePaymentSignatureHeader(signature);
  other.resource = { url: origin + "/different" };
  await assertNoRiskResult(await check("GET", encodePaymentSignatureHeader(other)));
  assert.deepEqual(calls, []);
});

test("mock stops before settlement when the facilitator denies verification", async context => {
  const calls = mockUpstreams(context, {
    verify: { isValid: false, invalidReason: "invalid_signature", payer },
  });
  await assertNoRiskResult(await check("GET", await mockSignature("GET")));
  assert.deepEqual(calls, ["verify"]);
});

test("mock stops before upstream calls when the facilitator denies settlement", async context => {
  const calls = mockUpstreams(context, {
    settlement: { ...confirmedPayment, success: false, transaction: "", errorReason: "invalid_transaction" },
  });
  await assertNoRiskResult(await check("GET", await mockSignature("GET")));
  assert.deepEqual(calls, ["verify", "settle"]);
});

test("mock requires a transaction hash even when the facilitator reports success", async context => {
  const calls = mockUpstreams(context, { settlement: { ...confirmedPayment, transaction: "" } });
  await assertNoRiskResult(await check("GET", await mockSignature("GET")), 503);
  assert.deepEqual(calls, ["verify", "settle"]);
});

const usedNonce = "invalid_exact_evm_nonce_already_used";
const uncertainCases: Record<string, UpstreamScenario> = {
  "used authorization during verification": { verify: { isValid: false, invalidReason: usedNonce } },
  "duplicate during verification": {
    verifyStatus: 402, verify: { isValid: false, invalidReason: "duplicate_settlement" },
  },
  "used authorization during settlement": {
    settlement: { success: false, transaction: "", errorReason: usedNonce, network },
  },
  "payment still pending": {
    settlement: { success: false, transaction: "", errorReason: "settlement_pending", network },
  },
  "conflict with no reason": { settleStatus: 409, settlement: { success: false } },
  "failure with a transaction hash": {
    settleStatus: 402, settlement: { success: false, transaction, errorReason: "invalid_transaction", network },
  },
  "upstream outage with a transaction hash": {
    settleStatus: 503, settlement: { success: false, transaction, network },
  },
  "unexpected settlement status": {
    settlement: { success: false, network, transaction: "", errorReason: "unknown_status" },
  },
  "lost response": { beforeSettleResponse: async () => { throw new Error("connection lost"); } },
  "wrong network": { settlement: { ...confirmedPayment, network: "eip155:84532" } },
  "wrong amount": { settlement: { ...confirmedPayment, amount: "1" } },
  "payer mismatch": { settlement: { ...confirmedPayment, payer: payTo } },
  "inconsistent success": { settlement: { ...confirmedPayment, errorReason: "settlement_pending" } },
};

for (const [name, scenario] of Object.entries(uncertainCases)) {
  test(`mock never requests another payment on ${name}`, async context => {
    const calls = mockUpstreams(context, scenario);
    const response = await check("GET", await mockSignature("GET"));
    assert.equal(response.status, 503);
    assert.equal(response.headers.has("PAYMENT-REQUIRED"), false);
    assert.deepEqual(await response.json(), { error: "payment_settlement_unconfirmed", retry_payment: false });
    assert.deepEqual(calls, scenario.verify ? ["verify"] : ["verify", "settle"]);
    if (scenario.settleStatus === 402 || scenario.settleStatus === 503) {
      assert.equal(decodePaymentResponseHeader(response.headers.get("PAYMENT-RESPONSE")!).transaction, transaction);
    }
  });
}

test("mock rejects inconsistent verification and never sends the payment to settle", async context => {
  const calls = mockUpstreams(context, { verify: { isValid: true, payer: payTo } });
  const response = await check("GET", await mockSignature("GET"));
  assert.equal(response.headers.has("PAYMENT-REQUIRED"), false);
  await assertNoRiskResult(response, 503);
  assert.deepEqual(calls, ["verify"]);
});

test("mock keeps the receipt and reports incomplete evidence if Base RPC is rate limited", async context => {
  const calls = mockUpstreams(context, { rpcResponse: () => new Response(null, { status: 429 }) });
  const response = await check("GET", await mockSignature("GET"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.has("PAYMENT-REQUIRED"), false);
  assert.equal(decodePaymentResponseHeader(response.headers.get("PAYMENT-RESPONSE")!).transaction, transaction);
  const result = await response.json() as Record<string, unknown>;
  assert.equal(result.verdict, "CAUTION");
  assert.equal(result.risk_score, 25);
  assert.deepEqual(result.red_flags, ["BASE_CONTRACT_LOOKUP_UNAVAILABLE"]);
  assert.equal(result.liquidity_usd, 50_000);
  assert.deepEqual(calls, expectedRequests);
});

test("mock retains a paid report during simultaneous RPC and risk API failures", async context => {
  const calls = mockUpstreams(context, { rpcResponse: () => new Response("not-json"), riskOffline: true });
  const response = await check("POST", await mockSignature("POST"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.has("PAYMENT-REQUIRED"), false);
  assert.equal(decodePaymentResponseHeader(response.headers.get("PAYMENT-RESPONSE")!).success, true);
  const result = await response.json() as Record<string, unknown>;
  assert.equal(result.verdict, "CAUTION");
  assert.equal(result.is_honeypot, null);
  assert.deepEqual(result.sources_status, { goplus: "error", honeypot_is: "error", dexscreener: "error" });
  assert.deepEqual(calls, ["verify", "settle", "eth_getCode", "api.gopluslabs.io", "api.honeypot.is", "api.dexscreener.com"]);
});

test("mock GET waits for verification and settlement before reading Base risk data", { timeout: 5_000 }, async context => {
  const verifyStarted = deferred();
  const verifyResponse = deferred();
  const settleStarted = deferred();
  const settleResponse = deferred();
  const calls = mockUpstreams(context, {
    beforeVerifyResponse: () => {
      verifyStarted.release();
      return verifyResponse.promise;
    },
    beforeSettleResponse: () => {
      settleStarted.release();
      return settleResponse.promise;
    },
  });

  const request = check("GET", await mockSignature("GET"));
  try {
    await verifyStarted.promise;
    await setImmediate();
    assert.deepEqual(calls, ["verify"]);
    verifyResponse.release();
    await settleStarted.promise;
    await setImmediate();
    assert.deepEqual(calls, ["verify", "settle"]);
  } finally {
    verifyResponse.release();
    settleResponse.release();
  }

  await assertRiskResult(await request);
  assert.deepEqual(calls, expectedRequests);
});

test("mock POST returns Base risk data only after settlement", async context => {
  const calls = mockUpstreams(context);
  await assertRiskResult(await check("POST", await mockSignature("POST")));
  assert.deepEqual(calls, expectedRequests);
});

test("a cached success cannot deliver a second risk report with the same nonce", async context => {
  const calls = mockUpstreams(context);
  const signature = await mockSignature("GET");
  await assertRiskResult(await check("GET", signature));
  await assertNoRiskResult(await check("GET", signature), 409);
  assert.deepEqual(calls, [...expectedRequests, "verify", "settle"]);
});

test("public docs have one canonical host, but quotes and retries stay on the requesting domain", async context => {
  const calls = mockUpstreams(context);
  const canonical = "https://api.paygate402.xyz";
  const legacy = "https://tokengate-402.2750046303lcx.workers.dev";
  for (const base of [canonical, legacy]) {
    const manifest = await app.request(base + "/.well-known/x402.json", {}, environment);
    assert.deepEqual((await manifest.json() as { resources: string[] }).resources, [canonical + "/check"]);
    const guide = await app.request(base + "/llms.txt", {}, environment);
    assert.ok((await guide.text()).includes("API base URL " + canonical));
    const endpoint = base + "/check?address=" + asset;
    const response = await app.request(endpoint, {}, environment);
    const quote = decodePaymentRequiredHeader(response.headers.get("PAYMENT-REQUIRED")!);
    assert.equal(quote.resource.url, endpoint);
    const payload = decodePaymentSignatureHeader(await mockSignature("GET"));
    payload.resource = quote.resource;
    const headers = { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload) };
    const other = base === canonical ? legacy : canonical;
    await assertNoRiskResult(await app.request(other + "/check?address=" + asset, { headers }, environment));
  }
  assert.deepEqual(calls, []);
});

test("mock keeps the confirmed receipt small when the facilitator returns large optional metadata", async context => {
  const calls = mockUpstreams(context, {
    settlement: { ...confirmedPayment, amount: "10000", extra: { diagnostic: "x".repeat(150_000) } },
  });
  const response = await check("GET", await mockSignature("GET"));
  const receipt = response.headers.get("PAYMENT-RESPONSE")!;
  assert.ok(receipt.length < 1024);
  assert.equal(decodePaymentResponseHeader(receipt).amount, "10000");
  await assertRiskResult(response);
  assert.deepEqual(calls, expectedRequests);
});

test("mock reports the settled payment and skips risk sources when Base finds no contract", async context => {
  const calls = mockUpstreams(context, { contractCode: "0x" });
  const response = await check("GET", await mockSignature("GET"));

  assert.equal(response.status, 422);
  assert.ok(response.headers.get("PAYMENT-RESPONSE"));
  assert.deepEqual(await response.json(), { error: "no_base_contract_code", payment_settled: true });
  assert.deepEqual(calls, ["verify", "settle", "eth_getCode"]);
});

test("openapi discovery document follows x402scan spec and tracks scraper availability", async () => {
  for (const enabled of [false, true]) {
    const env = enabled ? { ...environment, SCRAPER_API_KEY: "offline-fixture-only" } : environment;
    const response = await app.request("https://tokengate-402.2750046303lcx.workers.dev/openapi.json", {}, env);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/i);
    const doc = await response.json() as {
      openapi: string;
      info: { title: string; version: string; "x-guidance": string };
      servers: { url: string }[];
      paths: Record<string, Record<string, {
        "x-payment-info": { price: { mode: string; currency: string; amount: string }; protocols: object[] };
        responses: Record<string, { description: string }>;
      }>>;
    };
    assert.equal(doc.openapi, "3.1.0");
    assert.equal(doc.info.title, "tokengate-402");
    assert.ok(doc.info.version);
    assert.ok(doc.info["x-guidance"].length > 0);
    assert.deepEqual(doc.servers, [{ url: "https://api.paygate402.xyz" }]);
    for (const method of ["get", "post"]) {
      const op = doc.paths["/check"][method];
      assert.deepEqual(op["x-payment-info"], {
        price: { mode: "fixed", currency: "USD", amount: "0.010000" },
        protocols: [{ x402: {} }],
      });
      assert.ok(op.responses["200"] && op.responses["402"]);
    }
    if (enabled) {
      for (const method of ["get", "post"]) {
        const op = doc.paths["/scrape"][method];
        assert.deepEqual(op["x-payment-info"], {
          price: { mode: "fixed", currency: "USD", amount: "0.020000" },
          protocols: [{ x402: {} }],
        });
        assert.ok(op.responses["200"] && op.responses["402"]);
      }
    } else {
      assert.equal(doc.paths["/scrape"], undefined);
    }
  }
});
