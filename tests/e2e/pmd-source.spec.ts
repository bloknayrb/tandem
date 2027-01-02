/**
 * The source view of a `.pmd`: its text alone, applied to the document without
 * saving it, with the first thing that would leave it with no pages named
 * underneath.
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
let original: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir();
  filePath = path.join(tmpDir, "report.pmd");
  fs.copyFileSync(path.join(import.meta.dirname, "../fixtures/pmd/report.pmd"), filePath);
  original = fs.readFileSync(filePath, "utf-8");
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

test.setTimeout(90_000);

const onDisk = () => fs.readFileSync(filePath, "utf-8");
const source = (page: Page) => page.getByTestId("source-view-textarea");

async function openSource(page: Page) {
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  await expect(page.locator(".tiptap > p").first()).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("formatbar-source-toggle").click();
  await expect(source(page)).toBeVisible();
}

test("shows the text alone, and an edit waits for Save like any other", async ({ page }) => {
  await openSource(page);
  const text = await source(page).inputValue();
  expect(original).toContain(`%PMD:body\n${text}\n%PMD:`);

  await source(page).fill(`${text}\n\n:: page-break\n\nWritten in the source.`);
  await page.getByTestId("source-view-exit-btn").click();
  await expect(page.locator(".tiptap")).toContainText("Written in the source.");
  expect(onDisk()).toBe(original);

  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(onDisk).toContain("\n:: page-break\n\nWritten in the source.\n%PMD:");
});

test("Ctrl+S in the source applies and saves", async ({ page }) => {
  await openSource(page);
  const text = await source(page).inputValue();
  await source(page).fill(`${text}\n\nSaved from the source.`);
  await source(page).press("ControlOrMeta+s");
  await expect.poll(onDisk).toContain("Saved from the source.");
  await expect(source(page)).toBeVisible();
});

test("names the first problem, goes to its line, and is quiet once it is fixed", async ({
  page,
}) => {
  await openSource(page);
  const text = await source(page).inputValue();
  await source(page).fill(`Intro.\n\n::: note\nNever closed.\n\n${text}`);
  const problem = page.getByTestId("source-view-problem");
  await expect(problem).toContainText("never closed", { timeout: 20_000 });
  await source(page).evaluate((el: HTMLTextAreaElement) => {
    el.setSelectionRange(el.value.length, el.value.length);
    el.scrollTop = el.scrollHeight;
  });
  await page.getByTestId("source-view-problem-go").click();
  await expect(source(page)).toBeFocused();
  const at = await source(page).evaluate((el: HTMLTextAreaElement) => ({
    caret: el.selectionStart,
    top: el.scrollTop,
  }));
  expect(at.caret).toBe("Intro.\n\n".length);
  expect(at.top).toBeLessThan(60);

  await source(page).fill(text);
  await expect(problem).toHaveCount(0, { timeout: 20_000 });
});

test("Discard puts the document's text back, after asking", async ({ page }) => {
  await openSource(page);
  const text = await source(page).inputValue();
  await source(page).fill("Nothing worth keeping.");
  page.once("dialog", (d) => void d.accept());
  await page.getByTestId("source-view-discard-btn").click();
  await expect(source(page)).toHaveValue(text);
  await expect(page.getByTestId("source-view-discard-btn")).toHaveCount(0);
  expect(onDisk()).toBe(original);
});

test("an edit Claude makes meanwhile is kept beside the user's", async ({ page }) => {
  await openSource(page);
  const text = await source(page).inputValue();
  await source(page).fill(text.replace("Revenue grew", "Our revenue grew"));
  const { data } = (await mcp.callTool("tandem_getTextContent", {})) as { data: { text: string } };
  const at = data.text.indexOf("Currency conversion");
  await mcp.callTool("tandem_edit", { from: at, to: at + 8, newText: "Each currency" });
  await page.getByTestId("source-view-exit-btn").click();
  await expect(page.locator(".tiptap")).toContainText("Our revenue grew");
  await expect(page.locator(".tiptap")).toContainText("Each currency conversion");
  await expect(page.getByText("It has your edits and those changes now.").first()).toBeVisible();
  expect(onDisk()).toBe(original);
});
