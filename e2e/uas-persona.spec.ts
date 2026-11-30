import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import { expect, test, type Page } from "@playwright/test";

// The UAS persona scenario, in a real browser against the running offline stack (python run.py):
// the established customer (Nadia) books and pays with QRIS, a virtual account and a 3-D Secure card
// through the payment simulator; the new account (Dimas) is held by the fraud gate, an admin approves it
// at /admin/risk, and his next payment is blocked; a forged webhook gets 403; the order confirmation is
// in the local inbox; a new customer signs up with the code from the inbox. The browser may talk to
// localhost and 127.0.0.1 only. Screenshots go to docs/screenshots/uas/.
//
//   python run.py --no-browser
//   npx playwright test --config playwright.uas.config.ts
//
// Everything it needs comes from .local/secrets.json (written by run.py); .env is never read.

const root = process.cwd();
const secrets = JSON.parse(readFileSync(path.join(root, ".local", "secrets.json"), "utf8")) as Record<string, string>;
const password = process.env.SEED_DEMO_PASSWORD ?? "HomeklinDemo2026";
const GATEWAY = "http://127.0.0.1:54321";
const shots = path.join(root, "docs", "screenshots", "uas");
mkdirSync(shots, { recursive: true });

const NADIA = "pelanggan@example.com";
const DIMAS = "dimas.baru@example.com";
const ADMIN = "admin@example.com";
const area = "jakarta-selatan";
const service = "regular";
const knownAddress = "Jl. Melati Contoh No. 12, Jakarta";
const paymentWait = 30_000;

const db = createClient(GATEWAY, secrets.SUPABASE_SECRET_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

// Every host the browsers contact, for the offline check at the end.
const hosts = new Set<string>();
const leaks: string[] = [];

test.beforeAll(async () => {
  // The demo fixtures start from the same state every run: Nadia and Dimas without earlier payments in
  // the fraud counters, Dimas with his three failed sign-ins and three recent attempts.
  execFileSync(process.execPath, ["scripts/seed.mjs", "local"], {
    cwd: root,
    stdio: "pipe",
    env: { ...process.env, ...localEnvironment() },
  });
  await releaseUnpaid(NADIA);
});

/** Gives up a customer's unpaid orders and the places they hold (the 2-hour release does the same, later). */
async function releaseUnpaid(email: string) {
  const { data: users } = await db.auth.admin.listUsers({ page: 1, perPage: 1000 });
  const id = users?.users.find((entry) => entry.email === email)?.id;
  if (!id) return;
  const { data: unpaid } = await db.from("orders").select("id, slot_id").eq("customer_id", id).eq("status", "pending_payment");
  for (const order of unpaid ?? []) {
    await db.from("orders").update({ status: "cancelled", payment_result_at: new Date().toISOString() }).eq("id", order.id);
    const { data: slot } = await db.from("availability_slots").select("booked").eq("id", order.slot_id).single();
    if (slot && slot.booked > 0) await db.from("availability_slots").update({ booked: slot.booked - 1 }).eq("id", order.slot_id);
  }
}

test.afterAll(async () => {
  for (const email of [NADIA, DIMAS]) await releaseUnpaid(email);
});

function localEnvironment(): Record<string, string> {
  return {
    NEXT_PUBLIC_SUPABASE_URL: GATEWAY,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_local",
    SUPABASE_SECRET_KEY: secrets.SUPABASE_SECRET_KEY,
    SEED_DEMO_PASSWORD: password,
    FRAUD_URL: "http://127.0.0.1:54340",
  };
}

test.beforeEach(({ context }) => {
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (["data:", "blob:", "about:"].includes(url.protocol)) return;
    hosts.add(url.hostname);
    if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") leaks.push(request.url());
  });
});

async function shot(page: Page, name: string) {
  await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: false });
}

async function signIn(page: Page, email: string) {
  await page.goto("/login?cara=sandi");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Kata sandi", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Masuk", exact: true }).click();
  await page.waitForURL((url) => !url.pathname.endsWith("/login"), { timeout: 20_000 });
}

/** Free windows of the area, the last ones first (the seed's earliest windows stay for other specs). */
async function freeWindowsFromTheEnd(): Promise<string[]> {
  const now = Date.now();
  const { data, error } = await db.rpc("free_slots", { p_area: area, p_from: new Date(now).toISOString(), p_to: new Date(now + 13 * 86_400_000).toISOString() });
  if (error) throw new Error(`free_slots: ${error.message}`);
  return (data as { starts_at: string }[]).map((row) => new Date(row.starts_at).toISOString()).sort().reverse();
}

let windowIndex = 0;
async function nextWindow(): Promise<string> {
  const windows = await freeWindowsFromTheEnd();
  const chosen = windows[windowIndex % windows.length];
  windowIndex += 1;
  return chosen;
}

