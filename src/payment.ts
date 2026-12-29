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
  AMOUNT, CHECK_DESCRIPTION, NETWORK, PRICE, SERVICE_NAME, USDC_ADDRESS, getDiscoveryExtension,
} from "./discovery";

const evmScheme = new ExactEvmScheme();
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const REQUIREMENTS_TIMEOUT_SECONDS = 60;
const FACILITATOR_TIMEOUT_MS = 30_000;

export interface Bindings {
  PAY_TO_ADDRESS: string;
  FACILITATOR_URL: string;
  BASE_RPC_URL: string;
}

export function readPaymentConfig(env: Bindings) {
  if (!env.PAY_TO_ADDRESS || !isAddress(env.PAY_TO_ADDRESS) || env.PAY_TO_ADDRESS === zeroAddress) {
    throw new Error("Invalid PAY_TO_ADDRESS");
  }
  const facilitator = new URL(env.FACILITATOR_URL);
  const rpc = new URL(env.BASE_RPC_URL);
  if (facilitator.protocol !== "https:" || facilitator.username || facilitator.password ||
      facilitator.search || facilitator.hash || rpc.protocol !== "https:") {
    throw new Error("Invalid HTTPS service URL");
  }
  return { payTo: env.PAY_TO_ADDRESS, facilitatorUrl: facilitator.href, rpcUrl: rpc.href };
}

export async function createQuote(payTo: string, request: Request): Promise<PaymentRequired> {
  const asset = await evmScheme.parsePrice(PRICE, NETWORK);
  if (asset.asset !== USDC_ADDRESS || asset.amount !== AMOUNT || !asset.extra) {
    throw new Error("Unexpected Base USDC price configuration");
  }
  return {
    x402Version: 2,
    resource: {
      url: new URL("/check", request.url).href,
      description: CHECK_DESCRIPTION,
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
    extensions: getDiscoveryExtension(request),
  };
}

export function paymentRequired(quote: PaymentRequired, code: string, settlement?: SettleResponse) {
  const payload = { ...quote, error: code };
  const headers = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": "private, no-store",
    "PAYMENT-REQUIRED": encodePaymentRequiredHeader(payload),
  });
  if (settlement) headers.set("PAYMENT-RESPONSE", encodePaymentResponseHeader(settlement));
  return new Response(JSON.stringify(payload), { status: 402, headers });
}

export function readPayment(signature: string, quote: PaymentRequired): PaymentPayload | null {
  if (signature.length > 16_384) return null;
  try {
    const parsed = PaymentPayloadV2Schema.safeParse(decodePaymentSignatureHeader(signature));
    if (!parsed.success) return null;
    const [requirements] = quote.accepts;
    const { accepted, payload } = parsed.data;
    if (accepted.scheme !== requirements.scheme || accepted.network !== requirements.network ||
        accepted.amount !== requirements.amount || accepted.asset.toLowerCase() !== requirements.asset.toLowerCase() ||
        accepted.payTo.toLowerCase() !== requirements.payTo.toLowerCase() ||
        accepted.maxTimeoutSeconds !== requirements.maxTimeoutSeconds ||
        accepted.extra?.name !== requirements.extra.name || accepted.extra?.version !== requirements.extra.version ||
        (accepted.extra?.assetTransferMethod ?? "eip3009") !== "eip3009") return null;

    const authorization = payload.authorization;
    if (!authorization || typeof authorization !== "object" || Array.isArray(authorization) ||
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

export async function verifyAndSettle(
  facilitatorUrl: string,
  payment: PaymentPayload,
  requirements: PaymentRequirements,
): Promise<PaymentOutcome> {
  const facilitator = new HTTPFacilitatorClient({ url: facilitatorUrl, timeoutMs: FACILITATOR_TIMEOUT_MS });
  try {
    const verification = await facilitator.verify(payment, requirements);
    if (verification.isValid !== true) return { status: "rejected", code: "payment_verification_failed" };
  } catch (error) {
    if (error instanceof VerifyError && [400, 402].includes(error.statusCode)) {
      return { status: "rejected", code: "payment_verification_failed" };
    }
    return { status: "unavailable", code: "payment_verification_unavailable" };
  }

  let settlement: SettleResponse;
  try {
    settlement = await facilitator.settle(payment, requirements);
  } catch (error) {
    if (!(error instanceof SettleError) || ![400, 402, 409].includes(error.statusCode)) {
      return { status: "unavailable", code: "payment_settlement_unconfirmed" };
    }
    settlement = {
      success: false,
      network: error.network ?? NETWORK,
      transaction: error.transaction ?? "",
      errorReason: error.errorReason,
      payer: error.payer,
    };
  }

  if (settlement.success === false) {
    if (settlement.transaction || ["settlement_pending", "duplicate_settlement"].includes(settlement.errorReason ?? "")) {
      return { status: "unavailable", code: "payment_settlement_unconfirmed", settlement };
    }
    return { status: "rejected", code: "payment_settlement_failed", settlement };
  }
  if (settlement.success !== true || settlement.network !== NETWORK || !TX_HASH.test(settlement.transaction) ||
      /^0x0{64}$/.test(settlement.transaction) || settlement.errorReason ||
      (settlement.amount !== undefined && settlement.amount !== requirements.amount)) {
    return { status: "unavailable", code: "payment_settlement_unconfirmed" };
  }
  return { status: "settled", settlement };
}
