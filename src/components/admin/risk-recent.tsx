import { CircleCheck, Clock, ShieldOff, ShieldAlert, X, type LucideIcon } from "lucide-react";
import type { Locale } from "next-intl";
import { getPathname } from "@/i18n/navigation";
import { formatRupiah } from "@/lib/format";
import { recentFilters, type RecentFilter, type RiskRecentRow } from "@/lib/risk/admin";
import { formatWhen, scorePoints } from "@/lib/risk/format";
import { reasonText, type RiskT } from "./risk-reasons";

type RiskRecentProps = { rows: readonly RiskRecentRow[]; filter: RecentFilter; t: RiskT; locale: Locale };

const cell = "px-4 py-3 align-top";
const headCell = "px-4 py-3 text-left text-xs font-semibold text-ink";

const decisionLook: Record<RiskRecentRow["decision"], { Icon: LucideIcon; tone: string }> = {
  allow: { Icon: CircleCheck, tone: "text-ink" },
  review: { Icon: ShieldAlert, tone: "text-warning" },
  block: { Icon: ShieldOff, tone: "text-danger" },
};
const outcomeLook = {
  pending: { Icon: Clock, tone: "text-warning" },
  approved: { Icon: CircleCheck, tone: "text-ink" },
  rejected: { Icon: X, tone: "text-danger" },
} as const;

// The latest decisions of the gate, with a filter (a plain GET form, ?filter=, so it works without
// JavaScript and the choice survives a reload). A real table from 768 px; below that each decision is one
// cell, so nothing scrolls sideways. Every status has an icon and words, never colour alone.
export function RiskRecent({ rows, filter, t, locale }: RiskRecentProps) {
  const action = getPathname({ href: "/admin/risk", locale });

  const decision = (row: RiskRecentRow) => {
    const { Icon, tone } = decisionLook[row.decision];
    return (
      <span className={`inline-flex items-center gap-1.5 font-medium ${tone}`}>
        <Icon className="size-4 shrink-0" aria-hidden="true" />
        {t(`recent.decision.${row.decision}`)}
      </span>
    );
  };
  const outcome = (row: RiskRecentRow) => {
    if (!row.reviewStatus) return <span className="text-ink-muted">{t("recent.outcome.none")}</span>;
    const { Icon, tone } = outcomeLook[row.reviewStatus];
    return (
      <span className="flex flex-col gap-0.5">
        <span className={`inline-flex items-center gap-1.5 font-medium ${tone}`}>
          <Icon className="size-4 shrink-0" aria-hidden="true" />
          {t(`recent.outcome.${row.reviewStatus}`)}
        </span>
        {row.note ? <span className="text-xs text-ink-muted">{t("recent.noteLabel", { note: row.note })}</span> : null}
      </span>
    );
  };
  const reasons = (row: RiskRecentRow) =>
    row.reasons.length > 0 ? (
      <ul className="flex flex-col gap-0.5 text-sm text-ink">
        {row.reasons.slice(0, 2).map((reason) => (
          <li key={reason.feature}>{reasonText(t, locale, reason)}</li>
        ))}
      </ul>
    ) : (
      <span className="text-ink-muted">-</span>
    );

  return (
    <div className="flex flex-col gap-3">
      <form method="get" action={action} className="flex flex-wrap items-end gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor="risk-filter" className="text-xs font-medium text-ink-muted">
            {t("recent.filterLabel")}
          </label>
          <select
            id="risk-filter"
            name="filter"
            defaultValue={filter}
            className="min-h-touch rounded-md bg-card px-3 text-sm text-ink inset-ring inset-ring-border-control"
          >
            {recentFilters.map((value) => (
              <option key={value} value={value}>
                {t(`recent.filters.${value}`)}
              </option>
            ))}
          </select>
        </div>
        <button
          type="submit"
          className="inline-flex min-h-touch items-center justify-center rounded-full border-[1.5px] border-outline px-4 text-sm font-semibold text-ink transition-[background-color,transform] duration-150 ease-out-quart hover:bg-sunken active:scale-[0.98] active:bg-lime-wash"
        >
          {t("recent.apply")}
        </button>
      </form>

      {rows.length === 0 ? (
        <p role="status" className="rounded-lg border border-dashed border-border bg-card px-4 py-8 text-center text-sm text-ink-muted">
          {t("recent.empty")}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-lg bg-card">
          <table className="w-full border-collapse text-sm">
            <caption className="sr-only">{t("recent.caption")}</caption>
            <thead className="bg-sunken">
              <tr>
                <th scope="col" className={headCell}>
                  {t("recent.table.time")}
                </th>
                <th scope="col" className={`${headCell} hidden md:table-cell`}>
                  {t("recent.table.order")}
                </th>
                <th scope="col" className={`${headCell} hidden md:table-cell`}>
                  {t("recent.table.score")}
                </th>
                <th scope="col" className={`${headCell} hidden md:table-cell`}>
                  {t("recent.table.decision")}
                </th>
                <th scope="col" className={`${headCell} hidden md:table-cell`}>
                  {t("recent.table.outcome")}
                </th>
                <th scope="col" className={`${headCell} hidden lg:table-cell`}>
                  {t("recent.table.reasons")}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((row) => {
                const order = (
                  <>
                    <span className="block font-semibold text-ink">{row.orderCode ?? "-"}</span>
                    <span className="block text-ink-muted">
                      {row.channel} · {formatRupiah(row.amountIdr, locale)}
                    </span>
                  </>
                );
                return (
                  <tr key={row.assessmentId} data-assessment={row.assessmentId} className="transition-colors duration-150 ease-out-quart hover:bg-field">
                    <td className={`${cell} text-ink tabular-nums`}>
                      <span className="block font-semibold whitespace-nowrap">{formatWhen(row.createdAt, locale)}</span>
                      {/* Phones: the whole decision in this one cell. */}
                      <span className="mt-3 flex flex-col gap-2 md:hidden">
                        <span>{order}</span>
                        <span className="text-ink-muted">
                          {t("queue.scoreValue", { score: String(scorePoints(row.score)) })}
                        </span>
                        {decision(row)}
                        {outcome(row)}
                        {reasons(row)}
                      </span>
                    </td>
                    <td className={`${cell} hidden md:table-cell`}>{order}</td>
                    <td className={`${cell} hidden whitespace-nowrap text-ink tabular-nums md:table-cell`}>{scorePoints(row.score)}/100</td>
                    <td className={`${cell} hidden md:table-cell`}>{decision(row)}</td>
                    <td className={`${cell} hidden md:table-cell`}>{outcome(row)}</td>
                    <td className={`${cell} hidden lg:table-cell`}>{reasons(row)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
