import { createHash, randomBytes } from "node:crypto";
import { cookies } from "next/headers";

// The browser the customer pays from, as the gate sees it: a random value in an httpOnly cookie that the
// server sets the first time, and only its SHA-256 hash is stored (payment_devices). A browser the
// customer has not paid from before is a "new device" feature. The cookie says nothing about the person.

const cookieName = "hk_device";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

/** The hash of this browser's device cookie, setting the cookie when there is none yet. */
export async function currentDeviceHash(): Promise<string> {
  const store = await cookies();
  const existing = store.get(cookieName)?.value;
  if (existing && /^[0-9a-f]{32,64}$/.test(existing)) return hash(existing);
  const value = randomBytes(24).toString("hex");
  try {
    store.set(cookieName, value, {
      httpOnly: true,
      sameSite: "lax",
      secure: (process.env.SITE_URL ?? "").startsWith("https://"),
      path: "/",
      maxAge: 60 * 60 * 24 * 400,
    });
  } catch {
    // A cookie that cannot be set (a read-only context) only makes this browser look new every time.
  }
  return hash(value);
}
