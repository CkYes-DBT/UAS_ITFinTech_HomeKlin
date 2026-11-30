import { expect, test } from "@playwright/test";
import { signedInAs } from "./setup/auth-state";

// T4 on desktop screens: the landing page's switch sits in the dark utility bar next to "Bantuan", and
// the back office has it in the sidebar, under the sections (markdown/design.md, Layout).
// The landing page is checked signed out; each back office by a signed-in user with its role (T5).
test("puts the landing page's language switch in the utility bar, beside Bantuan", async ({ page }) => {
  await page.goto("/");
  const group = page.getByRole("group", { name: "Bahasa" });
  await expect(group).toHaveCount(1);
  const help = await page.getByRole("banner").getByRole("link", { name: "Bantuan" }).boundingBox();
  const box = await group.boundingBox();
  expect(help).not.toBeNull();
  expect(box).not.toBeNull();
  // Same 44 px bar, to the right of the help link, inside the viewport.
  expect(Math.abs(box!.y + box!.height / 2 - (help!.y + help!.height / 2))).toBeLessThan(2);
  expect(box!.x).toBeGreaterThan(help!.x);
  expect(box!.x + box!.width).toBeLessThanOrEqual(1280);
  await expect(group.locator('[aria-current="true"]')).toHaveText(/^ID/);
});

test("keeps every link of the English landing page in English", async ({ page }) => {
  await page.goto("/en");
  const hrefs = await page
    .locator("a[href]:not([hreflang])")
    .evaluateAll((links) => links.map((link) => link.getAttribute("href") ?? ""));
  expect(hrefs.length).toBeGreaterThan(10);
  for (const href of hrefs) {
    expect(href, "an in-page anchor or an English address").toMatch(/^(#|\/en(\/|$|#))/);
  }
});

const backOffices = [
  {
    name: "agency" as const,
    root: "/agency",
    nav: "Agency navigation",
    labels: ["Summary", "Incoming jobs", "Completed orders", "Cleaners", "Cleaner videos", "Services"],
    second: "/agency/orders",
  },
  {
    name: "admin" as const,
    root: "/admin/monitor",
    nav: "Admin navigation",
    labels: ["Live monitoring", "Services and prices", "Support chats", "FAQ", "Recordings", "Payment risk"],
    second: "/admin/services",
  },
];

for (const office of backOffices) {
  test.describe(`${office.name} back office`, () => {
    test.use(signedInAs[office.name]);

    test(`switches the ${office.name} back office to English from the sidebar`, async ({ page }) => {
      await page.goto(office.root);
      const sidebar = page.getByRole("complementary");
      await sidebar.getByRole("group", { name: "Bahasa" }).getByRole("link", { name: "EN English" }).click();

      await expect(page).toHaveURL(`/en${office.root}`);
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      const nav = page.getByRole("navigation", { name: office.nav });
      await expect(nav.getByRole("link")).toHaveText(office.labels);
      await expect(nav.getByRole("link", { name: office.labels[0] })).toHaveAttribute("aria-current", "page");
      await expect(page.getByRole("heading", { level: 1, name: office.labels[0] })).toBeVisible();

      await nav.getByRole("link", { name: office.labels[1] }).click();
      await expect(page).toHaveURL(`/en${office.second}`);
      await expect(page.getByRole("heading", { level: 1, name: office.labels[1] })).toBeVisible();
    });
  });
}
