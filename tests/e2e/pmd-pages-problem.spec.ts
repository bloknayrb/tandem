import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
} from "./helpers";

/**
 * Typing one character no font in a `.pmd` has used to blank the Pages view
 * and say only that there was "one problem". The pages drawn so far stay, the
 * view names the character, and Show me puts the caret at it.
 */

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir();
  fs.copyFileSync(
    path.join(import.meta.dirname, "../fixtures/pmd/report.pmd"),
    path.join(tmpDir, "report.pmd"),
  );
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

test.setTimeout(90_000);

test("a character no font has keeps the pages, is named, and can be gone to", async ({ page }) => {
  await page.setViewportSize({ width: 1800, height: 900 });
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "report.pmd") });
  await page.goto("/");
  const text = page.locator(".tiptap > p").first();
  await expect(text).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("pmd-view-switch-pages").click();
  const drawn = page.getByTestId("pmd-page");
  await expect(drawn.first()).toBeVisible({ timeout: 20_000 });

  await text.click();
  await page.keyboard.press("End");
  await page.keyboard.insertText("😀");
  const problem = page.getByTestId("pmd-pages-problem");
  await expect(problem).toContainText("😀", { timeout: 20_000 });
  await expect(drawn.first()).toBeVisible();

  await page.keyboard.press("Control+Home");
  await page.getByTestId("pmd-pages-problem-go").click();
  await page.keyboard.press("Delete");
  await expect(text).not.toContainText("😀");
  await expect(problem).toHaveCount(0, { timeout: 20_000 });
  await expect(drawn.first()).toBeVisible();
});
