import type { SupabaseClient } from "@supabase/supabase-js";
import type { PaymentChoice } from "@/lib/payment/methods";
import { createSupabaseServiceClient } from "@/lib/supabase/service";
import { scoreRisk, type RiskAnswer } from "./client";
import { currentDeviceHash } from "./device";
import { channelFor, parseFeatures, type RiskChannel } from "./features";
import { ruleAnswer } from "./rules";

// The fraud gate in front of every charge (payOrder). It computes the payment's features from the
// database, asks the score service (2 s at most; the praktikum rules take over when it gives no usable
// answer), records the decision, and tells the caller allow, review or block. It throws when the
// assessment could not be recorded, and the caller then does not charge: a payment is never let through
// unrecorded. The customer is only ever told the decision, never the score or the reasons.
//
// An analyst's decision on a held payment covers the order from then on: approved lets its next
// attempts through, rejected refuses them, and while a review is waiting a new try is held again
// without making another review.

export type GateDecision = "allow" | "review" | "block";

export class RiskGateError extends Error {
  constructor(readonly step: "state" | "features" | "record") {
    super(`The payment could not be assessed (${step}).`);
    this.name = "RiskGateError";
  }
}

export type GateDeps = {
  /** The service-role client: the risk functions are granted to it alone. */
  supabase: Pick<SupabaseClient, "rpc">;
  fraudUrl: string | undefined;
  fetchFn?: typeof fetch;
  now?: () => number;
};

export type GateInput = { orderId: string; channel: RiskChannel; deviceHash: string };

type Rpc = Pick<SupabaseClient, "rpc">["rpc"];

/** The gate with its dependencies passed in (tests use this; payments use assessPayment). */
export async function runGate({ supabase, fraudUrl, fetchFn, now = Date.now }: GateDeps, input: GateInput): Promise<GateDecision> {
  const rpc: Rpc = supabase.rpc.bind(supabase);

  const state = await rpc("payment_risk_order_state", { p_order: input.orderId });
  if (state.error) throw new RiskGateError("state");
  if (state.data === "approved") return "allow";
  if (state.data === "rejected") return "block";
  if (state.data === "pending") return "review";

  const made = await rpc("payment_risk_features", { p_order: input.orderId, p_channel: input.channel, p_device_hash: input.deviceHash });
  const features = made.error ? null : parseFeatures(made.data);
  if (!features) throw new RiskGateError("features");

  const started = now();
  let answer: RiskAnswer;
  try {
    answer = await scoreRisk(features, { baseUrl: fraudUrl, fetchFn });
  } catch {
    answer = ruleAnswer(features);
  }
  const latency = Math.max(0, Math.round(now() - started));

  const recorded = await rpc("record_payment_risk", {
    p_order: input.orderId,
    p_channel: input.channel,
    p_device_hash: input.deviceHash,
    p_features: features,
    p_score: answer.score,
    p_decision: answer.decision,
    p_expected_loss: Math.round(answer.expected_loss_idr),
    p_reasons: answer.reasons,
    p_model_version: answer.model_version,
    p_thresholds: answer.thresholds,
    p_latency_ms: latency,
  });
  if (recorded.error) throw new RiskGateError("record");
  return answer.decision;
}

/** Assesses the payment the customer is about to make with the chosen method. Throws RiskGateError when it could not be recorded. */
export async function assessPayment(orderId: string, method: PaymentChoice["method"]): Promise<GateDecision> {
  return runGate(
    { supabase: createSupabaseServiceClient(), fraudUrl: process.env.FRAUD_URL },
    { orderId, channel: channelFor(method), deviceHash: await currentDeviceHash() },
  );
}
