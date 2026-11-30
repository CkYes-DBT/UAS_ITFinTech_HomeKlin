import type { Locale } from "next-intl";

// How /admin/risk writes its numbers and times: plain functions, no messages in here (the words come from
// the AdminRiskPage messages). Times are in Jakarta time (WIB), as the rest of the admin console.

const numberLocales: Record<Locale, string> = { id: "id-ID", en: "en-ID" };

/** A score 0..1 as a whole number out of 100. */
export const scorePoints = (score: number) => Math.round(Math.min(Math.max(score, 0), 1) * 100);

/** One decimal at most, in Indonesian number style ("5,2"), in both languages. */
export const formatDecimal = (value: number, locale: Locale) =>
  new Intl.NumberFormat(numberLocales[locale], { maximumFractionDigits: 1 }).format(value);

/** "73%" for a share 0..1. */
export const formatPercent = (share: number, locale: Locale) =>
  new Intl.NumberFormat(numberLocales[locale], { style: "percent", maximumFractionDigits: 0 }).format(share);

export type Duration = { unit: "seconds"; value: number } | { unit: "minutes"; value: number } | { unit: "hours"; hours: number; minutes: number };

/** A span of seconds as the largest sensible unit: 42 s, 5 min, 2 h 10 min. */
export function splitDuration(seconds: number): Duration {
  const whole = Math.max(0, Math.round(seconds));
  if (whole < 60) return { unit: "seconds", value: whole };
  const minutes = Math.round(whole / 60);
  if (minutes < 60) return { unit: "minutes", value: minutes };
  return { unit: "hours", hours: Math.floor(minutes / 60), minutes: minutes % 60 };
}

/** "5 menit yang lalu" / "5 minutes ago" for how long ago something happened. */
export function formatAge(iso: string, now: Date, locale: Locale): string {
  const seconds = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 1000));
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: "always", style: "long" });
  if (seconds < 60) return relative.format(-seconds, "second");
  if (seconds < 3600) return relative.format(-Math.round(seconds / 60), "minute");
  if (seconds < 86_400) return relative.format(-Math.round(seconds / 3600), "hour");
  return relative.format(-Math.round(seconds / 86_400), "day");
}

/** "30 Nov, 09.41" in Jakarta time. */
export function formatWhen(iso: string, locale: Locale): string {
  return new Intl.DateTimeFormat(numberLocales[locale], {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Jakarta",
  }).format(new Date(iso));
}
