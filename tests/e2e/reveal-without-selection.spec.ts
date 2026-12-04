import { expect, test } from "@playwright/test";
import path from "path";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  switchToAnnotationsTab,
} from "./helpers";

/**
 * Clicking an annotation card reveals its text WITHOUT selecting it.
 *
 * The reveal used to select the annotated range. The selection toolbar cannot
 * tell a selection made by code from the user's own, so ~100ms later its popup
 * unrolled over the very text under review. `tests/client/reveal-range.test.ts`
 * pins the selection and awareness halves on a bound editor; this spec is the
 * half only a browser has — the real Toolbar mounted beside the real rail.
 */

let mcp: McpTestClient;
let tmpDir: string;

// "# Test Document": the heading prefix costs 2 flat chars (same constants as
// deco-pulse-survives-rebuild.spec.ts).
const TITLE_FROM = 2;
const TITLE_TO = 15;
const TITLE_TEXT = "Test Document";

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir("sample.md");
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

test("an annotation card click shows its text without a selection or the toolbar", async ({
  page,
}) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "Review this title",
    textSnapshot: TITLE_TEXT,
  });

  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tandem-editor");
  await expect(editor).toContainText(TITLE_TEXT, { timeout: 10_000 });

  const card = page.locator("[data-testid^='annotation-card-']").first();
  await expect(card).toBeVisible({ timeout: 10_000 });
  await card.click();

  // The range is shown by the transient tint...
  await expect(editor.locator(".tandem-reveal-flash")).toHaveText(TITLE_TEXT, { timeout: 5_000 });
  // ...and the editor holds a collapsed caret, not a selection.
  expect(await page.evaluate(() => window.getSelection()?.isCollapsed ?? true)).toBe(true);
  // Past the toolbar's 100ms appearance dwell, with margin.
  await page.waitForTimeout(600);
  await expect(page.getByTestId("popup-format-row")).toHaveCount(0);
  // The tint clears itself.
  await expect(editor.locator(".tandem-reveal-flash")).toHaveCount(0, { timeout: 5_000 });
});
