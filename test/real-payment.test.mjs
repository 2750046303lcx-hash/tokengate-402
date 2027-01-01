import assert from "node:assert/strict";
import { test } from "node:test";
import { format } from "node:util";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader } from "@x402/core/http";
import { authorizationTypes } from "@x402/evm";
import { encodeAbiParameters, encodeEventTopics, parseAbi, verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { matchesTransfer, runPayment } from "../scripts/test-real-payment.mjs";
import app from "../src/index.ts";
import { offlinePaymentUses } from "./payment-uses.ts";

const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const endpoint = `https://api.paygate402.xyz/check?address=${usdc}`;
const env = {
  PAYMENT_USES: offlinePaymentUses(),
  PAY_TO_ADDRESS: "0x2140ef918699e6C8Fe40Ac3bE05eCB274753c5F9",
  FACILITATOR_URL: "https://facilitator.test",
  BASE_RPC_URL: "https://rpc.test",
};
const hash = `0x${"3".repeat(64)}`;

test("chain check requires both the native USDC transfer and this authorization in a successful tx", () => {
  const buyer = "0x0000000000000000000000000000000000000042";
  const nonce = `0x${"2".repeat(64)}`;
  const expected = { hash, buyer, nonce };
  const abi = parseAbi([
    "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
    "event Transfer(address indexed from, address indexed to, uint256 value)",
  ]);
  const logs = [
    { address: usdc, topics: encodeEventTopics({ abi, eventName: "AuthorizationUsed",
      args: { authorizer: buyer, nonce } }), data: "0x" },
    { address: usdc, topics: encodeEventTopics({ abi, eventName: "Transfer",
      args: { from: buyer, to: env.PAY_TO_ADDRESS } }), data: encodeAbiParameters([{ type: "uint256" }], [10000n]) },
  ];
  const receipt = { status: "success", transactionHash: hash, logs };
  assert.ok(matchesTransfer(receipt, expected));
  assert.ok(!matchesTransfer(receipt, { ...expected, nonce: hash }));
  assert.ok(!matchesTransfer({ ...receipt, status: "reverted" }, expected));
  assert.ok(!matchesTransfer({ ...receipt, logs: logs.slice(1) }, expected));
  assert.ok(!matchesTransfer({ ...receipt, logs: [logs[0], { ...logs[1], address: buyer }] }, expected));
});

// Exercise the CLI and real Worker together. All external calls stay in this process.
function fixture(t, { changeQuote, disconnect, dropReceipt, invalidReport } = {}) {
  const key = generatePrivateKey();
  const buyer = privateKeyToAccount(key).address;
  const state = { buyer, requests: [], reads: 0, confirmations: [], logs: [] };
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href === env.FACILITATOR_URL + "/verify") return Response.json({ isValid: true, payer: buyer });
    if (url.href === env.FACILITATOR_URL + "/settle") return Response.json({
      success: true, transaction: hash, network: "eip155:8453", payer: buyer, amount: "10000",
    });
    if (url.origin === env.BASE_RPC_URL) return Response.json({ jsonrpc: "2.0", id: 1, result: "0x6000" });
    if (url.hostname === "api.gopluslabs.io") return Response.json({
      code: 1, result: { [usdc.toLowerCase()]: { is_honeypot: "0", buy_tax: "0", sell_tax: "0" } },
    });
    if (url.hostname === "api.honeypot.is") return Response.json({
      token: { address: usdc }, chain: { id: "8453" }, simulationSuccess: true,
      honeypotResult: { isHoneypot: false }, simulationResult: { buyTax: 0, sellTax: 0 },
    });
    if (url.hostname === "api.dexscreener.com") return Response.json([{
      chainId: "base", pairAddress: "pool", baseToken: { address: usdc }, liquidity: { usd: 50000 },
    }]);
    throw new Error("Unexpected external call in offline test");
  });

  const options = {
    readKey() { state.reads++; return key; },
    log(...args) { state.logs.push(format(...args)); },
    async confirmTransfer({ hash, buyer, nonce }) {
      state.confirmations.push({ hash, buyer, nonce });
      return true;
    },
    async fetcher(url, init) {
      const request = new Request(url, init);
      const header = request.headers.get("PAYMENT-SIGNATURE");
      state.requests.push({ url: request.url, signed: Boolean(header), redirect: request.redirect });
      if (header) {
        state.payment = decodePaymentSignatureHeader(header);
        state.header = header;
        if (disconnect) throw new Error("Lost connection");
      }
      const response = await app.request(request, {}, env);
      if (!header) {
        state.quote = await response.clone().json();
        if (changeQuote) {
          changeQuote(state.quote);
          const headers = new Headers(response.headers);
          headers.set("PAYMENT-REQUIRED", encodePaymentRequiredHeader(state.quote));
          return Response.json(state.quote, { status: 402, headers });
        }
      }
      if (header && dropReceipt) response.headers.delete("PAYMENT-RESPONSE");
      if (header && invalidReport) return Response.json({}, { headers: response.headers });
      return response;
    },
  };
  t.after(() => {
    const output = state.logs.join("\n");
    for (const secret of [key.slice(2), state.header, state.payment?.payload.signature?.slice(2)]) {
      if (secret) assert.ok(!output.includes(secret), "Payment logs exposed sensitive data");
    }
  });
  return { state, options };
}

