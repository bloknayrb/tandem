import { expect, type Page, test } from "@playwright/test";
import fs from "fs";
import path from "path";
import { pmdText } from "../helpers/pmd-fixture";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
} from "./helpers";

/**
 * ADR-057 PR 3, end to end: both answers to the "changed on disk" banner leave
 * the other side in Version history.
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

/** Open the sample, type an unsaved edit the server holds, then rewrite the file on disk. */
async function raiseConflict(page: Page, typed: string): Promise<string> {
  const filePath = path.join(tmpDir, "sample.md");
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.locator("p").first().click();
  await page.keyboard.press("End");
  await page.keyboard.type(` ${typed}`);
  // The disk write must land after the server holds the edit, or the watcher
  // reloads silently instead of raising the conflict.
  await expect
    .poll(async () => {
      const r = (await mcp.callTool("tandem_getTextContent", {})) as { data?: { text?: string } };
      return r.data?.text ?? "";
    })
    .toContain(typed);
  fs.writeFileSync(filePath, "# Replaced\n\nThe external version.\n");
  await expect(page.getByTestId("external-conflict-banner")).toBeVisible({ timeout: 10_000 });
  return filePath;
}

/** The same for a `.pmd`, whose edits wait for a save. */
async function raisePmdConflict(page: Page, typed: string): Promise<string> {
  const filePath = path.join(tmpDir, "notes.pmd");
  fs.writeFileSync(filePath, pmdText("The first paragraph.\n\nThe second one."));
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  const first = page.locator(".tiptap p", { hasText: "The first paragraph." });
  await expect(first).toBeVisible({ timeout: 15_000 });
  await first.click();
  await page.keyboard.press("End");
  await page.keyboard.type(` ${typed}`);
  await expect
    .poll(async () => {
      const r = (await mcp.callTool("tandem_getTextContent", {})) as { data?: { text?: string } };
      return r.data?.text ?? "";
    })
    .toContain(typed);
  fs.writeFileSync(filePath, pmdText("The first paragraph.\n\nThe external version."));
  await expect(page.getByTestId("external-conflict-banner")).toBeVisible({ timeout: 10_000 });
  return filePath;
}

async function openVersionHistory(page: Page) {
  await page.keyboard.press("Control+Shift+P");
  await page.keyboard.type("Version history");
  await page.keyboard.press("Enter");
  const modal = page.getByTestId("version-history-modal");
  await expect(modal).toBeVisible();
  return modal;
}

test("Reload from file keeps the unsaved edits in Version history", async ({ page }) => {
  await raiseConflict(page, "RELOAD DISCARDS THIS");
  await expect(page.getByTestId("external-conflict-banner")).toContainText(
    "reloading keeps your unsaved edits in Version history",
  );

  await page.getByTestId("external-conflict-reload-btn").click();
  const editor = page.locator(".tiptap");
  await expect(editor).toContainText("The external version.", { timeout: 10_000 });
  await expect(editor).not.toContainText("RELOAD DISCARDS THIS");
  await expect(page.getByTestId("external-conflict-banner")).toBeHidden();
  // The user's own choice raises no kept-edits banner.
  await expect(page.getByTestId("kept-edits-banner")).toBeHidden();

  const modal = await openVersionHistory(page);
  const first = modal.getByTestId("version-history-row").first();
  await expect(first).toContainText("Your unsaved edits");
  await first.getByTestId("version-history-restore").click();
  await first.getByTestId("version-history-confirm").click();
  await expect(editor).toContainText("RELOAD DISCARDS THIS", { timeout: 10_000 });
});

test("Keep my edits keeps the version on disk in Version history", async ({ page }) => {
  await raiseConflict(page, "KEEP THESE WORDS");

  await page.getByTestId("external-conflict-keep-btn").click();
  await expect(page.getByTestId("external-conflict-banner")).toBeHidden({ timeout: 10_000 });
  const editor = page.locator(".tiptap");
  await expect(editor).toContainText("KEEP THESE WORDS");

  const modal = await openVersionHistory(page);
  await expect(
    modal.getByTestId("version-history-row").filter({ hasText: "File on disk" }).first(),
  ).toBeVisible();
});

