import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import { validateDiscoveryExtension, type DiscoveryExtension } from "@x402/extensions/bazaar";
import app from "../src/index";

const asset = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const payTo = "0x2140ef918699e6C8Fe40Ac3bE05eCB274753c5F9";
const payer = "0x0000000000000000000000000000000000000012";
const network = "eip155:8453";
const transaction = `0x${"a".repeat(64)}`;
const origin = "http://localhost";
const environment = {
  PAY_TO_ADDRESS: payTo,
  FACILITATOR_URL: "https://facilitator.test",
  BASE_RPC_URL: "https://rpc.test",
};
const confirmedPayment = { success: true, network, transaction, payer };
const expectedRequests = ["verify", "settle", "eth_getCode", "goplus", "honeypot_is", "dexscreener"];

interface UpstreamScenario {
  verify?: object;
  settlement?: object;
  contractCode?: string;
  beforeVerifyResponse?: () => Promise<void>;
  beforeSettleResponse?: () => Promise<void>;
}

function mockUpstreams(context: TestContext, scenario: UpstreamScenario = {}) {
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
        return Response.json(scenario.verify ?? { isValid: true, payer });
      }
      if (url.pathname === "/settle") {
        calls.push("settle");
        await scenario.beforeSettleResponse?.();
        return Response.json(scenario.settlement ?? confirmedPayment);
      }
    }
    if (url.origin === environment.BASE_RPC_URL) {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.method, "eth_getCode");
      assert.equal(body.params[0].toLowerCase(), asset.toLowerCase());
      calls.push("eth_getCode");
      return Response.json({ jsonrpc: "2.0", id: body.id, result: scenario.contractCode ?? "0x6000" });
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
  assert.equal(quote.accepts[0].asset.toLowerCase(), asset.toLowerCase());
  assert.equal(quote.accepts[0].amount, "10000");
  assert.equal(quote.accepts[0].payTo.toLowerCase(), payTo.toLowerCase());
  assert.deepEqual(calls, []);
});

test("mock rejects a malformed payment header before any outbound call", async context => {
  const calls = mockUpstreams(context);
  await assertNoRiskResult(await check("GET", "!invalid-base64!"));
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

test("mock reports the settled payment and skips risk sources when Base finds no contract", async context => {
  const calls = mockUpstreams(context, { contractCode: "0x" });
  const response = await check("GET", await mockSignature("GET"));

  assert.equal(response.status, 422);
  assert.ok(response.headers.get("PAYMENT-RESPONSE"));
  assert.deepEqual(await response.json(), { error: "no_base_contract_code", payment_settled: true });
  assert.deepEqual(calls, ["verify", "settle", "eth_getCode"]);
});
