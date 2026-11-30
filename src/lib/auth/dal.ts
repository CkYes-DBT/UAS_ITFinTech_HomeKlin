import { getLocale } from "next-intl/server";
import { connection } from "next/server";
import { cache } from "react";
import { redirect } from "@/i18n/navigation";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { isAppRole, roleHome, type AppRole } from "./roles";

// The data access layer for "who is signed in" (T5). Every role check on the server goes through here,
// close to the data, as Next.js recommends; the proxy's check is only a quick pre-filter.
// Reading the session reads cookies, so with Cache Components every caller sits behind <Suspense>.
// Sources: node_modules/next/dist/docs/01-app/02-guides/authentication.md ("Creating a Data Access
// Layer") and node_modules/next/dist/docs/01-app/02-guides/authentication-with-cache-components.md

export type CurrentUser = {
  id: string;
  role: AppRole;
  fullName: string;
};

/**
 * The signed-in user, read once per request: the verified token (getClaims checks its signature and
 * expiry), then their own profile row, which row-level security lets each user read and nobody else.
 * Null for a visitor who is not signed in, and for a user without a valid profile.
 * connection() first: Supabase checks the token's expiry against the clock, which Next.js allows only at
 * request time (not in a prerender or a prefetched shell), and an auth check must always wait for the
 * real request anyway (node_modules/next/dist/docs/01-app/03-api-reference/04-functions/connection.md).
 */
export const getCurrentUser = cache(async (): Promise<CurrentUser | null> => {
  await connection();
  const supabase = await createSupabaseServerClient({ writeCookies: false });
  const { data, error } = await supabase.auth.getClaims();
  const userId = data?.claims.sub;
  if (error || typeof userId !== "string") return null;

  const { data: profile } = await supabase
    .from("profiles")
    .select("role, full_name")
    .eq("id", userId)
    .maybeSingle();
  if (!profile || !isAppRole(profile.role)) return null;

  return { id: userId, role: profile.role, fullName: String(profile.full_name ?? "") };
});

/**
 * For Server Actions and route handlers: the signed-in user if their role is one of `roles`, else null.
 * It never redirects and never reads the language (root params do not reach Server Actions, so
 * requireRole would throw there); the caller answers a null with its own refusal. Row-level security
 * still checks every read and write in the database as well.
 */
export async function authorize(roles: readonly AppRole[]): Promise<CurrentUser | null> {
  const user = await getCurrentUser();
  return user && roles.includes(user.role) ? user : null;
}

/**
 * The signed-in user if their role is one of `roles`. A visitor who is not signed in goes to the sign-in
 * page; a signed-in user with another role goes to their own home (a customer opening /admin lands on
 * /home). Both redirects keep the current language.
 */
export async function requireRole(roles: readonly AppRole[]): Promise<CurrentUser> {
  const [user, locale] = await Promise.all([getCurrentUser(), getLocale()]);
  // `return` lets TypeScript see that redirect() ends the function (it throws).
  if (!user) return redirect({ href: "/login", locale });
  if (!roles.includes(user.role)) return redirect({ href: roleHome[user.role], locale });
  return user;
}
