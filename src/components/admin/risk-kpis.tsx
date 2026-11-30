import { Clock, Gauge, HandCoins, ScanSearch, ShieldAlert, ShieldOff, type LucideIcon } from "lucide-react";
import type { Locale } from "next-intl";
import { formatRupiah } from "@/lib/format";
import type { RiskKpis } from "@/lib/risk/admin";
import { formatPercent, splitDuration } from "@/lib/risk/format";
import type { RiskT } from "./risk-reasons";

type Tile = { id: string; label: string; hint: string; value: string | null; icon: LucideIcon; attention?: boolean };

// The risk numbers of the last 30 days, one tile each (admin's summary tiles look: label, number, what it
// means). A number that cannot be known yet (no review has happened) says so in words instead of "0".
export function RiskKpiRow({ kpis, t, locale }: { kpis: RiskKpis; t: RiskT; locale: Locale }) {
  const duration = (seconds: number) => {
    const d = splitDuration(seconds);
    if (d.unit === "hours") return t("duration.hours", { hours: String(d.hours), minutes: String(d.minutes) });
    return t(d.unit === "seconds" ? "duration.seconds" : "duration.minutes", { value: String(d.value) });
  };

  const tiles: Tile[] = [
    { id: "assessed", label: t("kpi.assessed"), hint: t("kpi.assessedHint"), value: String(kpis.assessed), icon: ScanSearch },
    { id: "held", label: t("kpi.held"), hint: t("kpi.heldHint"), value: String(kpis.held), icon: ShieldAlert, attention: kpis.held > 0 },
    { id: "blocked", label: t("kpi.blocked"), hint: t("kpi.blockedHint"), value: String(kpis.blocked), icon: ShieldOff },
    { id: "loss", label: t("kpi.loss"), hint: t("kpi.lossHint"), value: formatRupiah(kpis.lossPreventedIdr, locale), icon: HandCoins },
    {
      id: "precision",
      label: t("kpi.precision"),
      hint: t("kpi.precisionHint"),
      value: kpis.reviewPrecision === null ? null : formatPercent(kpis.reviewPrecision, locale),
      icon: Gauge,
    },
    {
      id: "median",
      label: t("kpi.median"),
      hint: t("kpi.medianHint"),
      value: kpis.medianDecisionSeconds === null ? null : duration(kpis.medianDecisionSeconds),
      icon: Clock,
    },
    {
      id: "latency",
      label: t("kpi.latency"),
      hint: t("kpi.latencyHint"),
      value: kpis.latencyP95Ms === null ? null : t("duration.ms", { value: String(Math.round(kpis.latencyP95Ms)) }),
      icon: Clock,
    },
  ];

  return (
    <section aria-label={t("kpi.label")}>
      <ul className="grid grid-cols-1 gap-3 min-[480px]:grid-cols-2 lg:grid-cols-4">
        {tiles.map(({ id, label, hint, value, icon: Icon, attention }) => (
          <li key={id} data-tile={id} className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-surface p-4 shadow-card">
            <span className="flex items-start justify-between gap-3">
              <span className="text-sm font-semibold text-ink-muted">{label}</span>
              <span className={`flex size-8 shrink-0 items-center justify-center rounded-full ${attention ? "bg-warning-surface text-warning" : "bg-brand-50 text-brand-700"}`}>
                <Icon className="size-4" aria-hidden="true" />
              </span>
            </span>
            <span data-value className="font-display text-2xl font-semibold text-ink tabular-nums">
              {value ?? <span className="text-base font-medium text-ink-muted">{t("kpi.none")}</span>}
            </span>
            <span className="text-xs text-ink-muted">{hint}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
