import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";
import { PMD_EDIT_APP_DATA_DIR, PMD_EDIT_DATA_DIR } from "../../scripts/e2e-paths";
import { PMD_EDIT_MCP_PORT, PMD_EDIT_VITE_PORT, PMD_EDIT_WS_PORT } from "../../scripts/test-ports";
import { TANDEM_DISABLE_FIRST_RUN_WIZARD_ENV } from "../../src/shared/constants";
import { MODELS_DEV_ORIGIN_ENV } from "../../src/shared/models/contract";

/**
 * The page-editing end-to-end check (6b, ADR-063 rule 7), on its own harness.
 *
 * It is the one Playwright suite run with an engine lit for "Edit on page",
 * so nothing here may reach the ordinary run: its own `testDir` (outside
 * tests/e2e, which the root config collects), its own ports and app data,
 * and `TANDEM_PMD_EDIT_HARNESS` set only in the backend's env below, never on
 * `process.env` (Vite would inherit it). The root and perf configs set it to
 * "" so a shell export lights neither. `tests/scripts/pmd-edit-6b-wiring.test.ts`
 * pins all of it.
 *
 * `PMD_EDIT_LEG` names the engine: chromium, msedge or webkit. Run with
 * `PMD_EDIT_LEG=msedge npx playwright test -c tests/pmd-edit/playwright.config.ts --trace off`.
 */
const CONFIG_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(CONFIG_DIR, "../..");

export const PMD_EDIT_LEGS = ["chromium", "msedge", "webkit"] as const;
const leg = process.env.PMD_EDIT_LEG;
if (!PMD_EDIT_LEGS.includes(leg as (typeof PMD_EDIT_LEGS)[number]))
  throw new Error(
    `PMD_EDIT_LEG must be one of ${PMD_EDIT_LEGS.join(", ")} (got ${leg ?? "nothing"})`,
  );

process.env[TANDEM_DISABLE_FIRST_RUN_WIZARD_ENV] = "1";
// The served client targets this suite's backend (checked by global-setup.ts).
process.env.VITE_TANDEM_WS_PORT = String(PMD_EDIT_WS_PORT);
process.env.VITE_TANDEM_MCP_PORT = String(PMD_EDIT_MCP_PORT);

// PMD_EDIT_BROWSER, for a run by hand only: a Chromium build to drive in place
// of the leg's own channel (the msedge leg then keeps Edge's user agent, so the
// window reads itself as Edge). CI never sets it: the proof script refuses to
// run with it set. What ties a run to its engine is each leg's first test
// ("the window is this leg's engine"), which the proof requires to pass.
const localBrowser = process.env.PMD_EDIT_BROWSER;
const browser =
  leg === "webkit"
    ? devices["Desktop Safari"]
    : leg === "msedge"
      ? localBrowser
        ? { ...devices["Desktop Edge"], launchOptions: { executablePath: localBrowser } }
        : { ...devices["Desktop Edge"], channel: "msedge" }
      : localBrowser
        ? { ...devices["Desktop Chrome"], launchOptions: { executablePath: localBrowser } }
        : devices["Desktop Chrome"];

export default defineConfig({
  testDir: CONFIG_DIR,
  // The keystroke bench (keystroke-bench.bench.ts) runs only when asked for:
  // it prints figures, and the proof refuses any test not on a leg's list.
  testMatch: process.env.PMD_EDIT_BENCH ? "*.bench.ts" : "*.spec.ts",
  timeout: 180_000,
  forbidOnly: !!process.env.CI,
  // A pass on retry is not a pass: the proof step counts only first-try passes.
  retries: 0,
  workers: 1,
  globalSetup: "./global-setup.ts",
  reporter: [["list"], ["json", { outputFile: resolve(ROOT, "test-results/pmd-edit-6b.json") }]],
  outputDir: resolve(ROOT, "test-results/pmd-edit"),
  use: {
    baseURL: `http://127.0.0.1:${PMD_EDIT_VITE_PORT}`,
    headless: true,
    trace: "retain-on-failure",
    // The proof runs with --trace off (a trace costs CPU on every test), so a
    // failing CI leg keeps a screenshot instead.
    screenshot: "only-on-failure",
    viewport: { width: 1400, height: 1000 },
    deviceScaleFactor: 1,
    storageState: {
      cookies: [],
      origins: [
        {
          origin: `http://127.0.0.1:${PMD_EDIT_VITE_PORT}`,
          localStorage: [{ name: "tandem:modelPickerDismissed", value: "1" }],
        },
      ],
    },
  },
  // deviceScaleFactor after the spread: Desktop Safari's is 2, which would run
  // every default-page test (zoom 1, caret, typing) at twice the scale.
  projects: [
    {
      name: leg as string,
      use: { ...browser, viewport: { width: 1400, height: 1000 }, deviceScaleFactor: 1 },
    },
  ],
  webServer: [
    {
      command: `npm run dev -- --port ${PMD_EDIT_VITE_PORT} --strictPort`,
      url: `http://127.0.0.1:${PMD_EDIT_VITE_PORT}`,
      reuseExistingServer: false,
      timeout: 120_000,
      cwd: ROOT,
    },
    {
      command: process.env.CI
        ? "node scripts/e2e-server.mjs dist/server/index.js"
        : "node scripts/e2e-server.mjs node_modules/tsx/dist/cli.mjs src/server/index.ts",
      url: `http://127.0.0.1:${PMD_EDIT_MCP_PORT}/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      cwd: ROOT,
      env: {
        ...(process.env as Record<string, string>),
        [TANDEM_DISABLE_FIRST_RUN_WIZARD_ENV]: "1",
        TANDEM_APP_DATA_DIR: PMD_EDIT_APP_DATA_DIR,
        TANDEM_CLIENT_CONFIG_HOME: resolve(PMD_EDIT_APP_DATA_DIR, "client-config-home"),
        ...(process.env.CI
          ? {
              HOME: resolve(PMD_EDIT_APP_DATA_DIR, "client-config-home"),
              USERPROFILE: resolve(PMD_EDIT_APP_DATA_DIR, "client-config-home"),
            }
          : {}),
        TANDEM_PORT: String(PMD_EDIT_WS_PORT),
        TANDEM_MCP_PORT: String(PMD_EDIT_MCP_PORT),
        TANDEM_NO_SAMPLE: "1",
        TANDEM_DATA_DIR: PMD_EDIT_DATA_DIR,
        // The pages and runs routes answer only Tandem's own window; this
        // suite's page is the Vite origin, admitted by the same development
        // allowance the ordinary run uses (it rides `--tandem-e2e-harness`).
        [MODELS_DEV_ORIGIN_ENV]: `http://127.0.0.1:${PMD_EDIT_VITE_PORT}`,
        // The one engine lit, for this server only (pmdEditEngines).
        TANDEM_PMD_EDIT_HARNESS: leg as string,
      },
    },
  ],
});
