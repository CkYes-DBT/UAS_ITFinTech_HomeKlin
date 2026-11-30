import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

// Any address inside a language that has no page (/agencies, /en/agencies) shows the localized 404
// page next to it (not-found.tsx), with a 404 status.
// Source: https://next-intl.dev/docs/environments/error-files
// The tab's title says so too (QA 2026-11-29, TAM_016).
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("NotFound");
  return { title: t("title") };
}

export default function UnknownPage() {
  notFound();
}
