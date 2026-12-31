#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import { PaymentPayloadV2Schema, PaymentRequiredV2Schema } from "@x402/core/schemas";
import { isAddress, zeroAddress } from "viem";
import { z } from "zod";

const endpoint = "https://tokengate-402.2750046303lcx.workers.dev/check";
const network = "eip155:8453";
const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const recipient = "0x2140ef918699e6C8Fe40Ac3bE05eCB274753c5F9";

function matchesPrice(terms) {
  return terms.scheme === "exact" && terms.network === network && terms.amount === "10000"
    && terms.asset.toLowerCase() === usdc.toLowerCase()
    && terms.payTo.toLowerCase() === recipient.toLowerCase();
}

function toolResult(data, isError, receipt) {
  const result = {
    isError,
    structuredContent: data,
    content: [{ type: "text", text: JSON.stringify(data) }],
  };
  if (receipt) result._meta = { "x402/payment-response": receipt };
  return result;
}

function quoteResult(response, receipt, url) {
  const header = response.headers.get("PAYMENT-REQUIRED");
  const quote = PaymentRequiredV2Schema.parse(decodePaymentRequiredHeader(header));
  if (quote.resource.url !== url.href || quote.accepts.length !== 1 || !matchesPrice(quote.accepts[0])) {
    return toolResult({ error: "unexpected_payment_terms" }, true, receipt);
  }
  // The HTTP discovery example contains a sample verdict. Keep it out of unpaid tool results.
  if (quote.extensions?.bazaar) {
    delete quote.extensions.bazaar;
    if (!Object.keys(quote.extensions).length) delete quote.extensions;
  }
  return toolResult(quote, true, receipt);
}

async function checkToken({ address }, { mcpReq }) {
  const url = new URL(endpoint);
  url.searchParams.set("address", address);
  const headers = new Headers({ Accept: "application/json" });
  const payment = mcpReq._meta?.["x402/payment"];
  if (payment !== undefined) {
    const parsed = PaymentPayloadV2Schema.safeParse(payment);
    if (!parsed.success || !matchesPrice(parsed.data.accepted)
        || (parsed.data.resource && parsed.data.resource.url !== url.href)) {
      return toolResult({ error: "invalid_x402_payment" }, true);
    }
    headers.set("PAYMENT-SIGNATURE", encodePaymentSignatureHeader(parsed.data));
  }

  let receipt;
  try {
    // One HTTP request per call. Only the wallet can authorize a paid retry.
    const response = await fetch(url, {
      headers,
      redirect: "error",
      // A signed call may wait for verification, on-chain confirmation and risk sources.
      signal: AbortSignal.any([mcpReq.signal, AbortSignal.timeout(payment === undefined ? 15_000 : 160_000)]),
    });
    const receiptHeader = response.headers.get("PAYMENT-RESPONSE");
    if (receiptHeader) receipt = decodePaymentResponseHeader(receiptHeader);
    if (response.status === 402) return quoteResult(response, receipt, url);

    const data = await response.json();
    if (!response.ok) {
      return toolResult({ ...data, http_status: response.status }, true, receipt);
    }
    if (payment === undefined || receipt?.success !== true || receipt.errorReason || receipt.network !== network
        || !/^0x[0-9a-f]{64}$/i.test(receipt.transaction) || /^0x0{64}$/.test(receipt.transaction)
        || (receipt.amount !== undefined && receipt.amount !== "10000")) {
      return toolResult({ error: "unconfirmed_payment_receipt" }, true);
    }
    return toolResult(data, false, receipt);
  } catch {
    const error = payment === undefined ? "quote_unavailable" : "check_failed_after_payment_submission";
    return toolResult({ error }, true, receipt);
  }
}

serveStdio(() => {
  const server = new McpServer({ name: "tokengate-402", version: "1.0.0" });
  server.registerTool("check_base_token", {
    title: "Check a Base token",
    description: "Screen for honeypots, trading taxes and low liquidity. A check costs 0.01 USDC on Base. "
      + "An unsigned request returns an x402 quote. Use a wallet-enabled client to authorize payment.",
    inputSchema: z.strictObject({
      address: z.string().regex(/^0x[0-9a-fA-F]{40}$/)
        .refine(value => value !== zeroAddress && isAddress(value), "Invalid Base address")
        .describe("Deployed Base token contract address, in lowercase or EIP-55 checksum form."),
    }),
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
  }, checkToken);
  return server;
});
