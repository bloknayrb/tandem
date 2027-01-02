/**
 * The Insert menu of a `.pmd`, from the button and from `/`, through the real
 * save, to a file that still has pages.
 */

import fs from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
} from "./helpers";

let mcp: McpTestClient;
let tmpDir: string;
let filePath: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir();
  filePath = path.join(tmpDir, "report.pmd");
  fs.copyFileSync(path.join(import.meta.dirname, "../fixtures/pmd/report.pmd"), filePath);
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

test.setTimeout(90_000);

const onDisk = () => fs.readFileSync(filePath, "utf-8");
const paragraph = (page: Page, words: string) =>
  page.locator(".tiptap p").filter({ hasText: words }).first();

async function open(page: Page) {
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  await expect(paragraph(page, "Three things drove")).toBeVisible({ timeout: 15_000 });
}

async function insert(page: Page, row: string) {
  await page.getByTestId("insert-menu-trigger").click();
  await page.getByTestId(`insert-menu-${row}`).click();
  await expect(page.getByTestId("insert-menu")).toHaveCount(0);
  await expect(page.locator(".tiptap")).toBeFocused();
}

/** The caret at the end of the paragraph with `words`. */
async function caretAfter(page: Page, words: string) {
  await paragraph(page, words).click();
  await page.keyboard.press("End");
}

/** Selects `words` before the line's end, again when a key was lost: the editor may put its own selection back after typing (`selectTextStable`). */
async function selectBack(page: Page, words: string) {
  await expect
    .poll(async () => {
      await page.keyboard.press("End");
      for (let i = 0; i < words.length; i++) await page.keyboard.press("Shift+ArrowLeft");
      await page.waitForTimeout(25);
      return page.evaluate(() => getSelection()?.toString());
    })
    .toBe(words);
}

test("a page break, a box, a field and a highlight are saved, and the file has pages", async ({
  page,
}) => {
  await open(page);

  await caretAfter(page, "Three things drove");
  await page.keyboard.press("Enter");
  await page.keyboard.type("After the break. /page");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Your name: ");
  await insert(page, "pmd-field");
  await page.keyboard.press("Enter");
  await page.keyboard.type("In the box");
  await insert(page, "pmd-box");
  await page.keyboard.type(" too.");
  await selectBack(page, "box too.");
  await insert(page, "pmd-highlight");

  await page.keyboard.press("ControlOrMeta+s");
  await expect
    .poll(onDisk)
    .toContain(
      "After the break.\n\n:: page-break\n\nYour name: :field{name=field-1}\n\n" +
        "::: note\n\nIn the :mark[box too.]\n\n:::\n",
    );

  await page.getByTestId("pmd-view-switch-pages").click();
  await expect(page.getByTestId("pmd-page").first()).toBeVisible({ timeout: 45_000 });
  await expect(page.getByTestId("pmd-pages-problem")).toHaveCount(0);
});

test("a box goes in and out whole: by undo, and by deleting one of its lines", async ({ page }) => {
  await open(page);
  const markers = page.locator(".tiptap > p").filter({ hasText: /^:::( note)?$/ });
  await caretAfter(page, "Three things drove");
  const before = await markers.count();
  await page.keyboard.press("Enter");
  await page.keyboard.type("Boxed.");
  await insert(page, "pmd-box");
  await expect(markers).toHaveCount(before + 2);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(markers).toHaveCount(before);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(markers).toHaveCount(before + 2);

  const line = await markers.nth(before).evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
    return el.textContent;
  });
  expect(line).toMatch(/^:::/);
  await page.keyboard.press("Backspace");
  await expect(markers).toHaveCount(before);
  await expect(paragraph(page, "Boxed.")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(markers).toHaveCount(before + 2);
});

test("an entry that can't be used says why, and stays in the keyboard's reach", async ({
  page,
}) => {
  await open(page);
  await caretAfter(page, "Three things drove");
  await page.getByTestId("insert-menu-trigger").focus();
  await page.keyboard.press("Enter");
  const row = page.getByTestId("insert-menu-pmd-highlight");
  await page.keyboard.press("End");
  await expect(row).toBeFocused();
  await expect(row).toHaveAccessibleDescription(/Select some text/);
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("insert-menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("insert-menu-trigger")).toBeFocused();
});

test("is not there in a Markdown file", async ({ page }) => {
  const md = path.join(tmpDir, "plain.md");
  fs.writeFileSync(md, "Plain.\n");
  await mcp.callTool("tandem_open", { filePath: md });
  await page.goto("/");
  await expect(paragraph(page, "Plain.")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("insert-menu-trigger")).toHaveCount(0);
});

test("the menu closes when another document takes the place of the one it was for", async ({
  page,
}) => {
  await open(page);
  const other = path.join(tmpDir, "other.pmd");
  fs.copyFileSync(filePath, other);
  await page.getByTestId("insert-menu-trigger").click();
  await expect(page.getByTestId("insert-menu")).toBeVisible();
  await mcp.callTool("tandem_open", { filePath: other });
  await expect(page.getByTestId("insert-menu")).toHaveCount(0);
  await expect(page.getByTestId("insert-menu-trigger")).toBeVisible();
});

test("the menu is whole in a very narrow window", async ({ page }) => {
  await open(page);
  await page.setViewportSize({ width: 400, height: 700 });
  await page.getByTestId("insert-menu-trigger").click();
  const box = await page.getByTestId("insert-menu").boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(400);
});
