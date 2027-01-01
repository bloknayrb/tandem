import { expect, type Page, test } from "@playwright/test";
import fs from "fs";
import path from "path";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
} from "./helpers";

/**
 * Undo with the pauses of ordinary typing. Edits less than half a second apart
 * share one undo step, and in one step the fault did not show.
 * `tests/client/text-undo-manager.test.ts` has the other cases.
 */

let mcp: McpTestClient;
let tmpDir: string;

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

/** The keys, then a pause long enough to end the undo step. */
async function step(page: Page, ...keys: string[]) {
  for (const key of keys) await page.keyboard.press(key);
  await page.waitForTimeout(600);
}

const right = (n: number) => Array<string>(n).fill("ArrowRight");

test("undoing everything gives back the text that was there", async ({ page }) => {
  const filePath = path.join(tmpDir, "sample.md");
  fs.writeFileSync(filePath, "One two three four five.\n");
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  const paragraphs = page.locator(".tiptap > p");
  await expect(paragraphs).toHaveText(["One two three four five."], { timeout: 10_000 });

  await paragraphs.first().click();
  await step(page, "Home", ...right("One two ".length));
  await step(page, "Enter");
  await step(page, "z", "q");
  await step(page, "Home");
  await step(page, "Backspace");
  await expect(paragraphs).toHaveText(["One two zqthree four five."]);
  await step(page, "ControlOrMeta+z");
  await step(page, "ControlOrMeta+z");
  await expect(paragraphs).toHaveText(["One two ", "three four five."]);
  await step(page, "Home", ...right("three four ".length));
  await step(page, "Enter");
  await expect(paragraphs).toHaveText(["One two ", "three four ", "five."]);
  for (let i = 0; i < 4; i++) await page.keyboard.press("ControlOrMeta+z");
  await expect(paragraphs).toHaveText(["One two three four five."]);

  // The cursor is back where the first Enter was pressed.
  await page.keyboard.type("|");
  await expect(paragraphs).toHaveText(["One two |three four five."]);
});

test("redoing everything in a new document adds no empty line", async ({ page }) => {
  const filePath = path.join(tmpDir, "sample.md");
  fs.writeFileSync(filePath, "");
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  const paragraphs = page.locator(".tiptap > p");
  await expect(paragraphs).toHaveText([""], { timeout: 10_000 });

  await paragraphs.first().click();
  await step(page, "O", "n", "e");
  await step(page, "Enter");
  await step(page, "T", "w", "o");
  await expect(paragraphs).toHaveText(["One", "Two"]);
  for (let i = 0; i < 3; i++) await step(page, "ControlOrMeta+z");
  await expect(paragraphs).toHaveText([""]);
  await paragraphs.first().click();
  for (let i = 0; i < 3; i++) await step(page, "ControlOrMeta+Shift+z");
  await expect(paragraphs).toHaveText(["One", "Two"]);
});
