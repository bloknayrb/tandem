import fs from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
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

test.setTimeout(90_000);

test("pressing a page thumbnail moves the caret there, also after an empty paragraph", async ({
  page,
}) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "report.pmd") });
  await page.goto("/");
  const editor = page.locator(".tiptap");
  await expect(page.locator(".tiptap p").first()).toBeVisible({ timeout: 10_000 });
  await setRailVisible(page, "left", true);
  await page.getByTestId("pages-tab").click();
  const thumbs = page.getByTestId("pmd-thumb");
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
