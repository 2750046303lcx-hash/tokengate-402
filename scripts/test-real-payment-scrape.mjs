import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseEnv } from "node:util";
import { x402Client } from "@x402/core/client";
import {
  decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader,
} from "@x402/core/http";
import { PaymentRequiredV2Schema } from "@x402/core/schemas";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { createPublicClient, http, parseAbi, parseEventLogs } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";

// Independent buyer limits. Never follow an endpoint, recipient or RPC supplied by a quote.
const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const recipient = "0x2140ef918699e6C8Fe40Ac3bE05eCB274753c5F9";
const network = "eip155:8453";
const expectedAmount = "20000";
const expectedValue = 20000n;
const url = "https://api.paygate402.xyz/scrape";
const targetUrl = "https://example.com/";
const same = (a, b) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
const events = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
]);

function localKey() {
  // An explicitly supplied test wallet always takes precedence, even if invalid.
  if (process.env.TEST_BUYER_PRIVATE_KEY !== undefined) return process.env.TEST_BUYER_PRIVATE_KEY.trim();
  return parseEnv(readFileSync(new URL("../.env", import.meta.url), "utf8")).TEST_BUYER_PRIVATE_KEY?.trim();
}

export function matchesScrapeTransfer(receipt, { hash, buyer, nonce }) {
  if (receipt.status !== "success" || !same(receipt.transactionHash, hash)) return false;
  const logs = parseEventLogs({ abi: events, logs: receipt.logs.filter(log => same(log.address, usdc)) });
  return logs.some(({ eventName, args }) => eventName === "Transfer" &&
    same(args.from, buyer) && same(args.to, recipient) && args.value === expectedValue)
    && logs.some(({ eventName, args }) => eventName === "AuthorizationUsed" &&
      same(args.authorizer, buyer) && same(args.nonce, nonce));
}

async function confirmOnBase(expected) {
  // Only public, read-only RPCs may be retried. No signing material leaves this process for them.
  for (const rpc of ["https://mainnet.base.org", "https://base-rpc.publicnode.com"]) {
    try {
      const client = createPublicClient({ chain: base, transport: http(rpc, { retryCount: 0, timeout: 6000 }) });
      if (await client.getChainId() !== base.id) continue;
      const receipt = await client.getTransactionReceipt({ hash: expected.hash });
      if (matchesScrapeTransfer(receipt, expected)) return true;
    } catch { /* RPC may be rate limited or still indexing the block. */ }
  }
  return false;
}

class PaymentError extends Error {}

export async function runScrapePayment({
  dryRun = false, readKey = localKey, fetcher = fetch, confirmTransfer = confirmOnBase, log = console.log,
} = {}) {
  const request = signature => fetcher(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(signature ? 200_000 : 20_000),
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(signature && { "PAYMENT-SIGNATURE": signature }),
    },
    body: JSON.stringify({ url: targetUrl }),
  });
  const response = await request();
  if (response.status !== 402 || response.headers.has("PAYMENT-RESPONSE")) {
    throw new PaymentError(`预期免费报价 HTTP 402，实际 HTTP ${response.status}。未签名。`);
  }
  const header = decodePaymentRequiredHeader(response.headers.get("PAYMENT-REQUIRED"));
  const quote = PaymentRequiredV2Schema.parse(header);
  const [offer] = quote.accepts;
  if (!isDeepStrictEqual(header, await response.json()) || quote.resource.url !== url ||
      quote.accepts.length !== 1 || offer.scheme !== "exact" || offer.network !== network ||
      !same(offer.asset, usdc) || !same(offer.payTo, recipient) || offer.amount !== expectedAmount ||
      offer.maxTimeoutSeconds !== 60 || offer.extra?.name !== "USD Coin" || offer.extra.version !== "2" ||
      (offer.extra.assetTransferMethod ?? "eip3009") !== "eip3009") {
    throw new PaymentError("付款条件或报价头与正文不符，未签名。");
  }
  log("HTTP 402 · 0.02 USDC", JSON.stringify({ x402Version: 2, url, targetUrl, accepts: quote.accepts }, null, 2));
  if (dryRun) {
    log("Dry run · 未读取私钥、未签名、未付款。");
    return;
  }

  let account;
  try {
    const key = readKey()?.replace(/^0x/i, "");
    if (!/^[a-fA-F0-9]{64}$/.test(key ?? "")) throw new Error();
    account = privateKeyToAccount("0x" + key);
  } catch {
    throw new PaymentError("请在当前终端设置有效的专用买方 TEST_BUYER_PRIVATE_KEY。未提交付款。");
  }
  if (same(account.address, recipient)) throw new PaymentError("买方不能使用收款钱包。未提交付款。");
  const client = new x402Client().register(network, new ExactEvmScheme(account));
  const payload = await client.createPaymentPayload(quote);
  const { nonce } = payload.payload.authorization;
  const signature = encodePaymentSignatureHeader(payload);
  log("提交单次付款授权，保留公开 nonce 以便查账", nonce);
  try {
    const paid = await request(signature);
    const encoded = paid.headers.get("PAYMENT-RESPONSE");
    const receipt = encoded ? decodePaymentResponseHeader(encoded) : null;
    const hash = receipt?.transaction;
    const hasHash = /^0x[0-9a-f]{64}$/i.test(hash ?? "") && !/^0x0{64}$/i.test(hash);
    log(`HTTP ${paid.status} · Facilitator`, JSON.stringify(receipt));
    if (hasHash) log(`https://basescan.org/tx/${hash}`);
    if (!hasHash || receipt?.success !== true || receipt.errorReason || receipt.network !== network ||
        (receipt.amount !== undefined && receipt.amount !== expectedAmount) ||
        (receipt.payer !== undefined && !same(receipt.payer, account.address))) {
      throw new PaymentError("结算未获确认。请核查原授权及钱包，勿直接重跑。");
    }
    const result = await paid.json();
    const confirmed = await confirmTransfer({ hash, buyer: account.address, nonce });
    if (confirmed) log("已核对 Base 链上本次授权和 0.02 USDC 转入。");
    if (paid.status !== 200 || typeof result?.markdown !== "string" || !result?.metadata) {
      throw new PaymentError("已收到成功结算回执，但未拿到完整抓取结果。请保留交易哈希，勿重复支付。");
    }
    log("HTTP 200 · /scrape metadata", JSON.stringify(result.metadata, null, 2));
    log("--- MARKDOWN ---");
    log(result.markdown);
    if (!confirmed) throw new PaymentError("收到结算回执，独立链上核对尚未通过。请查看 BaseScan，勿重复支付。");
  } catch (error) {
    if (error instanceof PaymentError) throw error;
    throw new PaymentError("已提交授权，结果不确定。请核查钱包及原交易，勿直接重跑。");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--dry-run")) {
    console.error("npm run test:pay:scrape [-- --dry-run]");
    process.exitCode = 1;
  } else {
    try {
      await runScrapePayment({ dryRun: args.length === 1 });
    } catch (error) {
      // Wallet/SDK exceptions can contain sensitive input. Only print our own fixed messages.
      console.error(error instanceof PaymentError ? error.message : "获取报价或准备签名失败，未提交付款。");
      process.exitCode = 1;
    }
  }
}
