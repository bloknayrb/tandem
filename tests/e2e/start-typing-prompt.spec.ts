import { expect, type Page, test } from "@playwright/test";
import fs from "fs";
import path from "path";
import { E2E_MCP_PORT } from "../../scripts/test-ports.js";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
} from "./helpers";

/** "Start typing…" is drawn on the first line of a blank document and nowhere else. */

let mcp: McpTestClient;
let tmpDir: string;
let full: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir();
  full = path.join(tmpDir, "full.md");
  fs.writeFileSync(full, "Some text.\n", "utf8");
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

/** What is drawn on the caret's empty line: `none` would mean the caret is not on one. */
const drawn = (page: Page) =>
  page
    .locator(".tandem-editor > p.is-empty")
    .evaluate((line) => getComputedStyle(line, "::before").content);

test("a blank scratchpad shows it on its first line only", async ({ page }) => {
  // An open document first: with none, the app makes a scratchpad of its own.
  await mcp.callTool("tandem_open", { filePath: full });
  await page.goto("/");
  const editor = page.locator(".tandem-editor");
  await expect(editor).toContainText("Some text.");
  // From the page: the route refuses a caller with no Origin.
  const made = await page.evaluate(
    (url) => fetch(url, { method: "POST" }).then((r) => r.ok),
    `http://127.0.0.1:${E2E_MCP_PORT}/api/scratchpad`,
  );
  expect(made).toBe(true);
  await expect(editor).toHaveText("");
  await editor.click();
  await expect.poll(() => drawn(page)).toBe('"Start typing…"');

  await page.keyboard.press("Enter");
  await expect(editor.locator("> p")).toHaveCount(2);
  await expect.poll(() => drawn(page)).toBe('""');

  await page.keyboard.press("Backspace");
  await expect.poll(() => drawn(page)).toBe('"Start typing…"');
});

test("a blank file shows it, and a file with text never does", async ({ page }) => {
  const blank = path.join(tmpDir, "blank.md");
  fs.writeFileSync(blank, "", "utf8");
  await page.goto("/");
  const editor = page.locator(".tandem-editor");

  await mcp.callTool("tandem_open", { filePath: full });
  await expect(editor).toContainText("Some text.");
  await editor.getByText("Some text.").click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(editor.locator("> p")).toHaveCount(2);
  await expect.poll(() => drawn(page)).toBe('""');

  await mcp.callTool("tandem_open", { filePath: blank });
  await expect(editor).toHaveText("");
  await editor.click();
  await expect.poll(() => drawn(page)).toBe('"Start typing…"');
});