test("dry run gets a real Worker quote without opening a wallet", async t => {
  const { state, options } = fixture(t);
  await runPayment({ ...options, dryRun: true });
  assert.equal(state.reads, 0);
  assert.deepEqual(state.requests, [{ url: endpoint, signed: false, redirect: "error" }]);
  assert.equal(state.confirmations.length, 0);
});

test("offline one-cent EIP-3009 payment matches the quote, receipt and Base transfer", async t => {
  const { state, options } = fixture(t);
  await runPayment(options);
  assert.deepEqual(state.requests, [false, true].map(signed => ({ url: endpoint, signed, redirect: "error" })));
  const { accepted, payload, resource, x402Version } = state.payment;
  assert.equal(x402Version, 2);
  assert.deepEqual(accepted, state.quote.accepts[0]);
  assert.equal(resource.url, endpoint);
  const { authorization, signature } = payload;
  assert.equal(authorization.from, state.buyer);
  assert.equal(authorization.to, env.PAY_TO_ADDRESS);
  assert.equal(authorization.value, "10000");
  assert.match(authorization.nonce, /^0x[0-9a-f]{64}$/i);
  const now = Math.floor(Date.now() / 1000);
  assert.ok(Number(authorization.validAfter) <= now);
  assert.ok(Number(authorization.validBefore) > now && Number(authorization.validBefore) <= now + 60);
  assert.ok(await verifyTypedData({
    address: state.buyer,
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: usdc },
    types: authorizationTypes, primaryType: "TransferWithAuthorization",
    message: authorization, signature,
  }));
  assert.deepEqual(state.confirmations, [{ hash, buyer: state.buyer, nonce: authorization.nonce }]);
  const output = state.logs.join("\n");
  assert.ok(output.includes(`https://basescan.org/tx/${hash}`));
  assert.ok(output.includes("verdict"));
});

for (const [field, value] of Object.entries({
  amount: "10001", network: "eip155:84532", payTo: usdc, asset: env.PAY_TO_ADDRESS,
  extra: { name: "USD Coin", version: "2", assetTransferMethod: "permit2" },
})) {
  test(`tampering with ${field} prevents payment submission`, async t => {
    const { state, options } = fixture(t, { changeQuote: quote => { quote.accepts[0][field] = value; } });
    await assert.rejects(runPayment(options));
    assert.deepEqual(state.requests.map(r => r.signed), [false]);
  });
}

for (const failure of ["disconnect", "dropReceipt", "invalidReport"]) {
  test(`${failure} after submission fails without a second signed request`, async t => {
    const { state, options } = fixture(t, { [failure]: true });
    await assert.rejects(runPayment(options));
    assert.deepEqual(state.requests.map(r => r.signed), [false, true]);
  });
}
