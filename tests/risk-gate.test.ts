import { describe, expect, it, vi } from "vitest";
import { RiskServiceError, answerSchema, scoreRisk, type RiskAnswer } from "@/lib/risk/client";
import { channelFor, parseFeatures, type RiskFeatures } from "@/lib/risk/features";
import { runGate } from "@/lib/risk/gate";
import { emailHash } from "@/lib/risk/login-failures";
import { ruleAnswer } from "@/lib/risk/rules";

// The payment fraud gate (src/lib/risk): the score service call (2 s, Zod-checked answer), the praktikum
// rules that take over when it fails, and the gate that records every decision before a charge.

const features: RiskFeatures = {
  channel: "QRIS", hour: 14, amount: 85000, acct_age_days: 40, new_device: 0, new_beneficiary: 0,
  txn_count_1h: 0, txn_count_24h: 1, failed_login_24h: 0, geo_distance_km: 0, amount_vs_avg: 1,
};
const answer: RiskAnswer = {
  score: 0.82, decision: "block", expected_loss_idr: 69700,
  reasons: [{ feature: "amount_vs_avg", value: 9, impact: 0.4 }], model_version: "gbm-2026-11", thresholds: { review: 0.3, block: 0.8 },
};
const json = (body: unknown, status = 200) =>
  (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

describe("channelFor", () => {
  it("maps the payment step's methods to the score service's channels", () => {
    expect(channelFor("qris")).toBe("QRIS");
    expect(channelFor("bank")).toBe("Transfer");
    expect(channelFor("card")).toBe("Kartu");
  });
});

describe("parseFeatures", () => {
  it("accepts what the database makes and refuses a shape that is wrong", () => {
    expect(parseFeatures(features)).toEqual(features);
    expect(parseFeatures({ ...features, channel: "Cash" })).toBeNull();
    expect(parseFeatures({ ...features, hour: 25 })).toBeNull();
    expect(parseFeatures({ ...features, amount: undefined })).toBeNull();
    expect(parseFeatures(null)).toBeNull();
  });
});

describe("scoreRisk", () => {
  it("posts the features and returns a valid answer", async () => {
    const fetchFn = vi.fn(json(answer));
    expect(await scoreRisk(features, { baseUrl: "http://127.0.0.1:54340/", fetchFn: fetchFn as unknown as typeof fetch })).toEqual(answer);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:54340/score");
    expect(JSON.parse(init.body as string)).toEqual(features);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("fails when the service is not configured, unreachable, refuses, or answers out of shape", async () => {
    const reason = async (options: Parameters<typeof scoreRisk>[1]) => {
      try {
        await scoreRisk(features, options);
      } catch (error) {
        return error instanceof RiskServiceError ? error.reason : "other";
      }
      return "no error";
    };
    const down = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(await reason({ baseUrl: undefined })).toBe("not_configured");
    expect(await reason({ baseUrl: "http://x", fetchFn: down })).toBe("unreachable");
    expect(await reason({ baseUrl: "http://x", fetchFn: json({ detail: "bad" }, 422) })).toBe("refused");
    expect(await reason({ baseUrl: "http://x", fetchFn: json({ ...answer, score: 1.5 }) })).toBe("invalid_answer");
    expect(await reason({ baseUrl: "http://x", fetchFn: json({ ...answer, decision: "maybe" }) })).toBe("invalid_answer");
    expect(await reason({ baseUrl: "http://x", fetchFn: json({ ...answer, reasons: Array(5).fill(answer.reasons[0]) }) })).toBe("invalid_answer");
  });

  it("gives up after the timeout", async () => {
    const slow = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;
    await expect(scoreRisk(features, { baseUrl: "http://x", fetchFn: slow, timeoutMs: 20 })).rejects.toMatchObject({ reason: "unreachable" });
  });

  it("checks the answer schema directly", () => {
    expect(answerSchema.safeParse(answer).success).toBe(true);
    expect(answerSchema.safeParse({ ...answer, thresholds: {} }).success).toBe(false);
  });

  it("accepts a reason whose value is text (the real service says {feature: \"channel\", value: \"Transfer\"})", () => {
    // Found by the persona test: with a number-only schema every Transfer or card answer was refused and
    // the gate fell back to the rules.
    const reasons = [{ feature: "channel", value: "Transfer", impact: 0.1 }, { feature: "txn_count_1h", value: 1, impact: 0.5 }];
    expect(answerSchema.safeParse({ ...answer, reasons }).success).toBe(true);
    expect(answerSchema.safeParse({ ...answer, reasons: [{ feature: "x", value: null, impact: 1 }] }).success).toBe(false);
  });
});

describe("ruleAnswer (the praktikum rules)", () => {
  it("allows a payment that hits no rule", () => {
    expect(ruleAnswer(features)).toMatchObject({ decision: "allow", model_version: "rules-fallback", reasons: [] });
  });

  it("holds a much bigger payment to a new beneficiary", () => {
    expect(ruleAnswer({ ...features, amount_vs_avg: 5.1, new_beneficiary: 1 }).decision).toBe("review");
    expect(ruleAnswer({ ...features, amount_vs_avg: 5, new_beneficiary: 1 }).decision).toBe("allow");
    expect(ruleAnswer({ ...features, amount_vs_avg: 9, new_beneficiary: 0 }).decision).toBe("allow");
  });

  it("holds four payments in an hour", () => {
    expect(ruleAnswer({ ...features, txn_count_1h: 4 }).decision).toBe("review");
    expect(ruleAnswer({ ...features, txn_count_1h: 3 }).decision).toBe("allow");
  });

  it("holds three failed sign-ins followed by a new device", () => {
    expect(ruleAnswer({ ...features, failed_login_24h: 3, new_device: 1 }).decision).toBe("review");
    expect(ruleAnswer({ ...features, failed_login_24h: 3, new_device: 0 }).decision).toBe("allow");
    expect(ruleAnswer({ ...features, failed_login_24h: 2, new_device: 1 }).decision).toBe("allow");
  });

  it("gives a held payment reasons, a score above the review threshold and an expected loss", () => {
    const held = ruleAnswer({ ...features, txn_count_1h: 5 });
    expect(held.reasons.map((r) => r.feature)).toEqual(["txn_count_1h"]);
    expect(held.score).toBeGreaterThan(held.thresholds.review);
    expect(held.expected_loss_idr).toBe(Math.round(85000 * held.score));
  });
});

describe("runGate", () => {
  const base = { orderId: "0b8f3c1e-1111-4222-8333-944455556666", channel: "QRIS" as const, deviceHash: "a".repeat(64) };
  type Replies = Record<string, { data?: unknown; error?: { message: string } | null }>;
  const allowing = { ...answer, decision: "allow", score: 0.05 };

  function setup(replies: Replies = {}, service: typeof fetch = json(allowing)) {
    const calls: [string, Record<string, unknown>][] = [];
    const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.push([name, args]);
      const fixed = replies[name];
      if (fixed) return { data: fixed.data ?? null, error: fixed.error ?? null };
      if (name === "payment_risk_features") return { data: features, error: null };
      return { data: null, error: null };
    });
    return { calls, deps: { supabase: { rpc } as never, fraudUrl: "http://x", fetchFn: service } };
  }
  const recorded = (calls: [string, Record<string, unknown>][]) => calls.find(([name]) => name === "record_payment_risk")?.[1];

  it("allows, and records the decision with its score, reasons, model and latency", async () => {
    const { calls, deps } = setup();
    let clock = 1000;
    expect(await runGate({ ...deps, now: () => (clock += 40) }, base)).toBe("allow");
    expect(recorded(calls)).toMatchObject({
      p_order: base.orderId, p_channel: "QRIS", p_device_hash: base.deviceHash, p_decision: "allow", p_score: 0.05,
      p_model_version: "gbm-2026-11", p_latency_ms: 40, p_features: features,
    });
  });

  it("returns review and block as the service decided", async () => {
    expect(await runGate(setup({}, json({ ...answer, decision: "review", score: 0.5 })).deps, base)).toBe("review");
    expect(await runGate(setup({}, json(answer)).deps, base)).toBe("block");
  });

  it("uses the praktikum rules when the service is down, and never lets a rule hit through", async () => {
    const down = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    const hit = setup({ payment_risk_features: { data: { ...features, txn_count_1h: 6 } } }, down);
    expect(await runGate(hit.deps, base)).toBe("review");
    expect(recorded(hit.calls)).toMatchObject({ p_model_version: "rules-fallback", p_decision: "review" });

    const quiet = setup({}, json({ nonsense: true }));
    expect(await runGate(quiet.deps, base)).toBe("allow");
    expect(recorded(quiet.calls)).toMatchObject({ p_model_version: "rules-fallback" });
  });

  it("covers the next attempts of an order an analyst approved, and refuses one they rejected", async () => {
    const approved = setup({ payment_risk_order_state: { data: "approved" } });
    expect(await runGate(approved.deps, base)).toBe("allow");
    expect(approved.calls.map(([n]) => n)).toEqual(["payment_risk_order_state"]);
    expect(await runGate(setup({ payment_risk_order_state: { data: "rejected" } }).deps, base)).toBe("block");
  });

  it("holds again, without a new review, while a review is waiting", async () => {
    const waiting = setup({ payment_risk_order_state: { data: "pending" } });
    expect(await runGate(waiting.deps, base)).toBe("review");
    expect(recorded(waiting.calls)).toBeUndefined();
  });

  it("throws, so nothing is charged, when it cannot read, compute or record", async () => {
    await expect(runGate(setup({ payment_risk_order_state: { error: { message: "x" } } }).deps, base)).rejects.toMatchObject({ step: "state" });
    await expect(runGate(setup({ payment_risk_features: { error: { message: "x" } } }).deps, base)).rejects.toMatchObject({ step: "features" });
    await expect(runGate(setup({ payment_risk_features: { data: { nope: 1 } } }).deps, base)).rejects.toMatchObject({ step: "features" });
    await expect(runGate(setup({ record_payment_risk: { error: { message: "x" } } }).deps, base)).rejects.toMatchObject({ step: "record" });
  });
});

describe("emailHash", () => {
  it("hashes the lower-cased address, so no address is kept", () => {
    expect(emailHash(" Nadia@Example.com ")).toBe(emailHash("nadia@example.com"));
    expect(emailHash("a@b.id")).toMatch(/^[0-9a-f]{64}$/);
    expect(emailHash("a@b.id")).not.toContain("a@b.id");
  });
});
