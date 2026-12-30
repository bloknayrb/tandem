import fs from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
} from "./helpers";

/**
 * Save a copy as Portable Markdown, end to end: from an open Markdown file to
 * a `.pmd` beside it, open in a tab of its own with pages to show.
 */

const PLAN = `---
title: The plan
status: draft
---

# The plan

Ship it[^1]. See [the other](other.md).

![A photo](photo.jpg)

[^1]: Soon.
`;

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async ({ page }) => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir();
  fs.writeFileSync(path.join(tmpDir, "plan.md"), PLAN);
  fs.copyFileSync(
    path.join(import.meta.dirname, "../fixtures/pictures/photo.jpg"),
    path.join(tmpDir, "photo.jpg"),
  );
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "plan.md") });
  await page.goto("/");
  await expect(page.locator(".tiptap")).toContainText("Ship it", { timeout: 10_000 });
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

test.setTimeout(90_000);

async function openWindow(page: Page) {
  await page.keyboard.press("Control+Shift+P");
  await page.keyboard.type("portable markdown");
  await page.keyboard.press("Enter");
  const modal = page.getByTestId("pmd-copy-modal");
  await expect(modal).toBeVisible();
  return modal;
}

test("a Markdown file becomes a .pmd with pages, and stays as it was", async ({ page }) => {
  // An edit not yet saved: the copy is of what is on the screen.
  await page.locator(".tiptap p", { hasText: "Ship it" }).click();
  await page.keyboard.press("Home");
  await page.keyboard.type("Today: ");

  const modal = await openWindow(page);
  const report = modal.getByTestId("pmd-copy-report");
  await expect(report).toContainText("1 page.", { timeout: 20_000 });
  await expect(modal.getByTestId("pmd-copy-pictures-in")).toContainText("photo.jpg");
  await expect(modal.getByTestId("pmd-copy-changes")).toContainText("1 footnote");
  await expect(modal.getByTestId("pmd-copy-changes")).toContainText("status");

  await modal.getByTestId("pmd-copy-pictures").uncheck();
  await expect(modal.getByTestId("pmd-copy-pictures-out")).toContainText("Left out by you", {
    timeout: 20_000,
  });
  await modal.getByTestId("pmd-copy-pictures").check();
  await expect(modal.getByTestId("pmd-copy-pictures-in")).toBeVisible({ timeout: 20_000 });
  expect(fs.readdirSync(tmpDir).filter((f) => f.endsWith(".pmd"))).toEqual([]);

  await modal.getByTestId("pmd-copy-save").click();
  await expect(modal).toHaveCount(0);
  await expect(page.getByRole("tab", { name: /plan\.pmd/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.locator(".tiptap")).toContainText("Today: Ship it");
  await page.getByTestId("pmd-view-switch-pages").click();
  await expect(page.getByTestId("pmd-page").first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("pmd-pages-problem")).toHaveCount(0);

  expect(fs.readFileSync(path.join(tmpDir, "plan.pmd"), "utf8")).toContain("Today: Ship it");
  expect(fs.readFileSync(path.join(tmpDir, "plan.md"), "utf8")).toContain("[^1]: Soon.");
});

test("Escape leaves nothing behind", async ({ page }) => {
  const modal = await openWindow(page);
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
  expect(fs.readdirSync(tmpDir).sort()).toEqual(["photo.jpg", "plan.md"]);
});

test("a scratchpad has no folder, so its copy is downloaded", async ({ page }) => {
  await mcp.callTool("tandem_scratchpad", { content: "# Loose notes\n\nKeep this." });
  await expect(page.locator(".tiptap")).toContainText("Keep this.");
  const modal = await openWindow(page);
  await expect(modal.getByTestId("pmd-copy-place")).toContainText("downloaded as Scratchpad.pmd", {
    timeout: 20_000,
  });
  const download = page.waitForEvent("download");
  await modal.getByTestId("pmd-copy-save").click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("Scratchpad.pmd");
  await expect(modal.getByTestId("pmd-copy-downloaded")).toContainText("full path");
  await modal.getByTestId("pmd-copy-done").click();
  await expect(modal).toHaveCount(0);

  // What the window told the user to do next.
  const saved = path.join(tmpDir, "mine.pmd");
  await file.saveAs(saved);
  await mcp.callTool("tandem_open", { filePath: saved });
  await expect(page.locator(".tiptap")).toContainText("Keep this.");
  await page.getByTestId("pmd-view-switch-pages").click();
  await expect(page.getByTestId("pmd-page").first()).toBeVisible({ timeout: 20_000 });
});
