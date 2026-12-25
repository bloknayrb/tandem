/**
 * A note's front matter survives ordinary editing in a real browser: typing,
 * the clipboard and the caret, which happy-dom doesn't have.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import type { Editor } from "@tiptap/core";
import { cleanupAllOpenDocuments, cleanupFixtureDir, McpTestClient } from "./helpers";

const FM = "---\ntitle: My Note\ntags:\n  - book\n---";

let mcp: McpTestClient;
let tmpDir: string;
let filePath: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-frontmatter-"));
  filePath = path.join(tmpDir, "note.md");
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

async function open(page: Page, text: string): Promise<void> {
  fs.writeFileSync(filePath, text, "utf-8");
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  // Attached, not visible: the first paragraph can be the front matter, hidden behind the list.
  await page.waitForSelector(".tandem-editor p", { state: "attached", timeout: 15_000 });
}

/** The file, once saved. */
async function saved(): Promise<string> {
  await mcp.callTool("tandem_save", {});
  return fs.readFileSync(filePath, "utf-8");
}

/** Waits for the editor to have read the caret: a real key press is never this fast. */
async function caretAt(page: Page, offset: number): Promise<void> {
  const read = () =>
    page
      .locator(".tandem-editor")
      .evaluate((el) => (el as unknown as { editor: Editor }).editor.state.selection.from);
  await expect.poll(read).toBe(1 + offset);
}

const block = (page: Page) => page.locator("[data-markdown-frontmatter]");
const asText = (page: Page) => page.getByTestId("properties-as-text").click();
const field = (page: Page, name: string) =>
  page.locator(`[data-property="${name}"] [data-property-field]`);

test("typing where the caret starts, and after the closing fence, goes to the body", async ({
  page,
}) => {
  await open(page, `${FM}\n\nBody.\n`);
  await asText(page);
  await block(page).click();
  await page.keyboard.press("ControlOrMeta+Home");
  await caretAt(page, 0);
  await page.keyboard.type("First words");
  await expect(block(page)).toHaveText(FM, { useInnerText: true });
  await expect.poll(saved).toBe(`${FM}\n\nFirst words\n\nBody.\n`);

  await block(page).click();
  await page.keyboard.press("ControlOrMeta+Home");
  await caretAt(page, 0);
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await caretAt(page, FM.length);
  await page.keyboard.press("Enter");
  await page.keyboard.type("Next");
  await expect.poll(saved).toBe(`${FM}\n\nNext\n\nFirst words\n\nBody.\n`);
});

test("a line added inside stays inside", async ({ page }) => {
  await open(page, `${FM}\n\nBody.\n`);
  await asText(page);
  await block(page).click();
  await page.keyboard.press("ControlOrMeta+Home");
  await caretAt(page, 0);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await caretAt(page, FM.indexOf("\ntags"));
  await page.keyboard.press("Enter");
  await page.keyboard.type("done: true");
  await expect.poll(saved).toBe(`${FM.replace("Note\n", "Note\ndone: true\n")}\n\nBody.\n`);
});

test("the whole note cut and pasted back keeps its front matter", async ({ page }) => {
  await open(page, `${FM}\n\nBody.\n`);
  await page.locator(".tandem-editor p", { hasText: "Body." }).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+x");
  await expect(block(page)).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+v");
  await expect(block(page)).toHaveText(FM);
  await expect.poll(saved).toBe(`${FM}\n\nBody.\n`);
});

const PROPERTIES = `---
# about this note
title: Old title # keep me
tags: [book]
rating: 4.5
done: false
day: 2026-11-03
nested:
  a:   1
---`;