/** Books a window as the signed-in customer on the order form and returns the order id. */
async function book(page: Page, address: string): Promise<string> {
  const startsAt = await nextWindow();
  await page.goto(`/pesan?${new URLSearchParams({ layanan: service, area, starts: startsAt })}`);
  await page.getByLabel("Alamat lengkap").fill(address);
  await page.getByLabel("Nomor HP").fill("0812 3456 7890");
  await page.getByRole("switch", { name: /Saya setuju/ }).check();
  await page.getByRole("form", { name: "Pesan layanan" }).getByRole("button", { name: "Lanjut ke pembayaran" }).click();
  await expect(page).toHaveURL(/\/orders\/pay\?order=[0-9a-f-]{36}$/, { timeout: 20_000 });
  return new URL(page.url()).searchParams.get("order") ?? "";
}

const payButton = (page: Page) => page.getByRole("button", { name: "Bayar sekarang" }).first();

async function hydrated(page: Page) {
  await page.getByRole("radio", { name: /QRIS/ }).evaluate(
    (input) =>
      new Promise<void>((resolve) => {
        const ready = () => (Object.keys(input).some((key) => key.startsWith("__reactFiber")) ? resolve() : requestAnimationFrame(ready));
        ready();
      }),
  );
}

async function orderState(orderId: string) {
  const { data } = await db.from("orders").select("status, code, payment_attempt, payment_details").eq("id", orderId).single();
  return data as { status: string; code: string; payment_attempt: number; payment_details: Record<string, string> | null };
}

/** Opens the simulator's page for the current charge (the link on the payment step) and presses Bayar. */
async function payAtSimulator(page: Page, kind: "qris" | "va", name?: string) {
  const link = page.getByRole("link", { name: "Buka simulator Midtrans" });
  await expect(link).toBeVisible({ timeout: paymentWait });
  const href = (await link.getAttribute("href")) ?? "";
  expect(new URL(href).hostname, "the simulator link must stay on this machine").toBe("127.0.0.1");
  const simulator = await page.context().newPage();
  await simulator.goto(href);
  if (name) await shot(simulator, name);
  await simulator.getByRole("button", { name: "Bayar", exact: true }).click();
  await expect(simulator.getByRole("heading", { name: "Pembayaran berhasil" })).toBeVisible();
  await simulator.close();
  expect(kind).toBeTruthy();
}

/** Nothing the server sends to the customer's browser may carry a score, a reason or the model. */
function watchForLeaks(page: Page): string[] {
  const found: string[] = [];
  page.on("response", async (response) => {
    const url = new URL(response.url());
    if (url.hostname !== "localhost" || response.status() >= 400) return;
    const type = response.headers()["content-type"] ?? "";
    if (!/text|json|x-component/.test(type)) return;
    const body = await response.text().catch(() => "");
    const hit = /"score"|expected_loss|hk-fraud|model_version|txn_count_|failed_login_24h|new_beneficiary|acct_age_days/.exec(body);
    if (hit) found.push(`${url.pathname}: ${hit[0]}`);
  });
  return found;
}

test.describe.configure({ mode: "serial" });

test("a visitor signs up as a new customer with the code from the local inbox and is logged in", async ({ page, request }) => {
  const email = `baru.${randomBytes(3).toString("hex")}@example.com`;
  await page.goto("/signup");
  await page.getByLabel("Nama lengkap").fill("Pelanggan Baru Uji");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Kata sandi", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Buat akun" }).click();
  await expect(page.getByRole("heading", { name: "Masukkan kode dari email" })).toBeVisible({ timeout: 20_000 });

  let code = "";
  await expect
    .poll(
      async () => {
        const mail = (await (await request.get(`${GATEWAY}/inbox.json?to=${encodeURIComponent(email)}`)).json()) as { code?: string }[];
        code = mail.find((message) => message.code)?.code ?? "";
        return code;
      },
      { timeout: 20_000 },
    )
    .toMatch(/^\d{6}$/);
  await page.getByLabel("Kode 6 angka").fill(code);
  await page.getByRole("button", { name: "Aktifkan akun" }).click();
  await expect(page).toHaveURL(/\/(home|services|orders)/, { timeout: 20_000 });
  await page.getByRole("navigation", { name: "Navigasi utama" }).getByRole("button", { name: "Akun" }).click();
  await expect(page.getByRole("menu").getByText("Pelanggan Baru Uji", { exact: true })).toBeVisible();
  await shot(page, "01-daftar-berhasil");
});

