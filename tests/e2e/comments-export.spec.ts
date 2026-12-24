import fs from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  openAnnotatePopup,
  selectTextStable,
  submitAnnotation,
  switchToAnnotationsTab,
} from "./helpers";

/**
 * Export comments, end to end: the user's own way to take a review out of
 * Tandem, with or without a licence.
 */

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async ({ page }) => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir("sample.md");
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await expect(page.locator(".tiptap p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

async function annotate(page: Page, nth: number, text: string, audience: "note" | "comment") {
  // Retried as a whole: just after a submit the panel is still opening, and a
  // selection made while the layout moves can land without raising the popup.
  await expect(async () => {
    await page.locator(".tiptap").click();
    await selectTextStable(page.locator(".tiptap p").nth(nth));
    await openAnnotatePopup(page);
  }).toPass({ timeout: 15_000 });
  await page.keyboard.type(text);
  await submitAnnotation(page, audience);
}

test("saves the previewed review, with notes only when ticked", async ({ page }) => {
  await annotate(page, 0, "Please shorten this", "comment");
  await annotate(page, 1, "My private thought", "note");
  await switchToAnnotationsTab(page);

  await page.getByTestId("comments-export-open").click();
  const modal = page.getByTestId("comments-export-modal");
  const preview = modal.getByTestId("comments-export-preview");
  await expect(preview).toContainText("Please shorten this");
  await expect(preview).toContainText("first paragraph");
  await expect(preview).not.toContainText("My private thought");

  await modal.getByTestId("comments-export-notes").check();
  await expect(preview).toContainText("My private thought");

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    modal.getByTestId("comments-export-save").click(),
  ]);
  expect(download.suggestedFilename()).toBe("sample-comments.md");
  const saved = fs.readFileSync(await download.path(), "utf8");
  expect(saved).toBe(await preview.evaluate((el) => el.textContent));

  await page.keyboard.press("Escape");
  await expect(modal).toBeHidden();
});

test("without a licence, where only notes can be written, the notes are the review", async ({
  page,
}) => {
  await page.route("**/api/license/status", (route) =>
    route.fulfill({ json: { gateActive: true, status: "restricted" } }),
  );
  await page.reload();
  await expect(page.locator(".tiptap p").first()).toContainText("first paragraph");
  await expect(page.getByText("AI features are off").first()).toBeVisible();
  await annotate(page, 0, "Needs a source", "note");
  await switchToAnnotationsTab(page);
  await page.getByTestId("comments-export-open").click();
  await expect(page.getByTestId("comments-export-notes")).toBeChecked();
  await expect(page.getByTestId("comments-export-preview")).toContainText("Needs a source");
  await expect(page.getByTestId("comments-export-save")).toBeEnabled();
});

test("opens from the command palette", async ({ page }) => {
  await page.keyboard.press("Control+Shift+P");
  await page.keyboard.type("Export comments");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("comments-export-empty")).toBeVisible();
  await expect(page.getByTestId("comments-export-save")).toBeDisabled();
});

test("the panel header fits its controls at the narrowest rail", async ({ page }) => {
  await switchToAnnotationsTab(page);
  const button = page.getByTestId("comments-export-open");
  const overflow = await button.evaluate((el) => {
    const header = el.parentElement?.parentElement?.parentElement as HTMLElement;
    header.style.width = "200px";
    return header.scrollWidth - header.clientWidth;
  });
  expect(overflow).toBeLessThanOrEqual(0);
});
