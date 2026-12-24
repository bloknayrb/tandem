/**
 * A note's front matter survives ordinary editing in a real browser: typing,
 * the clipboard and the caret, which happy-dom doesn't have.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import type { Editor } from "@tiptap/core";
import { cleanupAllOpenDocuments, cleanupFixtureDir, McpTestClient } from "./helpers";

const FM = "---\ntitle: My Note\ntags:\n  - book\n---";

let mcp: McpTestClient;
let tmpDir: string;
let filePath: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-frontmatter-"));
  filePath = path.join(tmpDir, "note.md");
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

async function open(page: Page, text: string): Promise<void> {
  fs.writeFileSync(filePath, text, "utf-8");
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  await page.waitForSelector(".tandem-editor p", { timeout: 15_000 });
}

/** The file, once saved. */
async function saved(): Promise<string> {
  await mcp.callTool("tandem_save", {});
  return fs.readFileSync(filePath, "utf-8");
}

/** Waits for the editor to have read the caret: a real key press is never this fast. */
async function caretAt(page: Page, offset: number): Promise<void> {
  const read = () =>
    page
      .locator(".tandem-editor")
      .evaluate((el) => (el as unknown as { editor: Editor }).editor.state.selection.from);
  await expect.poll(read).toBe(1 + offset);
}

const block = (page: Page) => page.locator("[data-markdown-frontmatter]");

test("typing where the caret starts, and after the closing fence, goes to the body", async ({
  page,
}) => {
  await open(page, `${FM}\n\nBody.\n`);
  await block(page).click();
  await page.keyboard.press("ControlOrMeta+Home");
  await caretAt(page, 0);
  await page.keyboard.type("First words");
  await expect(block(page)).toHaveText(FM, { useInnerText: true });
  await expect.poll(saved).toBe(`${FM}\n\nFirst words\n\nBody.\n`);

  await block(page).click();
  await page.keyboard.press("ControlOrMeta+Home");
  await caretAt(page, 0);
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await caretAt(page, FM.length);
  await page.keyboard.press("Enter");
  await page.keyboard.type("Next");
  await expect.poll(saved).toBe(`${FM}\n\nNext\n\nFirst words\n\nBody.\n`);
});

test("a line added inside stays inside", async ({ page }) => {
  await open(page, `${FM}\n\nBody.\n`);
  await block(page).click();
  await page.keyboard.press("ControlOrMeta+Home");
  await caretAt(page, 0);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await caretAt(page, FM.indexOf("\ntags"));
  await page.keyboard.press("Enter");
  await page.keyboard.type("done: true");
  await expect.poll(saved).toBe(`${FM.replace("Note\n", "Note\ndone: true\n")}\n\nBody.\n`);
});

test("the whole note cut and pasted back keeps its front matter", async ({ page }) => {
  await open(page, `${FM}\n\nBody.\n`);
  await page.locator(".tandem-editor p", { hasText: "Body." }).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+x");
  await expect(block(page)).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+v");
  await expect(block(page)).toHaveText(FM, { useInnerText: true });
  await expect.poll(saved).toBe(`${FM}\n\nBody.\n`);
});
