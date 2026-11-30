import type { RiskAnswer } from "./client";
import type { RiskFeatures } from "./features";

// [UBAHAN PRAKTIKUM] Praktikum: the rule engine `aturan()` of 02_experiment.py (pandas, applied to a whole test table, only a 0/1 flag). Changed here: ported to TypeScript
// for one payment, returns a RiskAnswer (score, reasons, "rules-fallback") and a hit is held as "review" instead of just being counted. The three rules are unchanged.
// The rule engine of the praktikum, used when the score service gives no answer (contract: "Bila layanan
// mati: web memakai rule engine praktikum -> minimal review bila rule kena"). A payment that hits a rule
// is held for review, never let through silently; one that hits none is allowed. The rules:
//   (amount_vs_avg > 5 and new_beneficiary) or txn_count_1h >= 4 or (failed_login_24h >= 3 and new_device)

export const rulesModelVersion = "rules-fallback";

// A hit is held at a fixed score above the review threshold; a miss is scored low. The expected loss
// is the amount times that score, the same way the score service prices a payment.
const hitScore = 0.6;
const missScore = 0.05;

export function ruleAnswer(f: RiskFeatures): RiskAnswer {
  const reasons: RiskAnswer["reasons"] = [];
  if (f.amount_vs_avg > 5 && f.new_beneficiary >= 1) {
    reasons.push({ feature: "amount_vs_avg", value: f.amount_vs_avg, impact: 0.3 }, { feature: "new_beneficiary", value: f.new_beneficiary, impact: 0.2 });
  }
  if (f.txn_count_1h >= 4) reasons.push({ feature: "txn_count_1h", value: f.txn_count_1h, impact: 0.3 });
  if (f.failed_login_24h >= 3 && f.new_device >= 1) {
    reasons.push({ feature: "failed_login_24h", value: f.failed_login_24h, impact: 0.3 }, { feature: "new_device", value: f.new_device, impact: 0.2 });
  }
  const hit = reasons.length > 0;
  const score = hit ? hitScore : missScore;
  return {
    score,
    decision: hit ? "review" : "allow",
    expected_loss_idr: Math.round(f.amount * score),
    reasons: reasons.slice(0, 4),
    model_version: rulesModelVersion,
    thresholds: { review: 0.5, block: 1 },
  };
}
