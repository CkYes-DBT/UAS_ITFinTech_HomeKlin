import { expect, test } from "@playwright/test";
import { signedInAs } from "./setup/auth-state";

// QA run 2026-11-29 (TAM_020, TAM_088, AGN_012, OWN_052): switching the language keeps what the address
// carries, so the search, the range of days and the way back after signing in survive it.

async function toEnglish(page: import("@playwright/test").Page) {
  await page.locator('a[hreflang="en"]:visible').first().click();
}

test("keeps the help search", async ({ page }) => {
  await page.goto("/support?q=bayar");
  await toEnglish(page);
  await expect(page).toHaveURL("/en/support?q=bayar");
});

test("keeps where to go after signing in", async ({ page }) => {
  await page.goto("/login?cara=sandi&next=%2Forders");
  await toEnglish(page);
  await expect(page).toHaveURL("/en/login?cara=sandi&next=%2Forders");
});

for (const { role, path } of [
  { role: "owner", path: "/owner" },
  { role: "agency", path: "/agency" },
] as const) {
  test.describe(`as ${role}`, () => {
    test.use(signedInAs[role]);

    test("keeps the chosen range of days", async ({ page }) => {
      await page.goto(`${path}?days=90`);
      await toEnglish(page);
      await expect(page).toHaveURL(`/en${path}?days=90`);
    });
  });
}
