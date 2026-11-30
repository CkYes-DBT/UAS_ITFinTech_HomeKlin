"use server";

import { z } from "zod";
import { redirect } from "@/i18n/navigation";
import { routing } from "@/i18n/routing";
import { authorize } from "@/lib/auth/dal";
import { createSupabaseServerClient } from "@/lib/supabase/server";

// An analyst's decision on a payment the fraud gate held (/admin/risk). As with the other admin actions
// (src/lib/support/faq-actions.ts): the role is checked first and refused for anyone but an admin, the
// form is parsed with Zod, and the write goes through the signed-in admin's own client, so the database
// checks the role a second time (decide_payment_risk raises not_admin, supabase/migrations/
// 20261130100000_payment_risk.sql). Approving lets the customer pay (the approval covers the order's next
// attempts); rejecting cancels the order. Database messages never reach the browser.

/** Why a decision could not be saved, as a message key ("AdminRiskPage.errors.<key>"). */
export type RiskFailureKey = "forbidden" | "notFound" | "notPending" | "invalid" | "unavailable";

export type RiskFormState = { formError: RiskFailureKey } | null;

const schema = z.object({
  assessmentId: z.uuid(),
  decision: z.enum(["approve", "reject"]),
  note: z.string().trim().max(300).optional(),
  locale: z.enum(routing.locales).catch(routing.defaultLocale),
});

const field = (formData: FormData, name: string) => {
  const value = formData.get(name);
  return typeof value === "string" ? value : undefined;
};

export async function decideRisk(_previous: RiskFormState, formData: FormData): Promise<RiskFormState> {
  if (!(await authorize(["admin"]))) return { formError: "forbidden" };

  const parsed = schema.safeParse({
    assessmentId: field(formData, "assessmentId"),
    decision: field(formData, "decision"),
    note: field(formData, "note") || undefined,
    locale: field(formData, "locale"),
  });
  if (!parsed.success) return { formError: "invalid" };

  const supabase = await createSupabaseServerClient({ writeCookies: true });
  const { data, error } = await supabase.rpc("decide_payment_risk", {
    p_assessment: parsed.data.assessmentId,
    p_approve: parsed.data.decision === "approve",
    p_note: parsed.data.note ?? null,
  });
  if (error) {
    switch (error.message) {
      case "not_admin":
        return { formError: "forbidden" };
      case "assessment_not_found":
        return { formError: "notFound" };
      case "not_pending":
        return { formError: "notPending" };
      case "note_too_long":
        return { formError: "invalid" };
      default:
        return { formError: "unavailable" };
    }
  }

  const outcome = data === "approved" ? "approved" : "rejected";
  return redirect({ href: { pathname: "/admin/risk", query: { decided: outcome } }, locale: parsed.data.locale });
}
