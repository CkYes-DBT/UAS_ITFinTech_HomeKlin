import { expect, test } from "@playwright/test";
import { signedInAs } from "./setup/auth-state";

// QA run 2026-11-29 (TAM_023): on a phone the landing header has no room for "Masuk", so the page itself
// offers it beside the first buttons.

test.use({ viewport: { width: 360, height: 740 } });

for (const { path, label, target } of [
  { path: "/", label: "Masuk", target: "/login" },
  { path: "/en", label: "Log in", target: "/en/login" },
]) {
  test(`a visitor at ${path} can reach the sign-in page from a phone`, async ({ page }) => {
    await page.goto(path);
    const link = page.getByRole("main").getByRole("link", { name: label, exact: true });
    await expect(link).toBeVisible();
    expect(Math.round((await link.boundingBox())!.height)).toBeGreaterThanOrEqual(44); // sub-pixel layout
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    await link.click();
    await expect(page).toHaveURL(target);
  });
}

test.describe("as a customer", () => {
  test.use(signedInAs.customer);

  test("is not asked to sign in again", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("main").getByRole("link", { name: "Masuk", exact: true })).toHaveCount(0);
  });
});
