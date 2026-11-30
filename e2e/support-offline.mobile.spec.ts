import { expect, test, type Page } from "@playwright/test";
import { adminClient } from "../tests/integration/test-project";
import { signedInAs } from "./setup/auth-state";

// QA run 2026-11-29 (LNJ_070): sending a question with no connection says so and keeps what was typed,
// instead of an error page. Nothing reaches the server.

const typed = "Apakah jadwal saya bisa dipindah?";
const notice = "Tidak ada koneksi internet, jadi pesan belum terkirim.";
const panel = (page: Page) => page.getByRole("region", { name: /Hubungi admin/ });
const tickets: string[] = [];

test.afterAll(async () => {
  if (tickets.length > 0) await adminClient().from("support_tickets").delete().in("id", tickets);
});

test("a visitor's question stays when the connection is gone", async ({ page, context }) => {
  await page.goto("/support?q=zzzzqq");
  await page.waitForLoadState("networkidle");
  await panel(page).getByLabel("Nama Anda").fill("Uji Offline");
  await panel(page).getByRole("textbox", { name: "Pertanyaan Anda" }).fill(typed);
  await context.setOffline(true);
  await panel(page).getByRole("button", { name: "Chat dengan admin" }).click();
  await expect(panel(page).getByRole("alert").filter({ hasText: notice })).toBeVisible();
  await expect(panel(page).getByRole("textbox", { name: "Pertanyaan Anda" })).toHaveValue(typed);
  await context.setOffline(false);
});

test("a chat message stays in the box when the connection is gone, and sends once it is back", async ({ page, context }) => {
  await page.goto("/support?q=zzzzqq");
  await page.waitForLoadState("networkidle");
  await panel(page).getByLabel("Nama Anda").fill("Uji Offline Chat");
  await panel(page).getByRole("textbox", { name: "Pertanyaan Anda" }).fill(typed);
  await panel(page).getByRole("button", { name: "Chat dengan admin" }).click();
  await expect(page).toHaveURL(/\/support\?ticket=[0-9a-f-]{36}$/, { timeout: 20_000 });
  tickets.push(new URL(page.url()).searchParams.get("ticket") ?? "");

  const chat = page.getByRole("region", { name: "Percakapan dengan Tim HomeKlin" });
  const box = chat.getByRole("textbox", { name: "Tulis pesan" });
  const messages = chat.getByRole("list", { name: "Pesan" }).getByRole("listitem");
  await page.waitForLoadState("networkidle");
  await context.setOffline(true);
  await box.fill("Rumah saya dua lantai.");
  await chat.getByRole("button", { name: "Kirim", exact: true }).click();
  await expect(chat.getByRole("alert").filter({ hasText: notice })).toBeVisible();
  await expect(box).toHaveValue("Rumah saya dua lantai.");
  await context.setOffline(false);
  await chat.getByRole("button", { name: "Kirim", exact: true }).click();
  await expect(messages).toHaveCount(2);
  await expect(box).toHaveValue("");
});

test.describe("as a signed-in customer", () => {
  test.use(signedInAs.customer);

  test("the question stays when the connection is gone", async ({ page, context }) => {
    await page.goto("/support?q=zzzzqq");
    await page.waitForLoadState("networkidle");
    await panel(page).getByRole("textbox", { name: "Pertanyaan Anda" }).fill(typed);
    await context.setOffline(true);
    await panel(page).getByRole("button", { name: "Kirim ke admin" }).click();
    await expect(panel(page).getByRole("alert").filter({ hasText: notice })).toBeVisible();
    await expect(panel(page).getByRole("textbox", { name: "Pertanyaan Anda" })).toHaveValue(typed);
    await context.setOffline(false);
  });
});
