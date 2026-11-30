import type { getTranslations } from "next-intl/server";
import type { Locale } from "next-intl";
import { formatRupiah } from "@/lib/format";
import { formatDecimal } from "@/lib/risk/format";
import type { RiskReason } from "@/lib/risk/admin";

export type RiskT = Awaited<ReturnType<typeof getTranslations<"AdminRiskPage">>>;

/**
 * A reason the score service gave, in plain words with its value ("Jumlahnya 9,2× rata-rata pesanan
 * pelanggan"). A feature this page does not know yet is still shown, by its name and value, so a new
 * model's reason is never hidden from the analyst.
 */
export function reasonText(t: RiskT, locale: Locale, { feature, value }: RiskReason): string {
  // A reason's value is a number, or text for a categorical feature such as the channel ("Transfer").
  if (typeof value === "string") return feature === "channel" ? t("reasons.channel", { value }) : t("reasons.other", { feature, value });
  const v = formatDecimal(value, locale);
  switch (feature) {
    case "amount_vs_avg":
      return t("reasons.amount_vs_avg", { value: v });
    case "new_beneficiary":
      return t("reasons.new_beneficiary");
    case "new_device":
      return t("reasons.new_device");
    case "txn_count_1h":
      return t("reasons.txn_count_1h", { value: v });
    case "txn_count_24h":
      return t("reasons.txn_count_24h", { value: v });
    case "failed_login_24h":
      return t("reasons.failed_login_24h", { value: v });
    case "geo_distance_km":
      return t("reasons.geo_distance_km", { value: v });
    case "acct_age_days":
      return t("reasons.acct_age_days", { value: v });
    case "hour":
      return t("reasons.hour", { value: v });
    case "amount":
      return t("reasons.amount", { value: formatRupiah(value, locale) });
    default:
      return t("reasons.other", { feature, value: v });
  }
}
