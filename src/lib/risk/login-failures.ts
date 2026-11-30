import { createHash } from "node:crypto";
import { createSupabaseServiceClient } from "@/lib/supabase/service";

// A failed sign-in is counted for the fraud gate's "failed_login_24h". Only a SHA-256 hash of the
// lower-cased address is stored, never the address (record_login_failure, 20261130100000_payment_risk.sql).

export const emailHash = (email: string) => createHash("sha256").update(email.trim().toLowerCase()).digest("hex");

/** Best effort: a failure to count never changes what the visitor sees. */
export async function recordLoginFailure(email: string): Promise<void> {
  try {
    const { error } = await createSupabaseServiceClient().rpc("record_login_failure", { p_email_hash: emailHash(email) });
    if (error) console.warn("[risk] could not count a failed sign-in:", error.message);
  } catch {
    // Not configured (tests, a first run): nothing to count into.
  }
}
