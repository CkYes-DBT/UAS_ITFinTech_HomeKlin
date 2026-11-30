// How an order was paid, as the customer reads it (B8: Midtrans' payment_type, kept from the signed
// notification). The keys are message keys of "PaymentMethod"; a type HomeKlin has no word for reads
// as "other", and an order not paid yet has none.

export type PaymentMethodKey = "qris" | "bankTransfer" | "card" | "ewallet" | "store" | "other";

const methods: Record<string, PaymentMethodKey> = {
  qris: "qris",
  bank_transfer: "bankTransfer",
  echannel: "bankTransfer",
  permata: "bankTransfer",
  credit_card: "card",
  gopay: "ewallet",
  shopeepay: "ewallet",
  cstore: "store",
};

/**
 * The payment step's simulation note: it mentions the test card only where paying by card is offered,
 * which needs Midtrans' public key (QA 2026-11-29, E2E_005).
 */
export function sandboxBodyKey(clientKey: string | null): "sandboxBody" | "sandboxBodyNoCard" {
  return clientKey ? "sandboxBody" : "sandboxBodyNoCard";
}

export function paymentMethodKey(type: string | null): PaymentMethodKey | null {
  if (!type) return null;
  return Object.hasOwn(methods, type) ? methods[type] : "other";
}
