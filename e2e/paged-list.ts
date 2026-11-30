import { expect, type Locator, type Page } from "@playwright/test";

/**
 * The recordings lists show a page at a time (?page=): opens `address` and then its following pages until
 * the table named `table` lists the job, and returns that row. The shared test project holds other specs'
 * jobs too, so a job is not always on the first page.
 */
export async function rowAcrossPages(page: Page, address: string, table: string, orderId: string): Promise<Locator> {
  const join = address.includes("?") ? "&" : "?";
  for (let number = 1; number <= 100; number += 1) {
    await page.goto(number === 1 ? address : `${address}${join}page=${number}`);
    const list = page.getByRole("table", { name: table });
    await expect(list).toBeVisible();
    const row = list.locator(`tr[data-job="${orderId}"]`);
    if ((await row.count()) > 0) return row;
    if ((await page.getByRole("link", { name: /^(Berikutnya|Next)$/ }).count()) === 0) break;
  }
  throw new Error(`The job ${orderId} is on no page of ${address}`);
}
