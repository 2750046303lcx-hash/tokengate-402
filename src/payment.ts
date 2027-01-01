import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import { PaymentPayloadV2Schema } from "@x402/core/schemas";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { SettleError, VerifyError } from "@x402/core/types";
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse } from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { isAddress, zeroAddress } from "viem";
import {
  NETWORK, offers, SERVICE_NAME, USDC_ADDRESS, getDiscoveryExtension,
} from "./discovery";
import type { ScraperEnv } from "./scrape";
import type { PaymentUses } from "./payment-use";
import { withDeadline } from "./http";

const evmScheme = new ExactEvmScheme();
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const REQUIREMENTS_TIMEOUT_SECONDS = 60;
const VERIFY_TIMEOUT_MS = 30_000;
// PayAI may wait 100s for confirmation. This is separate from the signed authorization lifetime.
const SETTLE_TIMEOUT_MS = 110_000;

export interface Bindings extends ScraperEnv {
  PAYMENT_USES: PaymentUses;
  PAY_TO_ADDRESS: string;
  FACILITATOR_URL: string;
  BASE_RPC_URL: string;
}

export class PaymentConfigError extends Error {}

export function readPaymentConfig(env: Bindings) {
  if (typeof env?.PAYMENT_USES?.getByName !== "function") {
    throw new PaymentConfigError("Missing PAYMENT_USES");
  }
  if (!env?.PAY_TO_ADDRESS || !isAddress(env.PAY_TO_ADDRESS) || env.PAY_TO_ADDRESS === zeroAddress) {
    throw new PaymentConfigError("Invalid PAY_TO_ADDRESS");
  }
  function serviceUrl(key: "FACILITATOR_URL" | "BASE_RPC_URL") {
    let url: URL;
    try {
      url = new URL(env[key]);
    } catch {
      throw new PaymentConfigError("Invalid " + key);
    }
    if (url.protocol !== "https:" || url.username || url.password || url.hash ||
        (key === "FACILITATOR_URL" && url.search)) throw new PaymentConfigError("Invalid " + key);
    return url.href;
  }
  return { payTo: env.PAY_TO_ADDRESS, facilitatorUrl: serviceUrl("FACILITATOR_URL"), rpcUrl: serviceUrl("BASE_RPC_URL") };
}

export async function createQuote(payTo: string, request: Request, route: keyof typeof offers): Promise<PaymentRequired> {
  const offer = offers[route];
  const asset = await evmScheme.parsePrice(offer.price, NETWORK);
  if (asset.asset !== USDC_ADDRESS || asset.amount !== offer.amount ||
      asset.extra?.name !== "USD Coin" || asset.extra.version !== "2") {
    throw new PaymentConfigError("Unexpected Base USDC price configuration");
  }
  return {
    x402Version: 2,
    resource: {
      url: request.url,
      description: offer.description,
      mimeType: "application/json",
      serviceName: SERVICE_NAME,
    },
    accepts: [{
      scheme: evmScheme.scheme,
      network: NETWORK,
      asset: asset.asset,
      amount: asset.amount,
      payTo,
      maxTimeoutSeconds: REQUIREMENTS_TIMEOUT_SECONDS,
      extra: asset.extra,
    }],
    extensions: getDiscoveryExtension(request, route),
  };
}

// Keep exact USDC receipts small and do not echo arbitrary upstream diagnostics
// or nested metadata into HTTP headers after a successful charge.
export function encodeReceipt(settlement: SettleResponse, expectedAmount: string) {
  const { success, network, transaction, payer, amount, errorReason } = settlement;
  return encodePaymentResponseHeader({
    success,
    network,
    transaction,
    payer: typeof payer === "string" && isAddress(payer, { strict: false }) ? payer : undefined,
    amount: amount === expectedAmount ? amount : undefined,
    errorReason: typeof errorReason === "string" && errorReason.length <= 128 ? errorReason : undefined,
  });
}

export function paymentRequired(quote: PaymentRequired, code: string, settlement?: SettleResponse) {
  const payload = { ...quote, error: code };
  const headers = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": "private, no-store",
    "PAYMENT-REQUIRED": encodePaymentRequiredHeader(payload),
  });
  if (settlement) headers.set("PAYMENT-RESPONSE", encodeReceipt(settlement, quote.accepts[0].amount));
  return new Response(JSON.stringify(payload), { status: 402, headers });
}

