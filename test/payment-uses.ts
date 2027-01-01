import { PaymentUse, type PaymentUses } from "../src/payment-use";

// Keep the production claim code but replace the private storage binding.
export function offlinePaymentUses(): PaymentUses {
  const records = new Map<string, boolean>();
  return {
    getByName(name) {
      const kv = {
        get(key: string) { return records.get(name + "/" + key); },
        put(key: string, value: boolean) { records.set(name + "/" + key, value); },
      };
      return { async fetch() { return new PaymentUse({ storage: { kv } }).fetch(); } };
    },
  };
}
