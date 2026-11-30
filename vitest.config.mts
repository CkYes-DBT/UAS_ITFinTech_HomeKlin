import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Source: https://vitest.dev/config/ and node_modules/next/dist/docs/01-app/02-guides/testing/vitest.md
// Two projects. The unit tests run in parallel as before. The integration tests share one database
// (the test gateway, or the Supabase test project), and a few of them read numbers that every other
// file's orders change (tests/integration/owner-periods.test.ts), so they run one file at a time:
// the same assertions, no race between files (fileParallelism: false).
const shared = {
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    environment: "node" as const,
    // next-intl is ESM and imports "next/server" without a file extension, which Node's own loader
    // cannot resolve; inlining lets Vite resolve it (tests/proxy.test.ts runs the next-intl middleware).
    // Source: https://next-intl.dev/docs/environments/testing
    server: { deps: { inline: ["next-intl"] } },
  },
};

export default defineConfig({
  test: {
    projects: [
      { ...shared, test: { ...shared.test, name: "unit", include: ["tests/*.test.{ts,tsx}"] } },
      { ...shared, test: { ...shared.test, name: "integration", include: ["tests/integration/**/*.test.{ts,tsx}"], fileParallelism: false } },
    ],
  },
});
