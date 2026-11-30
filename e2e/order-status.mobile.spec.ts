import { expect, test } from "@playwright/test";
import { createJobWorld, seededAgencyId, sessionOf, type JobWorld } from "./job-test-data";
import type { StorageState } from "./setup/auth-state";

// QA run 2026-11-29 (CUS_031, CUS_032): an order's page says where the job stands in the same words as
// its card on the list, for a job that never happened and for one never checked out.

test.describe.configure({ mode: "serial", timeout: 90_000 });

let world: JobWorld;
let session: StorageState;
let missed: { id: string; code: string };
let awaiting: { id: string; code: string };

test.use({ storageState: async ({}, provide) => provide(session) });

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(120_000);
  world = await createJobWorld("qa-status");
  const agencyId = await seededAgencyId();
  const cleaner = await world.cleaner(agencyId, "Uji Petugas Status");
  // Both windows ended two days ago: nobody checked in to the first; the second was never checked out.
  missed = await world.job({ agencyId, cleaner: null, startsIn: -50 * 60, address: "Jl. Uji Tidak Terlaksana No. 31, Jakarta Timur" });
  awaiting = await world.job({ agencyId, cleaner, startsIn: -49 * 60, checkedInMinutesAgo: 49 * 60 - 5, address: "Jl. Uji Menunggu No. 32, Jakarta Timur" });
  session = await sessionOf(browser, baseURL, world.customer);
});

test.afterAll(async () => {
  test.setTimeout(120_000);
  await world?.cleanup();
});

test("a job that never happened says so on its own page", async ({ page }) => {
  await page.goto(`/orders?order=${missed.id}`);
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { level: 1, name: "Pesanan ini tidak terlaksana" })).toBeVisible();
  await expect(main.getByText("Tidak terlaksana", { exact: true })).toBeVisible();
  await expect(main).not.toContainText("Menugaskan Petugas");
  await expect(main).not.toContainText("Jadwal ini sudah kami simpan");
  await expect(main).not.toContainText("dapat menonton");
});

test("a job never checked out waits to be confirmed on its own page", async ({ page }) => {
  await page.goto(`/orders?order=${awaiting.id}`);
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { level: 1, name: "Menunggu konfirmasi selesai" })).toBeVisible();
  await expect(main).not.toContainText("Sedang berlangsung");
  await expect(main).not.toContainText("Perkiraan");
});
