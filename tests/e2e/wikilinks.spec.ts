/**
 * `[[links]]` in a Markdown document: drawn over their source, followed to the
 * note they name, edited as source, and saved as written. A real browser is the
 * point: whether a press on one still makes a click depends on when the editor
 * draws it again.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { cleanupAllOpenDocuments, cleanupFixtureDir, McpTestClient } from "./helpers";

const DOC = `# Home

The caret rests here.

See [[Plan]], [[Diary/Monday|what happened]], and [[Twin]].

- [[Nowhere]] and **[[Plan|bold]]**
- ![[picture.png]] and \`[[Plan]]\`

An [ordinary link](../Diary/Monday.md).
`;

let mcp: McpTestClient;
let vault: string;
const at = (...p: string[]) => path.join(vault, ...p);

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  vault = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-wikilinks-"));
  for (const d of [".obsidian", "Notes", "Diary", "Old"]) fs.mkdirSync(at(d));
  fs.writeFileSync(at("Notes", "Home.md"), DOC);
  fs.writeFileSync(at("Plan.md"), "The plan itself.\n");
  fs.writeFileSync(at("Diary", "Monday.md"), "It rained.\n");
  fs.writeFileSync(at("Diary", "Twin.md"), "The newer twin.\n");
  fs.writeFileSync(at("Old", "Twin.md"), "The older twin.\n");
  await mcp.callTool("tandem_open", { filePath: at("Notes", "Home.md") });
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(vault);
});

const editor = (page: Page) => page.locator(".tandem-editor");
const link = (page: Page, text: string) =>
  page.getByTestId("wikilink").getByText(text, { exact: true });
const source = (page: Page) => page.locator(".wikilink-source");

async function openEditor(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.getByTestId("wikilink")).toHaveCount(5, { timeout: 15_000 });
}

/** The caret just inside `[[Plan]]`, by the keys. */
async function caretIntoPlan(page: Page): Promise<void> {
  await page.getByText("The caret rests here.").click();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Home");
  for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowRight");
  await expect(source(page)).toHaveText("[[Plan]]");
}

for (const delay of [0, 120]) {
  test(`a click held ${delay} ms opens the note and leaves the caret where it was`, async ({
    page,
  }) => {
    await openEditor(page);
    await page.getByText("The caret rests here.").click();
    await page.keyboard.press("Home");
    await link(page, "what happened").click({ delay });
    await expect(editor(page)).toContainText("It rained.");
    await page.getByRole("tab", { name: /Home\.md/ }).click();
    await expect(editor(page)).toContainText("The caret rests here.");
    await expect(source(page)).toHaveCount(0);
  });
}

test("asks which note when two have the name, and says so when none has", async ({ page }) => {
  await openEditor(page);
  await link(page, "Twin").click();
  const choice = page.getByTestId("note-choice-modal");
  const items = choice.getByTestId("note-choice-item");
  await expect(items).toHaveCount(2);
  // The one Enter takes is marked, though a click opened the window.
  const border = (n: number) => items.nth(n).evaluate((b) => getComputedStyle(b).borderTopColor);
  await expect.poll(async () => (await border(0)) !== (await border(1))).toBe(true);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(choice).toHaveCount(0);
  await expect(editor(page)).toContainText("The older twin.");
  await page.getByRole("tab", { name: /Home\.md/ }).click();
  await link(page, "Nowhere").click();
  await expect(page.getByText(/There is no note called “Nowhere” in/).first()).toBeVisible();
});

test("the keys show the source to edit, and Ctrl+click or Alt+Enter follows it", async ({
  page,
}) => {
  await openEditor(page);
  await caretIntoPlan(page);
  await page.keyboard.type("X");
  await expect(page.locator(".wikilink-source").filter({ hasText: "X" })).toHaveCount(1);
  await page.keyboard.press("Backspace");
  // Shown as source, a plain click is for editing.
  await source(page).click();
  await expect(source(page)).toHaveText("[[Plan]]");
  await source(page).click({ modifiers: ["ControlOrMeta"] });
  await expect(editor(page)).toContainText("The plan itself.");
  await page.getByRole("tab", { name: /Home\.md/ }).click();
  await caretIntoPlan(page);
  await page.keyboard.press("Alt+Enter");
  await expect(editor(page)).toContainText("The plan itself.");
});

test("keys pressed right after a click move the caret from where they left it", async ({
  page,
}) => {
  await openEditor(page);
  // The press ends a moment after the click, and draws the editor again: in about
  // one round of four that put the caret back.
  for (let i = 0; i < 12; i++) await caretIntoPlan(page);
});

test("Alt+Enter follows an ordinary link too", async ({ page }) => {
  await openEditor(page);
  await page.getByText("An ordinary link").click({ position: { x: 2, y: 8 } });
  await page.keyboard.press("Home");
  for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Alt+Enter");
  await expect(editor(page)).toContainText("It rained.");
});

test("a found word in a link is written in the text's own color, to read on the match's", async ({
  page,
}) => {
  await openEditor(page);
  const color = (el: Element) => getComputedStyle(el).color;
  const plain = await page.getByText("The caret rests here.").evaluate(color);
  expect(await link(page, "what happened").evaluate(color)).not.toBe(plain);
  await page.keyboard.press("ControlOrMeta+f");
  await page.getByTestId("find-input").fill("what happened");
  const found = page.locator(".wikilink.tandem-find-active");
  await expect(found).toHaveText("what happened");
  expect(await found.evaluate(color)).toBe(plain);
});

test("leaves embeds and code as text, and the file as it was", async ({ page }) => {
  await openEditor(page);
  await expect(editor(page)).toContainText("![[picture.png]] and [[Plan]]");
  // The brackets take no room.
  const hidden = page.locator(".wikilink-hide").first();
  expect((await hidden.boundingBox())?.width ?? 0).toBeLessThan(1);
  await page.getByText("The caret rests here.").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Now.");
  await expect(editor(page)).toContainText("rests here. Now.");
  await mcp.callTool("tandem_save", {});
  expect(fs.readFileSync(at("Notes", "Home.md"), "utf-8")).toBe(
    DOC.replace("rests here.", "rests here. Now."),
  );
});
