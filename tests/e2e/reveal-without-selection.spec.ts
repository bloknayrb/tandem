import { expect, type Page, test } from "@playwright/test";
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

/**
 * The tint must PAINT, not merely be present: ProseMirror merges same-range
 * inline decorations onto one span, and merged, an annotation's inline
 * `background` (a suggestion, a highlight) hid it, while on a comment the
 * active-annotation rule out-ranked it. So check it is its own element and
 * that its computed background is not transparent during the hold.
 */
async function expectRevealedWithoutSelection(page: Page) {
  const editor = page.locator(".tandem-editor");
  const card = page.locator("[data-testid^='annotation-card-']").first();
  await expect(card).toBeVisible({ timeout: 10_000 });
  await card.click();

  const flash = editor.locator(".tandem-reveal-flash");
  await expect(flash).toHaveText(TITLE_TEXT, { timeout: 5_000 });
  await expect(flash).not.toHaveAttribute("data-annotation-id");
  expect(await flash.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(
    "rgba(0, 0, 0, 0)",
  );
  await expect(editor.locator("[data-annotation-id].tandem-reveal-flash")).toHaveCount(0);
  // The editor holds a collapsed caret, not a selection.
  expect(await page.evaluate(() => window.getSelection()?.isCollapsed ?? true)).toBe(true);
  // Past the toolbar's 100ms appearance dwell, with margin.
  await page.waitForTimeout(600);
  await expect(page.getByTestId("popup-format-row")).toHaveCount(0);
  // The tint clears itself.
  await expect(flash).toHaveCount(0, { timeout: 5_000 });
}

async function openWithComment(page: Page, extra: Record<string, unknown> = {}) {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "Review this title",
    textSnapshot: TITLE_TEXT,
    ...extra,
  });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
}

test("a comment card click shows its text without a selection or the toolbar", async ({ page }) => {
  await openWithComment(page);
  await expectRevealedWithoutSelection(page);
});

test("a suggestion card click shows the tint over the suggestion's own background", async ({
  page,
}) => {
  await openWithComment(page, { suggestedText: "Better Title" });
  await expectRevealedWithoutSelection(page);
});