test("(a) the established customer books and pays with QRIS, then a virtual account, through the simulator", async ({ page }) => {
  test.setTimeout(240_000);
  await signIn(page, NADIA);
  const orderId = await book(page, knownAddress);
  await hydrated(page);
  await shot(page, "02-pelanggan-pembayaran");

  // QRIS: the QR code is on this page; paying at the simulator makes the signed webhook mark the order paid.
  await payButton(page).click();
  await expect(page.getByRole("heading", { name: "Scan kode QR untuk membayar" })).toBeVisible({ timeout: paymentWait });
  await expect(page.getByRole("img", { name: "Kode QRIS untuk membayar pesanan ini" })).toBeVisible();
  expect(await orderState(orderId)).toMatchObject({ status: "pending_payment", payment_attempt: 1, payment_details: { method: "qris" } });
  await shot(page, "03-pelanggan-qris");
  await payAtSimulator(page, "qris", "04-simulator-qris");
  await expect(page.getByRole("heading", { name: "Pembayaran berhasil" }).first()).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await orderState(orderId)).status).toBe("paid");
  await shot(page, "05-pelanggan-berhasil");

  // A second order, a BCA virtual account.
  await book(page, knownAddress);
  await hydrated(page);
  await page.getByRole("radio", { name: /Virtual account/ }).check();
  await payButton(page).click();
  await expect(page.getByRole("heading", { name: /Transfer ke virtual account/ })).toBeVisible({ timeout: paymentWait });
  await shot(page, "06-pelanggan-va");
  await payAtSimulator(page, "va", "07-simulator-va");
  await expect(page.getByRole("heading", { name: "Pembayaran berhasil" }).first()).toBeVisible({ timeout: 30_000 });
});

test("(b) a card payment with 4811 1111 1111 1114 and the 3-D Secure password 112233", async ({ page }) => {
  test.setTimeout(240_000);
  await signIn(page, NADIA);
  const orderId = await book(page, knownAddress);
  await hydrated(page);
  await page.getByRole("radio", { name: /Kartu kredit atau debit/ }).check();
  await page.getByLabel("Nomor kartu").fill("4811 1111 1111 1114");
  await page.getByLabel("Berlaku sampai (BB/TT)").fill("12/30");
  await page.getByLabel("CVV").fill("123");
  await payButton(page).click();
  const bank = page.getByRole("dialog", { name: "Verifikasi kartu dari bank" });
  await expect(bank).toBeVisible({ timeout: paymentWait });
  const frame = bank.frameLocator("iframe");
  await expect(frame.getByRole("heading", { name: "Verifikasi 3D Secure" })).toBeVisible();
  await expect(frame.getByLabel(/Kata sandi sekali pakai/)).toHaveValue("112233");
  await shot(page, "08-simulator-3ds");
  await frame.getByRole("button", { name: "Verifikasi" }).click();
  await expect(page.getByRole("heading", { name: "Pembayaran berhasil" }).first()).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await orderState(orderId)).status).toBe("paid");
});

let heldOrder = "";

test("(c) Dimas, a new account with failed sign-ins, is held: a plain message, no score anywhere in the page", async ({ page }) => {
  test.setTimeout(180_000);
  const leaked = watchForLeaks(page);
  await signIn(page, DIMAS);
  heldOrder = await book(page, `Jl. Uji Dimas No. ${Math.floor(Math.random() * 900) + 100}, Jakarta Selatan`);
  await hydrated(page);
  await payButton(page).click();
  const message = page.getByRole("alert").filter({ hasText: "sedang kami periksa demi keamanan" });
  await expect(message).toBeVisible({ timeout: paymentWait });
  await shot(page, "09-pelanggan-ditahan");
  // The customer sees only the decision: nothing about scores, reasons or models, in the page or in what the server sent.
  const text = await page.locator("body").innerText();
  expect(text).not.toMatch(/skor|score|risiko|fraud|penipuan|model/i);
  expect(leaked, `leaked: ${leaked.join(", ")}`).toEqual([]);
  expect((await orderState(heldOrder)).payment_attempt).toBe(0); // no charge was made
});

