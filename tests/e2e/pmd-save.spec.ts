/**
 * Saving a Portable Markdown file from the editor: a save that can't be
 * written says where and scrolls there (#2799), and an edit keeps the file's
 * recorded page layout.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { PmdLayout } from "../../src/server/file-io/pmd/layout-engine.js";
import { recordLayout } from "../../src/server/file-io/pmd/record-layout.js";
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
  // Two copies with different ids would merge into one that counts.
  await expect(page.locator('[data-testid^="toast-count-"]')).toHaveCount(0);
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

test("an edit keeps the file's recorded page layout, made again for the new text", async ({
  page,
}) => {
  const root = path.resolve(import.meta.dirname, "../..");
  const engine = await WebAssembly.compile(
    fs.readFileSync(path.join(root, "vendor/pmd-web/pmd.wasm")),
  );
  const recorded = recordLayout(
    engine,
    fs.readFileSync(path.join(root, "tests/fixtures/pmd/article.pmd"), "utf-8"),
  );
  if (!recorded) throw new Error("the document could not be laid out");
  await open(page, recorded, "A sample of running text");
  await page.locator(".tiptap p", { hasText: "A sample of running text" }).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Edited");
  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(onDisk).toContain(" Edited");
  expect(new PmdLayout(engine, onDisk()).verdict).toEqual({
    valid: true,
    recorded: true,
    stale: false,
  });
});

test("the text shows a form answer another program changed, in a window that kept its focus", async ({
  page,
}) => {
  const form = (who: string) =>
    `%PMD-0.1\n${META.join("\n")}\n%PMD:body\nName: :field{name=who}\n%PMD:form\nwho: ${who}\n%PMD:end\n`;
  await open(page, form("Ada"), "Name:");
  const field = page.locator('.tiptap [data-pmd-field="who"]');
  await expect(field).toHaveText("Ada");
  fs.writeFileSync(filePath, form("Grace Hopper"), "utf-8");
  await expect(field).toHaveText("Grace Hopper");
});
