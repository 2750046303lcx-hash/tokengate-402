import type { PaymentPayload } from "@x402/core/types";
import { withDeadline } from "./http";

export interface PaymentUses {
  getByName(name: string): { fetch(url: string, init: RequestInit): Promise<Response> };
}

interface ClaimState {
  storage: { kv: { get(key: string): unknown; put(key: string, value: boolean): void } };
}

// Private Durable Object, one per EIP-3009 authorization. Synchronous SQLite
// access keeps the read and write in the same turn, even for concurrent callers.
export class PaymentUse {
  constructor(private readonly state: ClaimState) {}

  fetch() {
    const { kv } = this.state.storage;
    if (kv.get("used") !== undefined) return new Response(null, { status: 409 });
    kv.put("used", true);
    return new Response(null, { status: 204 });
  }
}

// PayAI may return the original success receipt during reconciliation.
// Claim only confirmed payments and never key by URL, signature bytes or tx hash
// (one Base transaction may contain multiple distinct paid authorizations).
export async function claimPayment(uses: PaymentUses, payment: PaymentPayload) {
  const { from, nonce } = payment.payload.authorization as { from: string; nonce: string };
  const identity = [payment.accepted.network, payment.accepted.asset, from, nonce].join(":").toLowerCase();
  try {
    const stub = uses.getByName(identity);
    const response = await withDeadline(5_000, signal =>
      stub.fetch("https://payment-use.internal/claim", { method: "POST", signal }));
    if (response.status === 204) return "claimed";
    if (response.status === 409) return "payment_already_used";
  } catch {
    // The transfer has already settled. Never grant access on a storage error.
  }
  return "payment_claim_unavailable";
}