test("the list edits each value in the file and nothing else", async ({ page }) => {
  await open(page, `${PROPERTIES}\n\nBody.\n`);
  await expect(page.getByTestId("property-row")).toHaveCount(6);
  await expect(block(page)).toHaveCSS("height", "0px");

  await field(page, "title").fill("");
  await field(page, "title").pressSequentially("Yes: new");
  await field(page, "rating").fill("5x");
  await expect(page.getByTestId("property-problem")).toBeVisible();
  await field(page, "tags").click();
  await page.keyboard.type("#systems/flow second,");
  await page.locator('[data-property="tags"]').getByTestId("property-item-remove").first().click();
  await expect(field(page, "rating")).toHaveValue("4.5");
  await field(page, "done").check();
  // A year of five digits, which the browser's own field lets through.
  await field(page, "day").evaluate((el: HTMLInputElement) => {
    el.value = "12026-12-24";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(page.getByTestId("property-problem")).toContainText("has to be a date");
  await field(page, "day").fill("2026-12-24");

  const edited = PROPERTIES.replace("Old title", '"Yes: new"')
    .replace("[book]", "[systems/flow, second]")
    .replace("false", "true")
    .replace("11-03", "12-24");
  await expect.poll(saved).toBe(`${edited}\n\nBody.\n`);

  await page.getByRole("button", { name: "Undo" }).click();
  await expect(field(page, "day")).toHaveValue("2026-11-03");
  await expect(field(page, "done")).toBeChecked();
});

test("dates: cleared from the keyboard, and their seconds kept", async ({ page }) => {
  const dates = "---\nday: 2026-11-03\nsynced: 2026-12-24T09:30:00\nseen: 2026-12-24T14:05\n---";
  await open(page, `${dates}\n\nBody.\n`);
  await field(page, "synced").focus();
  await page.keyboard.type("02");
  await field(page, "seen").focus();
  await page.keyboard.type("02");
  const months = dates.replaceAll("2026-12-24", "2026-02-24");
  await expect.poll(saved).toBe(`${months}\n\nBody.\n`);

  // What the browser can't show in a date field is not taken for a deleted date.
  await field(page, "day").evaluate((el: HTMLInputElement) => {
    el.value = "";
  });
  await field(page, "day").focus();
  await page.keyboard.press("Shift");
  await field(page, "seen").focus();
  await expect(field(page, "day")).toHaveValue("2026-11-03");

  // One part deleted: not a date, and not an empty one either.
  await field(page, "day").focus();
  await page.keyboard.press("Backspace");
  await field(page, "seen").focus();
  await expect(field(page, "day")).toHaveValue("2026-11-03");
  await field(page, "day").focus();
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("Backspace");
    await page.keyboard.press("ArrowRight");
  }
  await expect.poll(saved).toBe(`${months.replace("day: 2026-11-03", "day:")}\n\nBody.\n`);
  await field(page, "seen").focus();
  await expect(field(page, "day")).toHaveValue("");

  // The calendar button is drawn by the browser, which has to know the theme is dark.
  const scheme = () => field(page, "day").evaluate((el) => getComputedStyle(el).colorScheme);
  for (const [theme, expected] of [
    ["light", "normal"],
    ["warm", "normal"],
    ["dark", "dark"],
    ["console", "dark"],
  ]) {
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    expect(await scheme(), theme).toBe(expected);
  }
});

test("names: added with a value, renamed, removed", async ({ page }) => {
  await open(page, `${FM}\n\nBody.\n`);
  await page.getByTestId("property-add").click();
  await page.keyboard.type("status");
  await page.keyboard.press("Enter");
  await expect(field(page, "status")).toBeFocused();
  await page.keyboard.type("in progress");
  // The renamed row's own field is next.
  await page.locator('[data-property="title"]').getByTestId("property-name").fill("name");
  await page.keyboard.press("Tab");
  await expect(field(page, "name")).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.type(" 2");
  await page.locator('[data-property="status"]').getByTestId("property-name").fill("name");
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("property-problem")).toContainText("another property");
  const remove = page.locator('[data-property="tags"]').getByTestId("property-remove");
  await page.locator('[data-property="tags"]').hover();
  await remove.click();
  const next = page.locator('[data-property="status"]').getByTestId("property-remove");
  await expect(next).toBeFocused();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(remove).toHaveCount(1);
  await page.locator('[data-property="tags"]').getByTestId("property-item-remove").click();
  await expect(page.getByTestId("property-item")).toHaveCount(0);
  // Ctrl+Z on a German keyboard, where Z is the key that is Y elsewhere.
  await page.evaluate(() => {
    const init = { key: "z", code: "KeyY", ctrlKey: true, bubbles: true, cancelable: true };
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", init));
  });
  await expect(page.getByTestId("property-item")).toHaveCount(1);
  await page.locator('[data-property="tags"]').hover();
  await remove.click();
  await expect.poll(saved).toBe("---\nname: My Note 2\nstatus: in progress\n---\n\nBody.\n");
});

test("the caret stays out of the hidden source", async ({ page }) => {
  await open(page, `${FM}\n\nBody.\n`);
  await expect(page.getByTestId("property-row")).toHaveCount(2);
  // Where the caret is when a note opens.
  await page.locator(".tandem-editor").focus();
  await page.keyboard.type("First. ");
  await page.keyboard.press("Home");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ControlOrMeta+Home");
  await page.keyboard.type("Top. ");
  await page.keyboard.press("Shift+ControlOrMeta+Home");
  await page.keyboard.press("Delete");
  await expect.poll(saved).toBe(`${FM}\n\nFirst. Body.\n`);
});

test("a note that is only properties can be written in", async ({ page }) => {
  await open(page, `${FM}\n`);
  await expect(page.getByTestId("property-row")).toHaveCount(2);
  await page.locator(".tandem-editor").focus();
  await page.keyboard.press("ControlOrMeta+Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("Hello");
  await expect.poll(saved).toBe(`${FM}\n\nHello\n`);
  // Emptied again, then text that comes without a key press.
  for (let i = 0; i < 7; i++) await page.keyboard.press("Backspace");
  await page.keyboard.insertText("Dictated");
  await expect.poll(saved).toBe(`${FM}\n\nDictated\n`);
});

test("a note without properties gets them from the slash menu", async ({ page }) => {
  await open(page, "Body.\n");
  await expect(page.getByTestId("properties-panel")).toHaveCount(0);
  await page.locator(".tandem-editor p").click();
  await page.keyboard.press("End");
  await caretAt(page, "Body.".length);
  await page.keyboard.press("Enter");
  await page.keyboard.type("/property");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("property-add-name")).toBeFocused();
  await page.keyboard.type("tags");
  await page.keyboard.press("Enter");
  await expect(field(page, "tags")).toBeFocused();
  await page.keyboard.type("book ");
  await expect.poll(saved).toBe("---\ntags:\n  - book\n---\n\nBody.\n\n");
  await page.getByTestId("property-remove").click();
  await expect(page.getByTestId("properties-panel")).toHaveCount(0);
  await expect.poll(saved).toBe("Body.\n\n");
});

test("what the list can't show, and what is found in it, is shown as text", async ({ page }) => {
  await open(page, "---\na: b: c\n---\n\nBody.\n");
  await expect(page.getByTestId("properties-why-text")).toBeVisible();
  await expect(block(page)).toContainText("a: b: c");

  // Another file: rewriting the open one races its reload from disk, and it stays text on reload.
  filePath = path.join(tmpDir, "other.md");
  await open(page, `${FM}\n\nBody.\n`);
  await expect(page.getByTestId("property-row")).toHaveCount(2);
  await page.locator(".tandem-editor p", { hasText: "Body." }).click();
  await page.keyboard.press("ControlOrMeta+f");
  await page.keyboard.type("My Note");
  await expect(page.locator(".tandem-find-active")).toBeVisible();
});
