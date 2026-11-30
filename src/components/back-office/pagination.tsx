import { ChevronLeft, ChevronRight } from "lucide-react";
import { getTranslations } from "next-intl/server";
import { Link } from "@/i18n/navigation";
import { pageQuery } from "@/lib/paging";

type PaginationProps = {
  /** The list's address, such as /admin/recordings. */
  pathname: string;
  page: number;
  pages: number;
};

const step =
  "inline-flex min-h-touch items-center gap-1.5 rounded-full px-4 text-sm font-semibold transition-[background-color,color,transform] duration-150 ease-out-quart";
const stepLink = `${step} text-ink hover:bg-sunken active:scale-[0.98] active:bg-lime-wash`;
const stepOff = `${step} cursor-not-allowed text-ink-muted`;

// Below a long back-office list: the page before, which page this is, and the page after. Nothing for a
// list that fits one page.
export async function Pagination({ pathname, page, pages }: PaginationProps) {
  if (pages <= 1) return null;
  const t = await getTranslations("Pagination");
  const previous = (
    <>
      <ChevronLeft className="size-4 shrink-0" aria-hidden="true" />
      {t("previous")}
    </>
  );
  const next = (
    <>
      {t("next")}
      <ChevronRight className="size-4 shrink-0" aria-hidden="true" />
    </>
  );
  return (
    <nav aria-label={t("label")} className="flex flex-wrap items-center justify-between gap-2">
      {page > 1 ? (
        <Link href={{ pathname, query: pageQuery(page - 1) }} className={stepLink}>
          {previous}
        </Link>
      ) : (
        <span aria-disabled="true" className={stepOff}>
          {previous}
        </span>
      )}
      <p className="text-sm text-ink-muted tabular-nums">{t("page", { page, pages })}</p>
      {page < pages ? (
        <Link href={{ pathname, query: pageQuery(page + 1) }} className={stepLink}>
          {next}
        </Link>
      ) : (
        <span aria-disabled="true" className={stepOff}>
          {next}
        </span>
      )}
    </nav>
  );
}
