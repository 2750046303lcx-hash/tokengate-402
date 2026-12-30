import assert from "node:assert/strict";
import { setImmediate, setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { readJson } from "../src/http.ts";
import { checkTokenRisk } from "../src/risk.ts";

const address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const token = address.toLowerCase();
const otherToken = "0x0000000000000000000000000000000000000001";

function goPlusFixture(overrides: Record<string, string> = {}) {
  return {
    code: 1,
    result: {
      [token]: {
        is_honeypot: "0",
        is_open_source: "1",
        buy_tax: "0.05",
        sell_tax: "0.09",
        ...overrides,
      },
    },
  };
}

function honeypotFixture(isHoneypot = false) {
  return {
    token: { address },
    chain: { id: "8453" },
    simulationSuccess: true,
    honeypotResult: { isHoneypot },
    simulationResult: { buyTax: 3, sellTax: 7 },
  };
}

function poolFixture(pairAddress: string, usd: number) {
  return {
    chainId: "base",
    pairAddress,
    baseToken: { address },
    quoteToken: { address: otherToken },
    liquidity: { usd },
  };
}

function sourceUrl(input: Parameters<typeof fetch>[0]): URL {
  return new URL(input instanceof Request ? input.url : input.toString());
}

test("mock fetches three Base sources in parallel and normalizes their response", async () => {
  const fixtures = new Map<string, unknown>([
    [`https://api.gopluslabs.io/api/v1/token_security/8453?contract_addresses=${token}`, goPlusFixture()],
    [`https://api.honeypot.is/v2/IsHoneypot?address=${token}&chainID=8453`, honeypotFixture()],
    [`https://api.dexscreener.com/token-pairs/v1/base/${token}`, [
      poolFixture("pool-a", 15_000),
      poolFixture("POOL-A", 16_000),
      { ...poolFixture("pool-b", 10_000), baseToken: { address: otherToken }, quoteToken: { address } },
      { ...poolFixture("other-chain", 1_000_000), chainId: "ethereum" },
      { ...poolFixture("other-token", 2_000_000), baseToken: { address: otherToken } },
    ]],
  ]);
  const pending: (() => void)[] = [];
  const requested = new Set<string>();
  const fetcher: typeof fetch = (input, init) => {
    const url = sourceUrl(input).href;
    requested.add(url);
    assert.ok(fixtures.has(url), `Unexpected upstream URL ${url}`);
    assert.equal(new Headers(init?.headers).get("Accept"), "application/json");
    assert.ok(init?.signal instanceof AbortSignal);
    return new Promise(resolve => {
      pending.push(() => resolve(Response.json(fixtures.get(url))));
    });
  };

  const request = checkTokenRisk(address, fetcher);
  await setImmediate();
  assert.equal(pending.length, 3, "Every source should start before the first source responds");
  assert.deepEqual(requested, new Set(fixtures.keys()));
  for (const respond of pending) respond();

  assert.deepEqual(await request, {
    verdict: "SAFE",
    risk_score: 0,
    red_flags: [],
    liquidity_usd: 25_000,
    is_honeypot: false,
    buy_tax: 5,
    sell_tax: 9,
    sources_status: { goplus: "ok", honeypot_is: "ok", dexscreener: "ok" },
  });
});

test("mock treats a positive honeypot signal as dangerous when the sources disagree", async () => {
  const payloads = new Map<string, unknown>([
    ["api.gopluslabs.io", goPlusFixture()],
    ["api.honeypot.is", honeypotFixture(true)],
    ["api.dexscreener.com", [poolFixture("pool-a", 25_000)]],
  ]);
  const result = await checkTokenRisk(address, async input => Response.json(payloads.get(sourceUrl(input).hostname)));

  assert.equal(result.verdict, "DANGER");
  assert.equal(result.risk_score, 100);
  assert.equal(result.is_honeypot, true);
  assert.ok(result.red_flags.includes("HONEYPOT_DETECTED"));
  assert.ok(result.red_flags.includes("HONEYPOT_SOURCES_DISAGREE"));
});

test("mock does not mark an unidentifiable token or malformed pool address as safe", async () => {
  const result = await checkTokenRisk(address, async input => {
    switch (sourceUrl(input).hostname) {
      case "api.gopluslabs.io":
        return Response.json(goPlusFixture());
      case "api.honeypot.is":
        return Response.json({ ...honeypotFixture(), token: {}, chain: {} });
      default:
        return Response.json([{ ...poolFixture("pool-a", 25_000), baseToken: { address: [address] } }]);
    }
  });
  assert.equal(result.verdict, "CAUTION");
  assert.equal(result.liquidity_usd, null);
  assert.deepEqual(result.sources_status, { goplus: "ok", honeypot_is: "partial", dexscreener: "no_data" });
});

test("mock bounds upstream JSON by streamed bytes and cancels an oversized body", async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(4));
      controller.enqueue(new Uint8Array(4));
    },
    cancel() { cancelled = true; },
  }), { headers: { "Content-Length": "2" } });
  await assert.rejects(readJson(response, 7), /too large/);
  assert.equal(cancelled, true);
  assert.deepEqual(await readJson(new Response('{"a":1}'), 7), { a: 1 });
});

