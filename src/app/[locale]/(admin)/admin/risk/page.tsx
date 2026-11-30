import type { Metadata } from "next";
import { getLocale, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { useTranslations } from "next-intl";
import { Notice } from "@/components/admin/notice";
import { RiskKpiRow } from "@/components/admin/risk-kpis";
import { RiskQueue } from "@/components/admin/risk-queue";
import { RiskRecent } from "@/components/admin/risk-recent";
import { GateFallback } from "@/components/auth/gate-fallback";
import { RoleGate } from "@/components/auth/role-gate";
import { PageHeader } from "@/components/ui/page-header";
import { parseRecentFilter, readRiskKpis, readRiskQueue, readRiskRecent, RiskAdminError } from "@/lib/risk/admin";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("AdminRiskPage");
  return { title: t("title") };
}

type SearchParams = PageProps<"/[locale]/admin/risk">["searchParams"];

// Payment risk (the fraud gate's console), admins only. The numbers of the last 30 days, the queue of
// payments the gate held (oldest first, each with its reasons and the customer's context, decided with
// Setujui or Tolak), and the recent decisions with a filter. The title is prerendered; everything else
// renders inside the page's own role check and is read with the signed-in admin's own client, through
// functions that refuse anyone who is not an admin. ?decided= shows the notice after a decision.
export default function AdminRiskPage({ searchParams }: PageProps<"/[locale]/admin/risk">) {
  const t = useTranslations("AdminRiskPage");
  return (
    <>
      <PageHeader size="compact" title={t("title")} description={t("description")} />
      <Suspense fallback={<GateFallback />}>
        <RoleGate roles={["admin"]}>
          <RiskContent searchParams={searchParams} />
        </RoleGate>
      </Suspense>
    </>
  );
}

async function RiskContent({ searchParams }: { searchParams: SearchParams }) {
  const [t, locale, params] = await Promise.all([getTranslations("AdminRiskPage"), getLocale(), searchParams]);
  const filter = parseRecentFilter(params.filter);
  const decided = params.decided === "approved" || params.decided === "rejected" ? params.decided : null;

  const supabase = await createSupabaseServerClient({ writeCookies: false });
  let data;
  try {
    const [kpis, queue, recent] = await Promise.all([readRiskKpis(supabase), readRiskQueue(supabase), readRiskRecent(supabase, filter)]);
    data = { kpis, queue, recent };
  } catch (error) {
    // Only a failed read becomes a message; anything else (such as Next.js' own signals) goes on.
    if (!(error instanceof RiskAdminError)) throw error;
    console.error("[risk]", error);
    return (
      <Notice tone="danger" title={t("loadErrorTitle")}>
        {t("loadErrorBody")}
      </Notice>
    );
  }

  const now = new Date();
  return (
    <>
      {decided ? (
        <Notice key={decided} focus tone="success" title={t(`decided.${decided}`)}>
          {t(`decided.${decided}Body`)}
        </Notice>
      ) : null}
      <RiskKpiRow kpis={data.kpis} t={t} locale={locale as "id" | "en"} />
      <section aria-labelledby="risk-queue-title" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h2 id="risk-queue-title" className="font-display text-lg font-semibold text-ink">
            {t("queue.title")}
          </h2>
          <p className="text-sm font-medium text-ink-muted" data-testid="risk-queue-count">
            {t("queue.count", { count: data.queue.length })}
          </p>
        </div>
        <RiskQueue items={data.queue} t={t} locale={locale as "id" | "en"} now={now} />
      </section>
      <section aria-labelledby="risk-recent-title" className="flex flex-col gap-3">
        <h2 id="risk-recent-title" className="font-display text-lg font-semibold text-ink">
          {t("recent.title")}
        </h2>
        <RiskRecent rows={data.recent} filter={filter} t={t} locale={locale as "id" | "en"} />
      </section>
    </>
  );
}
