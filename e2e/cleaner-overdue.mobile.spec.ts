import { expect, test } from "@playwright/test";
import { adminClient, type TestUser } from "../tests/integration/test-project";
import { createJobWorld, seededAgencyId, sessionOf, type JobTimes, type JobWorld } from "./job-test-data";
import type { StorageState } from "./setup/auth-state";

// QA run 2026-11-29 (PET_080): a cleaner who forgot to check out finds yesterday's job still on their
// list, opens it and checks out, so "Belum check-out" can be closed.

test.describe.configure({ mode: "serial", timeout: 90_000 });

const address = "Jl. Uji Lupa Check-out No. 21, Cakung, Jakarta Timur";

let world: JobWorld;
let cleaner: TestUser;
let session: StorageState;
let job: { id: string; code: string } & JobTimes;

test.use({ storageState: async ({}, provide) => provide(session) });

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(120_000);
  world = await createJobWorld("qa-late");
  const agencyId = await seededAgencyId();
  cleaner = await world.cleaner(agencyId, "Uji Petugas Lupa");
  // Started 30 hours ago, checked in, never checked out.
  job = await world.job({ agencyId, cleaner, startsIn: -30 * 60, checkedInMinutesAgo: 30 * 60 - 5, address });
  session = await sessionOf(browser, baseURL, cleaner);
});

test.afterAll(async () => {
  test.setTimeout(120_000);
  await world?.cleanup();
});

test("yesterday's job without a check-out is on the list and can be checked out", async ({ page }) => {
  await page.goto("/cleaner/jobs");
  const card = page.getByRole("main").getByRole("article").filter({ hasText: address });
  await expect(card).toBeVisible();

  await page.goto(`/cleaner/jobs/${job.code}`);
  const main = page.getByRole("main");
  await expect(page.getByRole("heading", { name: "Pekerjaan tidak ditemukan" })).toHaveCount(0);
  await main.getByRole("button", { name: "Check-out", exact: true }).click();
  await main.getByRole("button", { name: "Ya, check-out" }).click();
  await expect(main).toContainText(/Selesai pukul \d{2}\.\d{2} WIB/, { timeout: 20_000 });

  const { data } = await adminClient().from("orders").select("completed_at").eq("id", job.id).single();
  expect(data?.completed_at).not.toBeNull();
});
