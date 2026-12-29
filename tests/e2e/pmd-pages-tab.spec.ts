import fs from "node:fs";
import path from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  setRailVisible,
} from "./helpers";

/**
 * The left rail's Pages tab for a `.pmd` (pmd-render pages-tab plan), end to
 * end: thumbnails of the laid-out pages, and pressing one moves the caret to
 * that page in the text. The desktop test found the presses dead once the
 * editor held an empty paragraph (a save writes none, so the layout had one
 * block fewer); the unit suite covers the block matching, this proves a real
 * Enter keeps the presses working.
 */

let mcp: McpTestClient;
let tmpDir: string;

const FIXTURE = path.join(import.meta.dirname, "../fixtures/pmd/report.pmd");

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir();
  fs.copyFileSync(FIXTURE, path.join(tmpDir, "report.pmd"));
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

/** The text of the top-level block holding the caret. */
function caretBlock(page: Page): Promise<string> {
  return page.evaluate(() => {
    let node = window.getSelection()?.anchorNode ?? null;
    const root = document.querySelector(".tiptap");
    while (node && node.parentNode !== root) node = node.parentNode;
    return node?.textContent ?? "";
  });
}

/** Opens the file and the rail's Pages tab, and returns its page buttons. */
async function openPagesTab(page: Page, filePath: string): Promise<Locator> {
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  await expect(page.locator(".tiptap p").first()).toBeVisible({ timeout: 10_000 });
  await setRailVisible(page, "left", true);
  await page.getByTestId("pages-tab").click();
  return page.getByTestId("pmd-thumb");
}

const PARAGRAPH = `${"Words to fill the page, enough of them to wrap onto a second line. ".repeat(4)}\n\n`;

/** A copy of the report with `text` added before its one `marker`. */
function reportWith(marker: string, text: string): string {
  const filePath = path.join(tmpDir, "longer.pmd");
  const report = fs.readFileSync(FIXTURE, "utf-8").replaceAll("\r\n", "\n");
  fs.writeFileSync(
    filePath,
    report.replace(marker, () => text + marker),
    "utf-8",
  );
  return filePath;
}

test.setTimeout(90_000);

test("pressing a page thumbnail moves the caret there, also after an empty paragraph", async ({
  page,
}) => {
  const thumbs = await openPagesTab(page, path.join(tmpDir, "report.pmd"));
  await expect.poll(() => thumbs.count(), { timeout: 20_000 }).toBeGreaterThan(1);
  const last = thumbs.last();
  const first = thumbs.first();

  const pressAndRead = async () => {
    await first.click();
    await expect(first).toHaveAttribute("aria-current", "page");
    const atFirst = await caretBlock(page);
    await last.click();
    await expect(last).toHaveAttribute("aria-current", "page");
    return { atFirst, atLast: await caretBlock(page) };
  };

  const before = await pressAndRead();
  expect(before.atLast).not.toBe(before.atFirst);

  // An empty paragraph after the first block: the layout has none.
  await first.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  // Let the layout follow the edit (it answers the same blocks, saved).
  await page.waitForTimeout(3_000);

  const after = await pressAndRead();
  expect(after.atLast).toBe(before.atLast);
  expect(after.atFirst).toBe(before.atFirst);
});

test("typing after pressing a page keeps that page marked, until the text is scrolled", async ({
  page,
}) => {
  // Long pages in the middle, so the text can scroll past either side of one.
  const middle = ["Second", "Third", "Fourth"].map(
    (name) => `${name} page.\n\n${PARAGRAPH.repeat(6)}:: page-break\n\n`,
  );
  const thumbs = await openPagesTab(page, reportWith("## Appendix", middle.join("")));
  await expect.poll(() => thumbs.count(), { timeout: 20_000 }).toBe(5);
  // A middle page: at either end of the scroll the measured page is that end.
  const third = thumbs.nth(2);
  const drawing = third.locator("img");
  await expect(drawing).toBeVisible({ timeout: 20_000 });
  await third.click();
  await expect(third).toHaveAttribute("aria-current", "page");

  // The typed text's own layout is what used to drop the mark, so wait for it.
  const drawnBefore = await drawing.getAttribute("src");
  // Enter first: it moves the page's first block down, past an empty one.
  await page.keyboard.press("Enter");
  await page.keyboard.type("Typed words ");
  await expect(drawing).not.toHaveAttribute("src", drawnBefore ?? "", { timeout: 20_000 });
  await page.waitForTimeout(1_000);
  await expect(third).toHaveAttribute("aria-current", "page");

  await page.getByTestId("editor-scroll-container").evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(thumbs.first()).toHaveAttribute("aria-current", "page");
});

test("a pressed page that an edit removes gives up its mark", async ({ page }) => {
  // The whole path only: the shorter text also scrolls, which unmarks the page too. The rule
  // for a new layout alone is `blockPage`'s unit test.
  await page.setViewportSize({ width: 1600, height: 2600 });
  // The last page comes from the text's length, so deleting that text removes it.
  const added = `\n${PARAGRAPH.repeat(12)}`;
  const thumbs = await openPagesTab(page, reportWith("%PMD:style", added));
  await expect.poll(() => thumbs.count(), { timeout: 20_000 }).toBe(3);
  await thumbs.last().click();
  await expect(thumbs.last()).toHaveAttribute("aria-current", "page");
  // Past the moment after a press in which its own scroll is ignored.
  await page.waitForTimeout(600);

  await page.keyboard.press("Control+Shift+End");
  await page.keyboard.press("Delete");
  await expect.poll(() => thumbs.count(), { timeout: 20_000 }).toBe(2);
  // One of the pages left is marked, not none.
  await expect(page.locator('[data-testid="pmd-thumb"][aria-current="page"]')).toHaveCount(1);
});

test("moving the caret to another page unmarks the pressed one", async ({ page }) => {
  // Tall enough to show both pages, so the click scrolls nothing.
  await page.setViewportSize({ width: 1600, height: 2600 });
  const thumbs = await openPagesTab(page, path.join(tmpDir, "report.pmd"));
  await expect.poll(() => thumbs.count(), { timeout: 20_000 }).toBe(2);
  await thumbs.first().click();
  await thumbs.last().click();
  await expect(thumbs.last()).toHaveAttribute("aria-current", "page");
  await page.locator(".tiptap h1").first().click();
  await expect(thumbs.last()).not.toHaveAttribute("aria-current", "page");
});
