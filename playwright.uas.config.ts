import { defineConfig, devices } from "@playwright/test";

// The UAS persona scenario (e2e/uas-persona.spec.ts) against an already running `python run.py` stack:
//   python run.py --no-browser          (one terminal)
//   npx playwright test --config playwright.uas.config.ts
// It starts nothing itself and never reads .env: the secrets it needs (to sign the webhook check and to
// read the database) come from .local/secrets.json, which run.py wrote for this machine.
const base = process.env.UAS_BASE_URL ?? "http://localhost:3000";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "uas-persona.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 20_000 },
  reporter: "list",
  use: { baseURL: base, trace: "retain-on-failure", locale: "id-ID", timezoneId: "Asia/Jakarta" },
  projects: [{ name: "uas", use: { ...devices["Desktop Chrome"] } }],
});
