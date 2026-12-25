import { expect, type Locator, type Page, test } from "@playwright/test";
import path from "path";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  openSettingsViaBrandMenu,
} from "./helpers";

/**
 * "Review the AI's direct edits" end to end: the setting turned on in Settings,
 * edits made through the real tools, and the bar that keeps each one or puts
 * the earlier text back. Also #1517's half that a user sees: an unfinished
 * review is still there after its tab was closed and the file opened again.
 */

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async ({ page }) => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir("sample.md");
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText("Test Document", { timeout: 10_000 });
  await setReview(page, true);
});

test.afterEach(async ({ page }) => {
  // The room keeps the choice, and the server outlives this spec.
  await setReview(page, false);
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

async function setReview(page: Page, on: boolean) {
  await openSettingsViaBrandMenu(page);
  await page.getByTestId("settings-modal-tab-collaboration").click();
  const box = page.getByTestId("settings-review-direct-edits").getByRole("checkbox");
  await expect(box).toBeEnabled();
  await box.setChecked(on);
  await page.keyboard.press("Escape");
  await expect(box).toBeHidden();
}

async function aiEdit(target: string, newText: string) {
  const { data } = (await mcp.callTool("tandem_getTextContent", {})) as { data: { text: string } };
  const from = data.text.indexOf(target);
  expect(from, target).toBeGreaterThan(-1);
  await mcp.callTool("tandem_edit", { from, to: from + target.length, newText });
}

const bar = (page: Page) => page.getByTestId("direct-edits-bar");
const marks = (editor: Locator) => editor.locator(".tandem-direct-edit");

test("steps through the AI's edits, keeps one, puts one back, and undoes that", async ({
  page,
}) => {
  const editor = page.locator(".tandem-editor");
  await expect(bar(page)).toHaveCount(0);
  await aiEdit("first paragraph", "opening paragraph");
  await aiEdit("enough text", "plenty");

  await expect(page.getByTestId("direct-edits-position")).toHaveText("AI edit 1 of 2");
  await expect(page.getByTestId("direct-edits-before")).toHaveText("first paragraph");
  await expect(marks(editor)).toHaveCount(2);
  await expect(editor.locator(".tandem-direct-edit-current")).toHaveText("opening paragraph");

  await page.getByTestId("direct-edits-next").click();
  await expect(page.getByTestId("direct-edits-before")).toHaveText("enough text");
  await page.getByTestId("direct-edits-put-back").click();
  await expect(editor).toContainText("enough text");
  await expect(page.getByTestId("direct-edits-outcome")).toHaveText("1 edit put back.");
  await expect(page.getByTestId("direct-edits-position")).toHaveText("AI edit 1 of 1");

  await page.getByTestId("direct-edits-undo").click();
  await expect(editor).toContainText("has plenty to verify");
  await expect(page.getByTestId("direct-edits-position")).toHaveText("AI edit 2 of 2");

  await page.getByTestId("direct-edits-keep-all").click();
  await expect(marks(editor)).toHaveCount(0);
  await expect(editor).toContainText("opening paragraph");
  await expect(editor).toContainText("has plenty to verify");
});

test("an unfinished review is there again after the tab was closed", async ({ page }) => {
  const editor = page.locator(".tandem-editor");
  await aiEdit("first paragraph", "opening paragraph");
  await expect(bar(page)).toBeVisible();
  await mcp.callTool("tandem_save", {});
  await cleanupAllOpenDocuments(mcp);
  await expect(bar(page)).toHaveCount(0);

  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await expect(page.getByTestId("direct-edits-before")).toHaveText("first paragraph");
  await page.getByTestId("direct-edits-put-back").click();
  await expect(editor).toContainText("first paragraph");
});
