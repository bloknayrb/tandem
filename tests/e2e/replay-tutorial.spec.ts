import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { E2E_DATA_DIR } from "../../scripts/e2e-paths.js";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  McpTestClient,
  openSettingsViaBrandMenu,
  switchToAnnotationsTab,
} from "./helpers";

/**
 * #2605: Settings > Help & about > Replay tutorial puts back the welcome text Tandem shipped,
 * not the user's edited copy, and resets the tutorial's review steps.
 *
 * The welcome document is the one the server resolves for Replay, under the
 * E2E server's `TANDEM_DATA_DIR` (playwright.config.ts), never the repo's own
 * tracked `sample/welcome.md`, which this spec would overwrite.
 */

const PRISTINE = readFileSync(path.join(process.cwd(), "sample", "welcome.md"), "utf8").replace(
  /\r\n/g,
  "\n",
);
const welcomePath = path.join(E2E_DATA_DIR, "sample", "welcome.md");
const MY_LINE = "A line the user wrote into welcome.md.";

let mcp: McpTestClient;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  mkdirSync(path.dirname(welcomePath), { recursive: true });
  writeFileSync(welcomePath, `${PRISTINE}\n${MY_LINE}\n`);
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(path.dirname(welcomePath));
});

const item = (page: Page, id: "review" | "ask" | "edit") =>
  page.locator(`[data-testid='tutorial-item-${id}']`);

test("Replay tutorial restores the original text and the review step", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: welcomePath });
  await page.goto("/");
  const editor = page.locator(".ProseMirror");
  await expect(editor).toContainText(MY_LINE, { timeout: 15_000 });

  // Accept Claude's suggestion: the text changes and "Accept or dismiss" ticks.
  await switchToAnnotationsTab(page);
  const accept = page.locator("[data-testid='accept-btn-tutorial-suggest-1']");
  await expect(accept).toBeVisible({ timeout: 10_000 });
  await accept.click();
  await expect(item(page, "review")).toHaveAttribute("data-done", "true");
  await expect(editor).toContainText("streamline onboarding");

  await openSettingsViaBrandMenu(page);
  await page.locator("[data-testid='settings-modal-tab-about']").click();
  await page.locator("[data-testid='settings-modal-replay-tutorial-btn']").click();
  await expect(page.locator("[data-testid='settings-modal']")).toHaveCount(0, { timeout: 10_000 });

  // The original text is back, in the editor and on disk.
  await expect(editor).not.toContainText(MY_LINE, { timeout: 10_000 });
  await expect(editor).toContainText("simplify onboarding");
  expect(readFileSync(welcomePath, "utf8")).toBe(PRISTINE);

  // The suggestion is pending again, and accepting it again ticks the step,
  // although the same seed was accepted earlier in this page load.
  await expect(item(page, "review")).toHaveAttribute("data-done", "false");
  await switchToAnnotationsTab(page);
  await expect(accept).toBeVisible({ timeout: 10_000 });
  await accept.click();
  await expect(item(page, "review")).toHaveAttribute("data-done", "true");
});
