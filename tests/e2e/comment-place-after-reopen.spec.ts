import { expect, type Page, test } from "@playwright/test";
import fs from "fs";
import path from "path";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  closeTabByButton,
  createFixtureDir,
  McpTestClient,
  openAnnotatePopup,
  submitAnnotation,
} from "./helpers";

/**
 * A comment stays on its own words when the text above it changes and the tab is
 * closed and opened again.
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

const START = "# Plan\n\nFirst line here.\n\nThe quick brown fox jumps over it.\n";
const marked = (page: Page) => page.locator(".tiptap [data-annotation-id]");

async function closeTab(page: Page): Promise<void> {
  await closeTabByButton(page.getByRole("tab", { name: /own\.md/ }));
  await expect(page.locator(".tiptap p", { hasText: "brown fox" })).toHaveCount(0);
}

async function commentOnFox(page: Page, filePath: string): Promise<void> {
  fs.writeFileSync(filePath, START);
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  const line = page.locator(".tiptap p", { hasText: "brown fox" });
  await expect(line).toBeVisible({ timeout: 10_000 });
  const box = await line.evaluate((el) => {
    const node = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode() as Text;
    const range = document.createRange();
    const at = node.data.indexOf("fox");
    range.setStart(node, at);
    range.setEnd(node, at + 3);
    const r = range.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await page.mouse.dblclick(box.x, box.y);
  await openAnnotatePopup(page);
  await page.getByTestId("popup-annotation-input").fill("Which fox?");
  await submitAnnotation(page, "comment");
  await expect(marked(page)).toHaveText("fox");
}

test("after typing above it in Tandem", async ({ page }) => {
  const filePath = path.join(tmpDir, "own.md");
  await commentOnFox(page, filePath);
  await page.locator(".tiptap p", { hasText: "First line here." }).click();
  await page.keyboard.press("Home");
  await page.keyboard.type("Typed in Tandem. ");
  await expect(marked(page)).toHaveText("fox");
  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(() => fs.readFileSync(filePath, "utf8")).toContain("Typed in Tandem.");
  await closeTab(page);

  await mcp.callTool("tandem_open", { filePath });
  await expect(page.locator(".tiptap p", { hasText: "brown fox" })).toBeVisible();
  await expect(marked(page)).toHaveText("fox");
});

test("after another program added text above it while the tab was closed", async ({ page }) => {
  const filePath = path.join(tmpDir, "own.md");
  await commentOnFox(page, filePath);
  await closeTab(page);
  fs.writeFileSync(filePath, START.replace("First", "Added outside.\n\nFirst"));

  await mcp.callTool("tandem_open", { filePath });
  await expect(page.locator(".tiptap p", { hasText: "brown fox" })).toBeVisible();
  await expect(marked(page)).toHaveText("fox");
});
