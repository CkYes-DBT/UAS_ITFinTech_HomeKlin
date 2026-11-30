"use client"; // Error boundaries must be Client Components.

import { useTranslations } from "next-intl";
import { useEffect } from "react";
import { Wordmark } from "@/components/brand/wordmark";
import { Link } from "@/i18n/navigation";

// What a visitor sees when a page or an action fails unexpectedly, for example when the connection drops
// while something is sent (QA 2026-11-29, LNJ_070): the site's own page, in their language, instead of
// the browser's or the framework's English one. "Coba lagi" reads the page again.
// Source: node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/error.md
export default function ErrorPage({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  const t = useTranslations("ErrorPage");
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <main id="konten" tabIndex={-1} className="flex flex-1 flex-col outline-none">
      <div className="mx-auto flex w-full max-w-content flex-col items-start gap-4 px-safe py-16 md:px-gutter-wide md:py-24">
        <Link href="/" className="inline-flex min-h-touch items-center rounded-full">
          <Wordmark />
        </Link>
        <h1 className="font-display text-2xl font-semibold text-ink md:text-3xl md:tracking-display">{t("title")}</h1>
        <p role="alert" className="max-w-prose text-base text-ink-muted">
          {t("body")}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-4">
          <button
            type="button"
            onClick={() => retry()}
            className="inline-flex min-h-touch items-center rounded-full bg-primary px-6 text-base font-semibold text-on-primary transition-colors duration-150 ease-out-quart hover:bg-primary-container active:bg-band"
          >
            {t("retry")}
          </button>
          <Link href="/" className="inline-flex min-h-touch items-center rounded-full px-2 text-sm font-semibold text-ink underline underline-offset-4">
            {t("home")}
          </Link>
        </div>
      </div>
    </main>
  );
}
