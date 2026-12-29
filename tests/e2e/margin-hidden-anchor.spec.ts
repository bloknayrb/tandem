/**
 * A margin card, or the selection popup, placed beside text that isn't drawn: a
 * hidden Portable Markdown marker, or a collapsed section. The browser measures
 * such text at the window's top left corner, and they used to go there.
 */

import fs from "node:fs";
import path from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { TANDEM_SETTINGS_KEY } from "../../src/shared/constants";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  openSettingsViaBrandMenu,
  setRailVisible,
} from "./helpers";

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async ({ page }) => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir();
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.addInitScript((key) => {
    localStorage.setItem(key, JSON.stringify({ marginView: true }));
  }, TANDEM_SETTINGS_KEY);
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

/** Open the editor with the right panel closed, so its margin shows the cards. */
async function openWithMargin(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator(".tiptap p").first()).toBeVisible({ timeout: 15_000 });
  await setRailVisible(page, "right", false);
}

const card = (page: Page, text: string) =>
  page.locator('[data-testid^="margin-bubble-"]').filter({ hasText: text });

/** How far the card's top is from the text's, in px. */
const offset = async (bubble: Locator, block: Locator) => {
  const [a, b] = await Promise.all([bubble.boundingBox(), block.boundingBox()]);
  return a && b ? Math.abs(a.y - b.y) : null;
};

const filler = Array.from({ length: 8 }, (_, i) => `Filler ${i + 1}.`);

test("a comment on a callout sits beside the callout", async ({ page }) => {
  const filePath = path.join(tmpDir, "callout.pmd");
  const doc = [
    "%PMD-0.1",
    "%PMD:meta",
    "title: T",
    "lang: en",
    "%PMD:body",
    ...filler.flatMap((p) => [p, ""]),
    "::: note",
    "Unaudited.",
    ":::",
    "%PMD:comments",
    '::: comment {at=17 by="Sam Quill" date=2026-10-06}',
    "Replace these.",
    ":::",
    "%PMD:end",
    "",
  ];
  fs.writeFileSync(filePath, doc.join("\n"), "utf-8");
  await mcp.callTool("tandem_open", { filePath });
  await openWithMargin(page);
  const bubble = card(page, "Replace these.");
  await expect(bubble).toHaveCount(1, { timeout: 15_000 });
  const marker = page.locator(".tiptap p.pmd-open");
  await expect.poll(() => offset(bubble, marker)).toBeLessThan(12);
});

test("a collapsed section's comments wait beside its heading, with a half-typed reply", async ({
  page,
}) => {
  const filePath = path.join(tmpDir, "sections.md");
  const text = ["# Title", ...filler, "## Costs", "The fee is fixed.", "## After", "The end."];
  fs.writeFileSync(filePath, text.join("\n\n"), "utf-8");
  await mcp.callTool("tandem_open", { filePath });
  const from = text.slice(0, text.indexOf("The fee is fixed.")).join("\n").length + 1;
  await mcp.callTool("tandem_comment", {
    from,
    to: from + "The fee".length,
    text: "Which fee?",
    textSnapshot: "The fee",
  });
  await openWithMargin(page);
  const bubble = card(page, "Which fee?");
  await expect(bubble).toHaveCount(1, { timeout: 15_000 });
  const fee = page.locator(".tiptap p", { hasText: "The fee is fixed." });
  const heading = page.locator(".tiptap h2", { hasText: "Costs" });
  await expect.poll(() => offset(bubble, fee)).toBeLessThan(12);

  await bubble.locator('[data-testid^="reply-btn-"]').click();
  await bubble.locator('[data-testid^="reply-input-"]').fill("The one for");
  await heading.getByTestId("heading-chevron").click({ force: true });
  await expect(fee).toBeHidden();
  await expect.poll(() => offset(bubble, heading)).toBeLessThan(12);
  await expect(bubble.locator('[data-testid^="reply-input-"]')).toHaveValue("The one for");

  await heading.getByTestId("heading-chevron").click({ force: true });
  await expect(fee).toBeVisible();
  await expect.poll(() => offset(bubble, fee)).toBeLessThan(12);
});

test("a card follows its text when raw Markdown is hidden", async ({ page }) => {
  const filePath = path.join(tmpDir, "raw.md");
  fs.writeFileSync(filePath, "# Title\n\n[^1]: A footnote.\n\nThe end.\n", "utf-8");
  await mcp.callTool("tandem_open", { filePath });
  const found = (await mcp.callTool("tandem_search", { query: "The end" })) as {
    data: { matches: Array<{ from: number; to: number }> };
  };
  const { from, to } = found.data.matches[0];
  await mcp.callTool("tandem_comment", { from, to, text: "Really?", textSnapshot: "The end" });
  await openWithMargin(page);
  const bubble = card(page, "Really?");
  const end = page.locator(".tiptap p", { hasText: "The end." });
  await expect(bubble).toHaveCount(1, { timeout: 15_000 });
  await expect.poll(() => offset(bubble, end)).toBeLessThan(12);
  const before = (await end.boundingBox())?.y ?? 0;

  await openSettingsViaBrandMenu(page);
  await page.getByTestId("settings-modal-tab-editor").click();
  const shown = page.locator("[data-testid='appearance-show-raw-markdown'] input");
  await shown.click();
  await expect(shown).not.toBeChecked();
  await page.keyboard.press("Escape");
  await expect.poll(async () => (await end.boundingBox())?.y ?? before).toBeLessThan(before - 20);
  await expect.poll(() => offset(bubble, end)).toBeLessThan(12);
});

test("select all with the last section collapsed opens the popup by its heading", async ({
  page,
}) => {
  const filePath = path.join(tmpDir, "last.md");
  fs.writeFileSync(filePath, "# Title\n\nIntro.\n\n## Costs\n\nThe fee.\n", "utf-8");
  await mcp.callTool("tandem_open", { filePath });
  await openWithMargin(page);
  const heading = page.locator(".tiptap h2", { hasText: "Costs" });
  await heading.getByTestId("heading-chevron").click({ force: true });
  await expect(page.locator(".tiptap p", { hasText: "The fee." })).toBeHidden();
  await page.locator(".tiptap p", { hasText: "Intro." }).click();
  await page.keyboard.press("ControlOrMeta+a");
  const popup = page.getByTestId("selection-popup");
  await expect(popup).toBeVisible();
  const below = async () => {
    const [a, b] = await Promise.all([popup.boundingBox(), heading.boundingBox()]);
    return a && b ? a.y - (b.y + b.height) : null;
  };
  await expect.poll(below).toBeGreaterThanOrEqual(0);
  await expect.poll(below).toBeLessThan(40);
});
