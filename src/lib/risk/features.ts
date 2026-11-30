import { z } from "zod";
import type { PaymentChoice } from "@/lib/payment/methods";

// The features of a payment that the fraud gate scores (contract: markdown/tasks/offline-contract.md,
// "Kontrak skor"). They are computed in the database from real data (payment_risk_features(), supabase/
// migrations/20261130100000_payment_risk.sql), never taken from the browser. Booleans are 0 or 1.

export const riskChannels = ["QRIS", "Transfer", "E-Wallet", "Kartu"] as const;
export type RiskChannel = (typeof riskChannels)[number];

/** The channel the score service knows for the way the customer chose to pay: QRIS, Transfer or Kartu. */
export function channelFor(method: PaymentChoice["method"]): RiskChannel {
  switch (method) {
    case "qris":
      return "QRIS";
    case "bank":
      return "Transfer";
    case "card":
      return "Kartu";
  }
}

export const featuresSchema = z.object({
  channel: z.enum(riskChannels),
  hour: z.number().int().min(0).max(23),
  amount: z.number().positive(),
  acct_age_days: z.number().min(0),
  new_device: z.number().min(0).max(1),
  new_beneficiary: z.number().min(0).max(1),
  txn_count_1h: z.number().min(0),
  txn_count_24h: z.number().min(0),
  failed_login_24h: z.number().min(0),
  geo_distance_km: z.number().min(0),
  amount_vs_avg: z.number().min(0),
});

export type RiskFeatures = z.infer<typeof featuresSchema>;

/** The features the database made, or null when they are not in the agreed shape. */
export function parseFeatures(value: unknown): RiskFeatures | null {
  const parsed = featuresSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