export function readPayment(signature: string, quote: PaymentRequired): PaymentPayload | null {
  if (signature.length > 16_384) return null;
  try {
    const parsed = PaymentPayloadV2Schema.safeParse(decodePaymentSignatureHeader(signature));
    if (!parsed.success) return null;
    const [requirements] = quote.accepts;
    const { accepted, payload, resource } = parsed.data;
    if (resource && resource.url !== quote.resource.url) return null;
    if (accepted.scheme !== requirements.scheme || accepted.network !== requirements.network ||
        accepted.amount !== requirements.amount || accepted.asset.toLowerCase() !== requirements.asset.toLowerCase() ||
        accepted.payTo.toLowerCase() !== requirements.payTo.toLowerCase() ||
        accepted.maxTimeoutSeconds !== requirements.maxTimeoutSeconds ||
        accepted.extra?.name !== requirements.extra.name || accepted.extra?.version !== requirements.extra.version ||
        (accepted.extra?.assetTransferMethod ?? "eip3009") !== "eip3009") return null;

    const authorization = payload.authorization;
    if (typeof payload.signature !== "string" || !/^0x(?:[a-fA-F0-9]{2})+$/.test(payload.signature) ||
        !authorization || typeof authorization !== "object" || Array.isArray(authorization) ||
        !("from" in authorization) || typeof authorization.from !== "string" ||
        !isAddress(authorization.from, { strict: false }) || authorization.from === zeroAddress ||
        authorization.from.toLowerCase() === requirements.payTo.toLowerCase() ||
        !("nonce" in authorization) || typeof authorization.nonce !== "string" ||
        !/^0x[0-9a-fA-F]{64}$/.test(authorization.nonce) ||
        !("validAfter" in authorization) || typeof authorization.validAfter !== "string" ||
        !/^\d{1,78}$/.test(authorization.validAfter) ||
        !("validBefore" in authorization) || typeof authorization.validBefore !== "string" ||
        !/^\d{1,78}$/.test(authorization.validBefore) ||
        !("to" in authorization) || typeof authorization.to !== "string" ||
        authorization.to.toLowerCase() !== requirements.payTo.toLowerCase() ||
        !("value" in authorization) || authorization.value !== requirements.amount) return null;

    return {
      x402Version: 2,
      accepted: requirements,
      resource: quote.resource,
      payload,
      extensions: quote.extensions,
    };
  } catch {
    return null;
  }
}

type PaymentOutcome =
  | { status: "settled"; settlement: SettleResponse }
  | { status: "rejected"; code: string; settlement?: SettleResponse }
  | { status: "unavailable"; code: string; settlement?: SettleResponse };

// Only explicit rejections justify a new quote. A used nonce, conflict, or an
// unfamiliar failure can indicate a previous transfer whose response was lost.
const definiteRejections = new Set([
  "invalid_signature", "invalid_transaction", "invalid_payload", "insufficient_funds",
  "invalid_exact_evm_signature", "invalid_exact_evm_non_canonical_signature",
  "invalid_exact_evm_failed_to_parse_signature", "invalid_exact_evm_payload",
  "invalid_exact_evm_payload_recipient_mismatch", "invalid_exact_evm_payload_authorization_value_mismatch",
  "invalid_exact_evm_insufficient_balance", "invalid_exact_evm_transaction_failed",
]);

function verificationFailure(reason?: string, statusCode = 200): PaymentOutcome {
  if ([200, 400, 402].includes(statusCode) && definiteRejections.has(reason ?? "")) {
    return { status: "rejected", code: "payment_verification_failed" };
  }
  return { status: "unavailable", code: "payment_settlement_unconfirmed" };
}

export async function verifyAndSettle(
  facilitatorUrl: string,
  payment: PaymentPayload,
  requirements: PaymentRequirements,
): Promise<PaymentOutcome> {
  const authorization = payment.payload.authorization as { from: string };
  const matchesPayer = (payer?: string) => payer === undefined ||
    (typeof payer === "string" && payer.toLowerCase() === authorization.from.toLowerCase());
  // The SDK aborts the HTTP request. The outer deadlines also bound a stalled body reader.
  try {
    const verifier = new HTTPFacilitatorClient({ url: facilitatorUrl, timeoutMs: VERIFY_TIMEOUT_MS });
    const verification = await withDeadline(VERIFY_TIMEOUT_MS, () => verifier.verify(payment, requirements));
    if (verification.isValid !== true) return verificationFailure(verification.invalidReason);
    if (verification.invalidReason || !matchesPayer(verification.payer)) {
      return { status: "unavailable", code: "payment_verification_unavailable" };
    }
  } catch (error) {
    if (error instanceof VerifyError && [400, 402, 409].includes(error.statusCode)) {
      return verificationFailure(error.invalidReason, error.statusCode);
    }
    return { status: "unavailable", code: "payment_verification_unavailable" };
  }

  let settlement: SettleResponse;
  let ambiguousStatus = false;
  try {
    const settler = new HTTPFacilitatorClient({ url: facilitatorUrl, timeoutMs: SETTLE_TIMEOUT_MS });
    settlement = await withDeadline(SETTLE_TIMEOUT_MS, () => settler.settle(payment, requirements));
  } catch (error) {
    if (!(error instanceof SettleError)) {
      return { status: "unavailable", code: "payment_settlement_unconfirmed" };
    }
    ambiguousStatus = ![400, 402].includes(error.statusCode);
    settlement = {
      success: false,
      network: error.network ?? NETWORK,
      transaction: error.transaction ?? "",
      errorReason: error.errorReason,
      payer: error.payer,
    };
  }

  if (settlement.network !== NETWORK || typeof settlement.transaction !== "string" ||
      (settlement.transaction && !TX_HASH.test(settlement.transaction))) {
    return { status: "unavailable", code: "payment_settlement_unconfirmed" };
  }
  if (settlement.success === false) {
    if (ambiguousStatus || settlement.transaction ||
        !definiteRejections.has(settlement.errorReason ?? "")) {
      return { status: "unavailable", code: "payment_settlement_unconfirmed", settlement };
    }
    return { status: "rejected", code: "payment_settlement_failed", settlement };
  }
  if (settlement.success !== true || !matchesPayer(settlement.payer) || !settlement.transaction ||
      /^0x0{64}$/.test(settlement.transaction) || settlement.errorReason ||
      (settlement.amount !== undefined && settlement.amount !== requirements.amount)) {
    return { status: "unavailable", code: "payment_settlement_unconfirmed" };
  }
  return { status: "settled", settlement };
}
