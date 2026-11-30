import { expect, test } from "@playwright/test";
import { signedInAs } from "./setup/auth-state";

// On a desktop screen the same customer sections move from the bottom bar into a top bar.
// A signed-in customer, because Pesanan (/orders) is theirs only (T5).
test.describe("customer navigation on desktop", () => {
  test.use(signedInAs.customer);

  test("shows the sections in a top bar and marks the current page", async ({ page }) => {
    await page.goto("/home");
    const nav = page.getByRole("navigation", { name: "Navigasi utama" });
    await expect(nav).toBeVisible();

    const box = await nav.boundingBox();
    expect(box?.y).toBeLessThan(80);

    for (const label of ["Beranda", "Layanan", "Pesanan", "Bantuan"]) {
      await expect(nav.getByRole("link", { name: label, exact: true })).toBeVisible();
    }
    // Akun is a menu button, not a page (e2e/account-menu.spec.ts).
    await expect(nav.getByRole("button", { name: "Akun", exact: true })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Beranda" })).toHaveAttribute("aria-current", "page");
  });

  test("navigates and moves the current marker", async ({ page }) => {
    await page.goto("/home");
    const nav = page.getByRole("navigation", { name: "Navigasi utama" });

    await nav.getByRole("link", { name: "Bantuan", exact: true }).click();
    await expect(page).toHaveURL("/support");
    await expect(nav.getByRole("link", { name: "Bantuan", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(nav.getByRole("link", { name: "Beranda" })).not.toHaveAttribute("aria-current");

    // Layanan opens the booking flow at step 1, focused: no navigation, "Kembali" leads back here.
    await nav.getByRole("link", { name: "Layanan", exact: true }).click();
    await expect(page).toHaveURL("/services");
    await expect(page.getByRole("heading", { level: 1, name: "Pilih layanan dan jam" })).toBeVisible();
    await expect(nav).toHaveCount(0);
    await page.getByRole("banner").getByRole("link", { name: "Kembali", exact: true }).click();
    await expect(page).toHaveURL("/support");

    await nav.getByRole("link", { name: "Pesanan", exact: true }).click();
    await expect(page).toHaveURL("/orders");
    await expect(page.getByRole("heading", { level: 1, name: "Riwayat pesanan" })).toBeVisible();
    await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
  });

  test("takes the wordmark back to the booking home", async ({ page }) => {
    await page.goto("/orders");
    await page.getByRole("link", { name: "HomeKlin, ke beranda" }).click();
    await expect(page).toHaveURL("/home");
    // A signed-in customer's home is "Pesanan Anda" (D5, mock Customer-Home).
    await expect(page.getByRole("heading", { level: 1, name: "Pesanan Anda" })).toBeVisible();
  });
});
