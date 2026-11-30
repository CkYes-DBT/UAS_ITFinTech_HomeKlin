import { expect, test } from "@playwright/test";
import { signedInAs } from "./setup/auth-state";

// Agency and admin pages are desktop-first: a sidebar on the left, always visible.
// Each shell is opened by a signed-in user with its role (T5).
const shells = [
  {
    name: "agency" as const,
    root: "/agency",
    navLabel: "Navigasi agensi",
    items: [
      // The partner mocks' menu (D2), plus "Video petugas" so the live view and recordings stay reachable.
      { label: "Ringkasan", path: "/agency" },
      { label: "Pekerjaan masuk", path: "/agency/orders" },
      { label: "Pesanan selesai", path: "/agency/past" },
      { label: "Petugas", path: "/agency/cleaners" },
      { label: "Video petugas", path: "/agency/recordings" },
      { label: "Layanan", path: "/agency/services" },
    ],
  },
  {
    name: "admin" as const,
    // No dashboard (R2b): the console starts on live monitoring, and /admin leads there.
    root: "/admin/monitor",
    navLabel: "Navigasi admin",
    items: [
      { label: "Pemantauan langsung", path: "/admin/monitor" },
      { label: "Layanan dan harga", path: "/admin/services" },
      { label: "Obrolan bantuan", path: "/admin/tickets" },
      { label: "Pertanyaan umum", path: "/admin/faq" },
      { label: "Rekaman", path: "/admin/recordings" },
      { label: "Risiko pembayaran", path: "/admin/risk" },
    ],
  },
];

for (const shell of shells) {
  test.describe(`${shell.name} sidebar`, () => {
    test.use(signedInAs[shell.name]);

    test("is a full-height sidebar on the left with every section", async ({ page }) => {
      await page.goto(shell.root);
      const nav = page.getByRole("navigation", { name: shell.navLabel });
      await expect(nav).toBeVisible();

      const box = await nav.boundingBox();
      expect(box?.x).toBeLessThan(40);
      await expect(nav.getByRole("link")).toHaveCount(shell.items.length);
      await expect(page.getByRole("button", { name: "Menu" })).toBeHidden();
    });

    test("navigates to every section and moves the current marker", async ({ page }) => {
      await page.goto(shell.root);
      const nav = page.getByRole("navigation", { name: shell.navLabel });
      await expect(nav.getByRole("link", { name: shell.items[0].label, exact: true })).toHaveAttribute("aria-current", "page");

      for (const { label, path } of [...shell.items.slice(1), shell.items[0]]) {
        await nav.getByRole("link", { name: label, exact: true }).click();
        // The section is a signed-in page rendered on the server; on a loaded CI runner it can take longer
        // than the default 5 s to arrive.
        await expect(page).toHaveURL(path, { timeout: 15_000 });
        await expect(page.getByRole("heading", { level: 1, name: label })).toBeVisible();
        await expect(nav.getByRole("link", { name: label, exact: true })).toHaveAttribute(
          "aria-current",
          "page",
        );
        await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
      }
    });
  });
}
