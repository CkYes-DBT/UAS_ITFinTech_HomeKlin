import { z } from "zod";
import type { RiskFeatures } from "./features";

// The call to the fraud score service (POST <FRAUD_URL>/score, fraud/ in the offline contract). It waits
// at most 2 seconds and checks the answer's shape with Zod; anything else (down, slow, a 422, an answer
// out of shape) is a RiskServiceError, and the gate then uses the praktikum rules instead (./rules.ts).

export const scoreTimeoutMs = 2000;

export const answerSchema = z.object({
  score: z.number().min(0).max(1),
  decision: z.enum(["allow", "review", "block"]),
  expected_loss_idr: z.number().min(0),
  reasons: z
    .array(z.object({ feature: z.string().min(1).max(60), value: z.union([z.number(), z.string().max(60)]), impact: z.number() }))
    .max(4),
  model_version: z.string().min(1).max(60),
  thresholds: z.object({ review: z.number(), block: z.number() }),
});

export type RiskAnswer = z.infer<typeof answerSchema>;

export class RiskServiceError extends Error {
  constructor(readonly reason: "not_configured" | "unreachable" | "refused" | "invalid_answer") {
    super(`The fraud score service gave no usable answer (${reason}).`);
    this.name = "RiskServiceError";
  }
}

type Options = { baseUrl: string | undefined; fetchFn?: typeof fetch; timeoutMs?: number };

/** Asks the score service about a payment. Throws RiskServiceError when there is no usable answer. */
export async function scoreRisk(features: RiskFeatures, { baseUrl, fetchFn = fetch, timeoutMs = scoreTimeoutMs }: Options): Promise<RiskAnswer> {
  if (!baseUrl) throw new RiskServiceError("not_configured");
  let response: Response;
  try {
    response = await fetchFn(`${baseUrl.replace(/\/+$/, "")}/score`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(features),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
  } catch {
    throw new RiskServiceError("unreachable");
  }
  if (!response.ok) throw new RiskServiceError("refused");
  const body: unknown = await response.json().catch(() => null);
  const parsed = answerSchema.safeParse(body);
  if (!parsed.success) throw new RiskServiceError("invalid_answer");
  return parsed.data;
}