test("mock keeps the other results when one source reaches its five-second timeout", { timeout: 8_000 }, async () => {
  const started = performance.now();
  const request = checkTokenRisk(address, async (input, init) => {
    switch (sourceUrl(input).hostname) {
      case "api.gopluslabs.io":
        return Response.json(goPlusFixture());
      case "api.honeypot.is":
        await setTimeout(30_000, undefined, { signal: init?.signal ?? undefined });
        throw new Error("The Honeypot.is request never received an abort signal");
      case "api.dexscreener.com":
        return Response.json([poolFixture("pool-a", 25_000)]);
      default:
        throw new Error("Unexpected upstream");
    }
  });

  // Some transports deliver headers but never finish reading the body, even after abort.
  let cancelled = false;
  const stalledBody = checkTokenRisk(address, async input => {
    switch (sourceUrl(input).hostname) {
      case "api.gopluslabs.io":
        return Response.json(goPlusFixture());
      case "api.honeypot.is":
        return Response.json(honeypotFixture(true));
      default:
        return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
    }
  });
  const [result, stalled] = await Promise.all([request, stalledBody]);
  assert.equal(cancelled, true);
  assert.equal(stalled.verdict, "DANGER");
  assert.equal(stalled.sources_status.dexscreener, "timeout");
  assert.equal(stalled.liquidity_usd, null);

  assert.ok(performance.now() - started >= 4_900, "The source should get about five seconds to respond");
  assert.equal(result.verdict, "CAUTION");
  assert.equal(result.liquidity_usd, 25_000);
  assert.equal(result.is_honeypot, false);
  assert.ok(result.red_flags.includes("SOURCE_DATA_INCOMPLETE"));
  assert.deepEqual(result.sources_status, { goplus: "ok", honeypot_is: "timeout", dexscreener: "ok" });
});

test("mock leaves missing evidence unknown when all three sources are unavailable", async () => {
  const result = await checkTokenRisk(address, async input => {
    if (sourceUrl(input).hostname === "api.gopluslabs.io") {
      return new Response(null, { status: 503 });
    }
    if (sourceUrl(input).hostname === "api.honeypot.is") {
      return new Response(null, { status: 404 });
    }
    return new Response("not JSON", { status: 200 });
  });

  assert.equal(result.verdict, "CAUTION");
  assert.equal(result.is_honeypot, null);
  assert.equal(result.buy_tax, null);
  assert.equal(result.sell_tax, null);
  assert.equal(result.liquidity_usd, null);
  assert.ok(result.red_flags.includes("SOURCE_DATA_INCOMPLETE"));
  assert.deepEqual(result.sources_status, { goplus: "error", honeypot_is: "no_data", dexscreener: "error" });
});

test("live fetches and scores the three public sources for Base USDC", { timeout: 8_000 }, async context => {
  const transports: Record<string, string> = {};
  const result = await checkTokenRisk(address, async (input, init) => {
    const host = sourceUrl(input).hostname;
    try {
      const response = await fetch(input, init);
      transports[host] = `HTTP ${response.status}`;
      return response;
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      const code = cause && typeof cause === "object" && "code" in cause ? String(cause.code) : undefined;
      transports[host] = code ?? (error instanceof Error ? error.name : "fetch error");
      throw error;
    }
  });

  context.diagnostic(JSON.stringify({ address, ...result, upstream_requests: transports }));
  for (const [source, status] of Object.entries(result.sources_status)) {
    assert.ok(status === "ok" || status === "partial", `${source} returned ${status} without usable data`);
  }
  assert.ok(result.risk_score >= 0 && result.risk_score <= 100);
});