test("(d) the admin opens /admin/risk, sees the reasons, approves, and Dimas can then pay", async ({ page, browser }) => {
  test.setTimeout(240_000);
  await signIn(page, ADMIN);
  await page.goto("/admin/risk");
  await expect(page.getByRole("heading", { level: 1, name: "Risiko pembayaran" })).toBeVisible();
  const code = (await orderState(heldOrder)).code;
  const item = page.locator("article[data-risk-item]").filter({ hasText: code });
  await expect(item).toBeVisible();
  await expect(item.getByRole("heading", { name: "Mengapa ditahan" })).toBeVisible();
  await expect(item.getByText(/gagal masuk dalam 24 jam terakhir/)).toBeVisible();
  await expect(item.getByText(/Akun baru/)).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot(page, "10-admin-risk-desktop");
  await item.scrollIntoViewIfNeeded();
  await shot(page, "10b-admin-risk-desktop-alasan");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot(page, "11-admin-risk-mobile");
  await item.scrollIntoViewIfNeeded();
  await shot(page, "11b-admin-risk-mobile-alasan");
  await page.setViewportSize({ width: 1280, height: 720 });

  await item.getByLabel("Catatan (opsional)").fill("Pelanggan dihubungi, wajar.");
  await item.getByRole("button", { name: "Setujui" }).click();
  await expect(page.getByText("Pembayaran disetujui.")).toBeVisible({ timeout: 20_000 });
  await expect(page.locator("article[data-risk-item]").filter({ hasText: code })).toHaveCount(0);

  // Dimas, in his own browser, pays the same order now.
  const dimas = await (await browser.newContext({ baseURL: page.url().split("/admin")[0] })).newPage();
  await dimas.context().route("**/*", (route) => route.continue());
  dimas.context().on("request", (request) => {
    const url = new URL(request.url());
    if (!["data:", "blob:", "about:"].includes(url.protocol) && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") leaks.push(request.url());
  });
  await signIn(dimas, DIMAS);
  await dimas.goto(`/orders/pay?order=${heldOrder}`);
  await hydrated(dimas);
  await payButton(dimas).click();
  await expect(dimas.getByRole("heading", { name: "Scan kode QR untuk membayar" })).toBeVisible({ timeout: paymentWait });
  await payAtSimulator(dimas, "qris");
  await expect(dimas.getByRole("heading", { name: "Pembayaran berhasil" }).first()).toBeVisible({ timeout: 30_000 });
  await dimas.context().close();
});

test("(c2) a further payment from Dimas is blocked, with a message that gives nothing away", async ({ page }) => {
  test.setTimeout(180_000);
  const leaked = watchForLeaks(page);
  await signIn(page, DIMAS);
  const orderId = await book(page, `Jl. Uji Dimas Dua No. ${Math.floor(Math.random() * 900) + 100}, Jakarta Selatan`);
  await hydrated(page);
  await payButton(page).click();
  // In the day (07-21 WIB) the service blocks; at night the same features can score differently.
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jakarta", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
  const blocked = page.getByRole("alert").filter({ hasText: "tidak dapat kami proses" });
  const held = page.getByRole("alert").filter({ hasText: "sedang kami periksa" });
  if (hour >= 7 && hour < 21) await expect(blocked).toBeVisible({ timeout: paymentWait });
  else await expect(blocked.or(held)).toBeVisible({ timeout: paymentWait });
  expect((await orderState(orderId)).payment_attempt).toBe(0);
  expect(leaked).toEqual([]);
});

test("(e) a forged payment webhook is refused with 403 and changes nothing", async ({ request }) => {
  const { data } = await db.from("orders").select("id, price_idr, status").eq("status", "pending_payment").limit(1);
  const order = data?.[0] ?? { id: crypto.randomUUID(), price_idr: 100000, status: "pending_payment" };
  const forged = {
    transaction_status: "settlement",
    status_code: "200",
    order_id: `${order.id}_1`,
    gross_amount: `${order.price_idr}.00`,
    signature_key: createHash("sha512").update("wrong-key").digest("hex"),
    payment_type: "qris",
    transaction_id: crypto.randomUUID(),
    fraud_status: "accept",
  };
  const response = await request.post("/api/payments/midtrans", { data: forged });
  expect(response.status()).toBe(403);
  const { data: after } = await db.from("orders").select("status").eq("id", order.id);
  if (after?.length) expect(after[0].status).toBe(order.status);
});

test("(f) the order confirmation is in the local inbox, and /inbox shows it", async ({ page, request }) => {
  const messages = (await (await request.get(`${GATEWAY}/inbox.json?to=${NADIA}`)).json()) as { kind: string; subject: string; to: string; text: string }[];
  const confirmation = messages.find((message) => message.kind === "smtp" && /Pesanan HomeKlin Anda sudah dibuat/.test(message.subject));
  expect(confirmation, "the order confirmation for the demo customer").toBeTruthy();
  expect(confirmation?.text).toContain("Pembersihan Rutin");
  await page.goto(`${GATEWAY}/inbox?to=${NADIA}`);
  await expect(page.getByText("Pesanan HomeKlin Anda sudah dibuat").first()).toBeVisible();
  await shot(page, "12-inbox");
});

test("(g) the browser talked to localhost and 127.0.0.1 only", () => {
  expect(leaks, `requests to other hosts: ${leaks.join(", ")}`).toEqual([]);
  expect([...hosts].sort()).toEqual(expect.arrayContaining(["127.0.0.1", "localhost"]));
});
