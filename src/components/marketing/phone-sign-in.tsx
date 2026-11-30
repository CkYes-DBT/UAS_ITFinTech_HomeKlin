import { getTranslations } from "next-intl/server";
import { Link } from "@/i18n/navigation";
import { getCurrentUser } from "@/lib/auth/dal";

// Under the hero's buttons on phones, where the header's one row has no room for "Masuk"
// (QA 2026-11-29, TAM_023): a full line that asks and leads to the sign-in page. Nothing for a signed-in
// user. It reads the session, so it always sits inside <Suspense>.
export async function PhoneSignIn() {
  const [user, t, tHero] = await Promise.all([getCurrentUser(), getTranslations("AccountChip"), getTranslations("Hero")]);
  if (user) return null;
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 text-sm text-ink-muted">
      <span>{tHero("haveAccount")}</span>
      <Link
        href="/login"
        className="inline-flex min-h-touch min-w-touch items-center font-semibold text-ink underline decoration-1 underline-offset-4 hover:decoration-2"
      >
        {t("signIn")}
      </Link>
    </p>
  );
}
