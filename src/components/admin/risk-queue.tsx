import { ShieldCheck } from "lucide-react";
import type { Locale } from "next-intl";
import { EmptyState } from "@/components/ui/empty-state";
import { Link } from "@/i18n/navigation";
import { formatRupiah } from "@/lib/format";
import type { RiskContext, RiskQueueItem } from "@/lib/risk/admin";
import { formatAge, formatDecimal, scorePoints } from "@/lib/risk/format";
import { reasonText, type RiskT } from "./risk-reasons";
import { RiskReviewForm } from "./risk-review-form";

type RiskQueueProps = { items: readonly RiskQueueItem[]; t: RiskT; locale: Locale; now: Date };

/** The facts about the customer that were scored, as label and value pairs the analyst can read at a glance. */
function contextRows(c: RiskContext, t: RiskT, locale: Locale): { label: string; value: string }[] {
  const rows: { label: string; value: string | undefined }[] = [
    { label: t("context.age"), value: c.acctAgeDays === undefined ? undefined : t("context.ageValue", { value: formatDecimal(c.acctAgeDays, locale) }) },
    { label: t("context.device"), value: c.newDevice === undefined ? undefined : t(c.newDevice ? "context.deviceNew" : "context.deviceKnown") },
    { label: t("context.address"), value: c.newBeneficiary === undefined ? undefined : t(c.newBeneficiary ? "context.addressNew" : "context.addressKnown") },
    { label: t("context.vsAvg"), value: c.amountVsAvg === undefined ? undefined : t("context.vsAvgValue", { value: formatDecimal(c.amountVsAvg, locale) }) },
    { label: t("context.attempts1h"), value: c.txnCount1h === undefined ? undefined : String(c.txnCount1h) },
    { label: t("context.attempts24h"), value: c.txnCount24h === undefined ? undefined : String(c.txnCount24h) },
    { label: t("context.failedLogins"), value: c.failedLogin24h === undefined ? undefined : String(c.failedLogin24h) },
    { label: t("context.distance"), value: c.geoDistanceKm === undefined ? undefined : t("context.distanceValue", { value: formatDecimal(c.geoDistanceKm, locale) }) },
    { label: t("context.hour"), value: c.hour === undefined ? undefined : t("context.hourValue", { value: String(c.hour).padStart(2, "0") }) },
  ];
  return rows.flatMap((row) => (row.value === undefined ? [] : [{ label: row.label, value: row.value }]));
}

// The queue of payments the gate held, oldest first, each with everything an analyst needs to decide from
// this page alone: the amount, the score and the loss it stands for, the reasons in plain words, the
// customer's context, and Setujui / Tolak. The score is a number out of 100 with words, never colour
// alone. Cards stack on a phone and put the reasons beside the context from 1024 px.
export function RiskQueue({ items, t, locale, now }: RiskQueueProps) {
  if (items.length === 0) {
    return (
      <EmptyState tone="forest" icon={ShieldCheck} title={t("queue.emptyTitle")}>
        {t("queue.emptyBody")}
      </EmptyState>
    );
  }

  return (
    <ul aria-label={t("queue.regionLabel")} className="flex flex-col gap-4">
      {items.map((item) => {
        const headingId = `risk-${item.assessmentId}`;
        const points = scorePoints(item.score);
        const context = contextRows(item.context, t, locale);
        return (
          <li key={item.assessmentId}>
            <article aria-labelledby={headingId} data-risk-item={item.assessmentId} className="flex flex-col gap-4 rounded-lg bg-card p-4 md:p-5">
              <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
                <h3 id={headingId} className="font-display text-lg font-semibold text-ink">
                  {item.orderCode ? (
                    <Link href={`/admin/orders/${item.orderCode}`} className="underline decoration-1 underline-offset-4 hover:decoration-2" aria-label={t("queue.openOrder", { code: item.orderCode })}>
                      {item.orderCode}
                    </Link>
                  ) : (
                    t("queue.order")
                  )}{" "}
                  <span className="text-base font-medium text-ink-muted">· {item.channel}</span>
                </h3>
                <p className="text-sm text-ink-muted">{t("queue.waiting", { age: formatAge(item.createdAt, now, locale) })}</p>
              </header>

              <dl className="grid grid-cols-1 gap-3 min-[480px]:grid-cols-3">
                <div>
                  <dt className="text-xs font-medium text-ink-muted">{t("queue.amount")}</dt>
                  <dd className="font-display text-xl font-semibold text-ink tabular-nums">{formatRupiah(item.amountIdr, locale)}</dd>
                </div>
                <div>
                  <dt className="text-xs font-medium text-ink-muted">{t("queue.score")}</dt>
                  <dd className="font-display text-xl font-semibold text-ink tabular-nums">
                    {t("queue.scoreValue", { score: String(points) })}
                    <span aria-hidden="true" className="mt-1 block h-1.5 w-full max-w-40 overflow-hidden rounded-full bg-sunken">
                      <span className="block h-full rounded-full bg-warning" style={{ width: `${points}%` }} />
                    </span>
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-medium text-ink-muted">{t("queue.loss")}</dt>
                  <dd className="font-display text-xl font-semibold text-ink tabular-nums">{formatRupiah(item.expectedLossIdr, locale)}</dd>
                </div>
              </dl>

              <div className="grid gap-4 lg:grid-cols-2">
                <section aria-label={t("queue.reasonsTitle")}>
                  <h4 className="text-sm font-semibold text-ink">{t("queue.reasonsTitle")}</h4>
                  {item.reasons.length > 0 ? (
                    <ul className="mt-1.5 flex list-disc flex-col gap-1 pl-5 text-sm text-ink marker:text-warning">
                      {item.reasons.map((reason) => (
                        <li key={reason.feature}>{reasonText(t, locale, reason)}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-1.5 text-sm text-ink-muted">{t("queue.noReasons")}</p>
                  )}
                  <p className="mt-2 text-xs text-ink-muted">{t("queue.model", { model: item.modelVersion })}</p>
                </section>
                {context.length > 0 ? (
                  <section aria-label={t("queue.contextTitle")}>
                    <h4 className="text-sm font-semibold text-ink">{t("queue.contextTitle")}</h4>
                    <dl className="mt-1.5 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm">
                      {context.map((row) => (
                        <div key={row.label} className="col-span-2 grid grid-cols-subgrid border-b border-border py-0.5 last:border-0">
                          <dt className="text-ink-muted">{row.label}</dt>
                          <dd className="text-right font-medium text-ink tabular-nums">{row.value}</dd>
                        </div>
                      ))}
                    </dl>
                  </section>
                ) : null}
              </div>

              <RiskReviewForm
                assessmentId={item.assessmentId}
                locale={locale}
                labels={{
                  approve: t("queue.approve"),
                  reject: t("queue.reject"),
                  approveHelp: t("queue.approveHelp"),
                  rejectHelp: t("queue.rejectHelp"),
                  note: t("queue.noteLabel"),
                  notePlaceholder: t("queue.notePlaceholder"),
                  pending: t("queue.pending"),
                  errors: {
                    forbidden: t("errors.forbidden"),
                    notFound: t("errors.notFound"),
                    notPending: t("errors.notPending"),
                    invalid: t("errors.invalid"),
                    unavailable: t("errors.unavailable"),
                  },
                }}
              />
            </article>
          </li>
        );
      })}
    </ul>
  );
}
