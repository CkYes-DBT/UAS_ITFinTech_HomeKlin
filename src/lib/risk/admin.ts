import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

// What /admin/risk shows, read through the admin_risk_* functions (supabase/migrations/20261130100000_
// payment_risk.sql). They answer only an admin's own session; for anyone else they raise not_admin.
// Numbers may arrive as text (a bigint or numeric column), so they are parsed, not trusted.

export class RiskAdminError extends Error {
  constructor(what: string) {
    super(`Could not read ${what}.`);
    this.name = "RiskAdminError";
  }
}

const numeric = z.union([z.number(), z.string().regex(/^-?\d+(\.\d+)?$/).transform(Number)]);

const reasonSchema = z.object({ feature: z.string(), value: z.union([numeric, z.string().max(60)]).catch(0), impact: numeric.catch(0) });
export type RiskReason = z.infer<typeof reasonSchema>;
const reasonsSchema = z.array(z.unknown()).transform((items) =>
  items.flatMap((item) => {
    const parsed = reasonSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  }),
);

/** What the analyst sees about the customer: the features that were scored. Missing ones stay undefined. */
export type RiskContext = Partial<{
  acctAgeDays: number;
  newDevice: boolean;
  newBeneficiary: boolean;
  txnCount1h: number;
  txnCount24h: number;
  failedLogin24h: number;
  geoDistanceKm: number;
  hour: number;
  amountVsAvg: number;
}>;

function contextOf(features: unknown): RiskContext {
  const parsed = z.record(z.string(), z.unknown()).safeParse(features);
  if (!parsed.success) return {};
  const number = (key: string) => {
    const value = numeric.safeParse(parsed.data[key]);
    return value.success ? value.data : undefined;
  };
  const flag = (key: string) => {
    const value = number(key);
    return value === undefined ? undefined : value >= 1;
  };
  return {
    acctAgeDays: number("acct_age_days"),
    newDevice: flag("new_device"),
    newBeneficiary: flag("new_beneficiary"),
    txnCount1h: number("txn_count_1h"),
    txnCount24h: number("txn_count_24h"),
    failedLogin24h: number("failed_login_24h"),
    geoDistanceKm: number("geo_distance_km"),
    hour: number("hour"),
    amountVsAvg: number("amount_vs_avg"),
  };
}

export type RiskKpis = {
  assessed: number;
  held: number;
  blocked: number;
  lossPreventedIdr: number;
  /** Rejected / (approved + rejected); null before any review. */
  reviewPrecision: number | null;
  medianDecisionSeconds: number | null;
  latencyP95Ms: number | null;
};

const kpiSchema = z.object({
  assessed: numeric,
  held: numeric,
  blocked: numeric,
  loss_prevented_idr: numeric,
  review_precision: numeric.nullable(),
  median_decision_seconds: numeric.nullable(),
  latency_p95_ms: numeric.nullable(),
});

export async function readRiskKpis(client: SupabaseClient, days = 30): Promise<RiskKpis> {
  const { data, error } = await client.rpc("admin_risk_kpis", { p_days: days });
  const row = kpiSchema.safeParse(((data ?? []) as unknown[])[0]);
  if (error || !row.success) throw new RiskAdminError("the risk numbers");
  const k = row.data;
  return {
    assessed: k.assessed,
    held: k.held,
    blocked: k.blocked,
    lossPreventedIdr: k.loss_prevented_idr,
    reviewPrecision: k.review_precision,
    medianDecisionSeconds: k.median_decision_seconds,
    latencyP95Ms: k.latency_p95_ms,
  };
}

export type RiskQueueItem = {
  assessmentId: string;
  orderCode: string | null;
  channel: string;
  amountIdr: number;
  score: number;
  expectedLossIdr: number;
  reasons: RiskReason[];
  context: RiskContext;
  modelVersion: string;
  createdAt: string;
};

const queueSchema = z.array(
  z.object({
    assessment_id: z.string(),
    order_code: z.string().nullable(),
    channel: z.string(),
    amount_idr: numeric,
    score: numeric,
    expected_loss_idr: numeric,
    reasons: reasonsSchema,
    features: z.unknown(),
    model_version: z.string(),
    created_at: z.string(),
  }),
);

export async function readRiskQueue(client: SupabaseClient): Promise<RiskQueueItem[]> {
  const { data, error } = await client.rpc("admin_risk_queue");
  const rows = queueSchema.safeParse(data ?? []);
  if (error || !rows.success) throw new RiskAdminError("the review queue");
  return rows.data.map((row) => ({
    assessmentId: row.assessment_id,
    orderCode: row.order_code,
    channel: row.channel,
    amountIdr: row.amount_idr,
    score: row.score,
    expectedLossIdr: row.expected_loss_idr,
    reasons: row.reasons,
    context: contextOf(row.features),
    modelVersion: row.model_version,
    createdAt: row.created_at,
  }));
}

export const recentFilters = ["all", "allow", "review", "block", "approved", "rejected"] as const;
export type RecentFilter = (typeof recentFilters)[number];

/** The filter chosen in the address, or "all" for anything else. */
export function parseRecentFilter(value: string | string[] | undefined): RecentFilter {
  const one = Array.isArray(value) ? value[0] : value;
  return recentFilters.find((filter) => filter === one) ?? "all";
}

export type RiskRecentRow = {
  assessmentId: string;
  orderCode: string | null;
  channel: string;
  amountIdr: number;
  score: number;
  decision: "allow" | "review" | "block";
  reviewStatus: "pending" | "approved" | "rejected" | null;
  reasons: RiskReason[];
  note: string | null;
  createdAt: string;
};

const recentSchema = z.array(
  z.object({
    assessment_id: z.string(),
    order_code: z.string().nullable(),
    channel: z.string(),
    amount_idr: numeric,
    score: numeric,
    decision: z.enum(["allow", "review", "block"]),
    review_status: z.enum(["pending", "approved", "rejected"]).nullable(),
    reasons: reasonsSchema,
    note: z.string().nullable(),
    created_at: z.string(),
  }),
);

export async function readRiskRecent(client: SupabaseClient, filter: RecentFilter, limit = 50): Promise<RiskRecentRow[]> {
  const { data, error } = await client.rpc("admin_risk_recent", { p_filter: filter === "all" ? null : filter, p_limit: limit });
  const rows = recentSchema.safeParse(data ?? []);
  if (error || !rows.success) throw new RiskAdminError("the recent decisions");
  return rows.data.map((row) => ({
    assessmentId: row.assessment_id,
    orderCode: row.order_code,
    channel: row.channel,
    amountIdr: row.amount_idr,
    score: row.score,
    decision: row.decision,
    reviewStatus: row.review_status,
    reasons: row.reasons,
    note: row.note,
    createdAt: row.created_at,
  }));
}
