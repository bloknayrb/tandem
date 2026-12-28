import { expect, test } from "@playwright/test";
import fs from "fs";
import path from "path";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
} from "./helpers";

/**
 * A file changes on disk and takes a comment's text with it: the user gets a
 * notice, and the comment's card says so. The other comment's text stays.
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

async function commentOn(text: string): Promise<string> {
  const read = (await mcp.callTool("tandem_getTextContent", {})) as { data: { text: string } };
  const from = read.data.text.indexOf(text);
  expect(from).toBeGreaterThanOrEqual(0);
  const made = (await mcp.callTool("tandem_comment", {
    from,
    to: from + text.length,
    text: `About "${text}"`,
    textSnapshot: text,
  })) as { data: { annotationId: string } };
  return made.data.annotationId;
}

test("a comment whose text went from the file says so", async ({ page }) => {
  const filePath = path.join(tmpDir, "sample.md");
  fs.writeFileSync(filePath, "# Plan\n\nThe budget is ten.\n\nThe date is Friday.\n");
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  const editor = page.locator(".tiptap");
  await expect(editor).toContainText("The budget is ten.", { timeout: 10_000 });
  const gone = await commentOn("budget is ten");
  const kept = await commentOn("date is Friday");
  await expect(page.getByTestId(`annotation-card-${gone}`)).toBeVisible();
  await expect(page.getByTestId(/^anchor-gone-/)).toHaveCount(0);

  fs.writeFileSync(filePath, "# Plan\n\nWe have no money.\n\nThe date is Friday.\n");
  await expect(editor).toContainText("We have no money.", { timeout: 10_000 });

  const card = page.getByTestId(`annotation-card-${gone}`);
  await expect(card.getByTestId(`anchor-gone-${gone}`)).toHaveText(
    "The text this comment was on has changed or been removed.",
  );
  await expect(card).toContainText("budget is ten");
  await expect(page.getByTestId(`annotation-card-${kept}`)).toBeVisible();
  await expect(page.getByTestId(/^anchor-gone-/)).toHaveCount(1);
  await expect(
    page.getByText("1 annotation was on text that changed in sample.md.").first(),
  ).toBeVisible();

  // The text comes back, as when another branch is checked out and left again.
  fs.writeFileSync(filePath, "# Plan\n\nThe budget is ten.\n\nThe date is Friday.\n");
  await expect(editor).toContainText("The budget is ten.", { timeout: 10_000 });
  await expect(page.getByTestId(/^anchor-gone-/)).toHaveCount(0);
});
