/**
 * Saving a Portable Markdown file from the editor: a save that can't be
 * written says where and scrolls there (#2799).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { cleanupAllOpenDocuments, cleanupFixtureDir, McpTestClient } from "./helpers";

const filler = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1} of the filler.`);
const META = ["%PMD:meta", "title: Notes", "lang: en", "date: 2026-12-24"];
const DOC = [
  "%PMD-0.1",
  ...META,
  "%PMD:body",
  "Opening line.",
  "",
  ...filler.flatMap((p) => [p, ""]),
];
DOC.splice(-1, 1, "%PMD:end", "");

let mcp: McpTestClient;
let tmpDir: string;
let filePath: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pmd-"));
  filePath = path.join(tmpDir, "doc.pmd");
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

const onDisk = () => fs.readFileSync(filePath, "utf-8");

async function open(page: Page, text: string, first: string): Promise<void> {
  fs.writeFileSync(filePath, text, "utf-8");
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  await expect(page.locator(".tiptap p", { hasText: first }).first()).toBeVisible({
    timeout: 15_000,
  });
}

test("a save that can't be written names the fix, shows the place, and then saves", async ({
  page,
}) => {
  await open(page, DOC.join("\n"), "Opening line.");
  const line = page.locator(".tiptap p", { hasText: "Opening line." });
  await line.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" v2");
  await page.keyboard.press("ControlOrMeta+i");
  await page.keyboard.type("(draft)");
  // The user has moved on to the end of the document.
  await page.locator(".tiptap p", { hasText: "Paragraph 60 of" }).click();
  await page.keyboard.press("End");
  await expect(line).not.toBeInViewport();

  await page.keyboard.press("ControlOrMeta+s");
  const toast = page.getByTestId("toast-container").getByText("Put a space before the italic text");
  await expect(toast).toHaveCount(1);
  await expect(toast).not.toContainText("draft");
  await expect(line).toBeInViewport();
  expect(onDisk()).toBe(DOC.join("\n"));
  // Typing still lands where the caret was.
  await page.keyboard.type(" Still here.");
  await expect(page.locator(".tiptap p", { hasText: "Paragraph 60 of" })).toContainText(
    "Still here.",
  );

  // Do what it says.
  await line.locator("em").click();
  await page.keyboard.press("End");
  for (let i = 0; i < "(draft)".length; i++) await page.keyboard.press("ArrowLeft");
  await page.keyboard.type(" ");
  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(onDisk).toContain("Opening line. v2 *(draft)*");
});