test("Compare shows the file on disk against the document before choosing", async ({ page }) => {
  await raiseConflict(page, "MY COMPARE EDIT");

  await page.getByTestId("external-conflict-compare-btn").click();
  const modal = page.getByTestId("compare-modal");
  await expect(modal).toBeVisible();
  // Two columns: the disk's line on the left, the typed edit on the right.
  await expect(
    modal.locator("[data-testid='diff-cell'][data-kind='remove']").filter({
      hasText: "The external version.",
    }),
  ).toBeVisible({ timeout: 10_000 });
  await expect(
    modal.locator("[data-testid='diff-cell'][data-kind='add']").filter({
      hasText: "MY COMPARE EDIT",
    }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(modal).toBeHidden();
  // Nothing was resolved by looking.
  await expect(page.getByTestId("external-conflict-banner")).toBeVisible();
});

test("Reload from inside Compare closes it, answers the question and keeps the edits", async ({
  page,
}) => {
  await raiseConflict(page, "CHOSEN FROM COMPARE");
  await page.getByTestId("external-conflict-compare-btn").click();
  const modal = page.getByTestId("compare-modal");
  await expect(modal.getByTestId("diff-table")).toBeVisible({ timeout: 10_000 });
  await modal.getByTestId("compare-reload").click();
  await expect(modal).toBeHidden({ timeout: 10_000 });
  await expect(page.getByTestId("external-conflict-banner")).toBeHidden();
  await expect(page.locator(".tiptap")).toContainText("The external version.");
  await expect(page.locator(".tiptap")).toBeFocused();
  const history = await openVersionHistory(page);
  await expect(history.getByTestId("version-history-row").first()).toContainText(
    "Your unsaved edits",
  );
});

test("a file that changes again while Compare is open must be refreshed before choosing", async ({
  page,
}) => {
  const filePath = await raiseConflict(page, "STILL MINE");
  await page.getByTestId("external-conflict-compare-btn").click();
  const modal = page.getByTestId("compare-modal");
  await expect(modal.getByTestId("diff-table")).toBeVisible({ timeout: 10_000 });
  fs.writeFileSync(filePath, "# Replaced\n\nA second external version.\n");
  await expect(modal.getByTestId("compare-choice-message")).toContainText("Refresh to see it", {
    timeout: 10_000,
  });
  await expect(modal.getByTestId("compare-keep")).toHaveAttribute("aria-disabled", "true");
  await modal.getByTestId("compare-refresh").click();
  await expect(modal).toContainText("A second external version.");
  await modal.getByTestId("compare-keep").click();
  await expect(modal).toBeHidden({ timeout: 10_000 });
  await expect(page.locator(".tiptap")).toContainText("STILL MINE");
});

test("Compare shows a .pmd's text on both sides, and Keep then saves into the file", async ({
  page,
}) => {
  const filePath = await raisePmdConflict(page, "MY PMD EDIT");
  await page.getByTestId("external-conflict-compare-btn").click();
  const modal = page.getByTestId("compare-modal");
  await expect(modal.getByTestId("diff-table")).toBeVisible({ timeout: 20_000 });
  await expect(modal.getByTestId("diff-pmd-note")).toContainText("Only the text is compared");
  const cells = (kind: string) => modal.locator(`[data-testid='diff-cell'][data-kind='${kind}']`);
  await expect(cells("remove").filter({ hasText: "The external version." })).toBeVisible();
  await expect(cells("add").filter({ hasText: "MY PMD EDIT" })).toBeVisible();

  await modal.getByTestId("compare-keep").click();
  await expect(modal).toBeHidden({ timeout: 10_000 });
  await expect(page.locator(".tiptap")).toContainText("MY PMD EDIT");
  await page.keyboard.press("ControlOrMeta+s");
  await expect
    .poll(() => fs.readFileSync(filePath, "utf-8"), { timeout: 15_000 })
    .toBe(pmdText("The first paragraph. MY PMD EDIT\n\nThe second one."));
});
