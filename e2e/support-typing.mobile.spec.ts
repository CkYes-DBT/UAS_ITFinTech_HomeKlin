import { expect, test, type Page } from "@playwright/test";
import { signedInAs } from "./setup/auth-state";

// QA run 2026-11-29 (LNJ_120): on a slow connection a question typed before the help page was ready was
// replaced by the search words. Nothing is sent here.

const typed = "Apakah alat kebersihan sudah disediakan?";

/** The page's scripts arrive 3 seconds after its fields can be typed in. */
async function openSlowly(page: Page, path: string) {
  await page.route("**/_next/static/**/*.js*", async (route) => {
    await new Promise((done) => setTimeout(done, 3000));
    await route.continue();
  });
  await page.goto(path, { waitUntil: "commit" });
}

const question = (page: Page) => page.getByRole("region", { name: /Hubungi admin/ }).getByRole("textbox", { name: "Pertanyaan Anda" });

test("keeps a visitor's question typed before the page is ready", async ({ page }) => {
  await openSlowly(page, "/support?q=zzzzqq");
  await question(page).fill(typed);
  await page.waitForLoadState("networkidle");
  await expect(question(page)).toHaveValue(typed);
});

test.describe("as a signed-in customer", () => {
  test.use(signedInAs.customer);

  test("keeps the question typed before the page is ready", async ({ page }) => {
    await openSlowly(page, "/support?q=zzzzqq");
    await question(page).fill(typed);
    await page.waitForLoadState("networkidle");
    await expect(question(page)).toHaveValue(typed);
  });

  test("still carries the search words into an untouched question", async ({ page }) => {
    await openSlowly(page, "/support?q=zzzzqq");
    await expect(question(page)).toHaveValue("zzzzqq", { timeout: 30_000 });
  });
});

test("still carries the search words into an untouched question", async ({ page }) => {
  await openSlowly(page, "/support?q=zzzzqq");
  await expect(question(page)).toHaveValue("zzzzqq", { timeout: 30_000 });
});
