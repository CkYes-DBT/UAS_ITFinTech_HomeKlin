"use client";

import { CircleAlert, Check, LoaderCircle, X } from "lucide-react";
import { useActionState } from "react";
import { decideRisk, type RiskFormState } from "@/lib/risk/actions";

type RiskReviewFormProps = {
  assessmentId: string;
  locale: string;
  labels: {
    approve: string;
    reject: string;
    approveHelp: string;
    rejectHelp: string;
    note: string;
    notePlaceholder: string;
    pending: string;
    /** The message for each failure the action can answer. */
    errors: Record<"forbidden" | "notFound" | "notPending" | "invalid" | "unavailable", string>;
  };
};

const pill =
  "inline-flex min-h-touch items-center justify-center gap-2 rounded-full px-4 text-sm font-semibold transition-[background-color,transform] duration-150 ease-out-quart active:scale-[0.98] disabled:cursor-not-allowed";

// "Setujui" / "Tolak" on one held payment (/admin/risk). Both buttons send the same form, so it works
// without JavaScript; the server checks the admin role again and the database a third time. While a
// decision is saving both buttons are off, so it cannot be sent twice, and an answer that is not a
// success is read out in place. A success redirects to the page with a notice.
export function RiskReviewForm({ assessmentId, locale, labels }: RiskReviewFormProps) {
  const [state, formAction, pending] = useActionState<RiskFormState, FormData>(decideRisk, null);
  const inputId = `risk-note-${assessmentId}`;
  const helpId = `risk-help-${assessmentId}`;

  return (
    <form action={formAction} className="flex flex-col gap-3">
      <input type="hidden" name="assessmentId" value={assessmentId} />
      <input type="hidden" name="locale" value={locale} />
      <div className="flex flex-col gap-1">
        <label htmlFor={inputId} className="text-xs font-medium text-ink-muted">
          {labels.note}
        </label>
        <input
          id={inputId}
          name="note"
          type="text"
          maxLength={300}
          autoComplete="off"
          placeholder={labels.notePlaceholder}
          disabled={pending}
          className="min-h-touch w-full rounded-md bg-card px-3 text-sm text-ink inset-ring inset-ring-border-control placeholder:text-ink-faint"
        />
      </div>
      <p id={helpId} className="text-xs text-ink-muted">
        {labels.approveHelp} {labels.rejectHelp}
      </p>
      <div role="alert" aria-atomic="true">
        {state?.formError && !pending ? (
          <p className="flex items-start gap-1.5 text-sm font-medium text-danger">
            <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{labels.errors[state.formError]}</span>
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          name="decision"
          value="approve"
          disabled={pending}
          aria-describedby={helpId}
          className={`${pill} ${pending ? "cursor-progress bg-primary-container text-on-primary" : "bg-primary text-on-primary hover:bg-primary-container active:bg-band"}`}
        >
          {pending ? <LoaderCircle className="size-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Check className="size-4 shrink-0" aria-hidden="true" />}
          {pending ? labels.pending : labels.approve}
        </button>
        <button
          type="submit"
          name="decision"
          value="reject"
          disabled={pending}
          aria-describedby={helpId}
          className={`${pill} border-[1.5px] border-outline text-ink hover:bg-sunken active:bg-lime-wash disabled:border-border-control disabled:text-ink-muted`}
        >
          <X className="size-4 shrink-0" aria-hidden="true" />
          {labels.reject}
        </button>
      </div>
    </form>
  );
}
