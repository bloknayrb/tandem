import { expect, type Page, test } from "@playwright/test";
import fs from "fs";
import path from "path";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  openSettingsViaBrandMenu,
} from "./helpers";

/**
 * The undo history belongs to the document, not to the editor on screen: a tab
 * switch, the source view and the smart typography setting each make a new editor.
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

const paragraphs = (page: Page) => page.locator(".tiptap > p");

const toTab = (page: Page, name: RegExp) => page.getByRole("tab", { name }).click();

/** Two tabs, with the second one shown. Answers the second one's path and id. */
async function openTwo(page: Page, name = "first.md") {
  const paths = [
    ["other.md", "The other file."],
    [name, "One two three."],
  ].map(([file, text]) => {
    const filePath = path.join(tmpDir, file);
    fs.writeFileSync(filePath, text);
    return filePath;
  });
  let documentId = "";
  for (const filePath of paths) {
    const opened = await mcp.callTool("tandem_open", { filePath });
    ({ documentId } = (opened as { data: { documentId: string } }).data);
  }
  await page.goto("/");
  await expect(paragraphs(page)).toHaveText(["One two three."], { timeout: 10_000 });
  return { filePath: paths[1], documentId };
}

async function type(page: Page, text: string) {
  await paragraphs(page).first().click();
  await page.keyboard.press("End");
  await page.keyboard.type(text);
}

async function awayAndBack(page: Page, meanwhile: () => Promise<void> = async () => {}) {
  await toTab(page, /other\.md/);
  await expect(paragraphs(page)).toHaveText(["The other file."]);
  await meanwhile();
  await toTab(page, /first\./);
}

const undo = (page: Page) => page.keyboard.press("ControlOrMeta+z");

for (const name of ["first.md", "first.txt"]) {
  test(`Ctrl+Z after a tab switch undoes the typing (${name})`, async ({ page }) => {
    await openTwo(page, name);
    await type(page, " Four.");
    await expect(paragraphs(page)).toHaveText(["One two three. Four."]);
    await awayAndBack(page);
    await expect(paragraphs(page)).toHaveText(["One two three. Four."]);
    await paragraphs(page).first().click();
    await undo(page);
    await expect(paragraphs(page)).toHaveText(["One two three."]);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(paragraphs(page)).toHaveText(["One two three. Four."]);
  });
}

test("so does Ctrl+Z after the source view, and after smart typography is switched on", async ({
  page,
}) => {
  await openTwo(page);
  await type(page, " Four.");
  await page.getByTestId("formatbar-source-toggle").click();
  await expect(page.getByTestId("source-view-textarea")).toHaveValue(/Four\./);
  await page.getByTestId("source-view-exit-btn").click();
  await type(page, " Five.");
  await expect(paragraphs(page)).toHaveText(["One two three. Four. Five."]);

  await openSettingsViaBrandMenu(page);
  await page.getByTestId("settings-modal-tab-editor").click();
  await page.locator("[data-testid='editor-smart-typography'] input").check();
  await page.getByTestId("settings-modal-close-btn").click();
  await expect(page.getByTestId("editor-smart-typography")).toBeHidden();

  await paragraphs(page).first().click();
  await undo(page);
  await expect(paragraphs(page)).toHaveText(["One two three. Four."]);
  await undo(page);
  await expect(paragraphs(page)).toHaveText(["One two three."]);
});

test("Ctrl+Z brings no old text into a file that changed while another tab was open", async ({
  page,
}) => {
  const { filePath, documentId } = await openTwo(page);
  await type(page, " Four.");
  // Saved, or the change below is a conflict and replaces nothing.
  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(() => fs.readFileSync(filePath, "utf8")).toContain("Four");
  await awayAndBack(page, async () => {
    fs.writeFileSync(filePath, "New words.\n");
    await expect
      .poll(async () => JSON.stringify(await mcp.callTool("tandem_getTextContent", { documentId })))
      .toContain("New words");
  });
  await expect(paragraphs(page)).toHaveText(["New words."]);
  await paragraphs(page).first().click();
  await undo(page);
  await expect(paragraphs(page)).toHaveText(["New words."]);
  // The editor has the keys, and its history goes on from here.
  await type(page, "!");
  await expect(paragraphs(page)).toHaveText(["New words.!"]);
  await undo(page);
  await expect(paragraphs(page)).toHaveText(["New words."]);
});
