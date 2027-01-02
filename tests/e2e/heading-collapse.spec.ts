import { expect, type Page, test } from "@playwright/test";
import type { Editor } from "@tiptap/core";
import fs from "fs";
import path from "path";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
} from "./helpers";

let mcp: McpTestClient;
let tmpDir: string;

/** Write a fixture with an h3 nested inside an h2 section, then a sibling h2. */
function fsWriteNested(filePath: string): void {
  fs.writeFileSync(
    filePath,
    [
      "# Title",
      "",
      "## Parent",
      "",
      "Parent intro paragraph.",
      "",
      "### Child",
      "",
      "Child paragraph content.",
      "",
      "## Sibling",
      "",
      "Sibling section content.",
      "",
    ].join("\n"),
  );
}

/** The text of each block as the document holds it: a fold arrow in it would show. */
const blockTexts = (page: Page) =>
  page.evaluate(() => {
    const dom = document.querySelector(".ProseMirror") as unknown as { editor: Editor };
    return dom.editor.state.doc.children.map((block) => block.textContent);
  });
const caretOffset = (page: Page) => page.evaluate(() => window.getSelection()?.anchorOffset);

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir("heading-collapse.md");
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

test("clicking chevron collapses heading section and persists across reload", async ({ page }) => {
  const filePath = path.join(tmpDir, "heading-collapse.md");
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");

  // Wait for the editor and its headings to render.
  const editor = page.locator(".tandem-editor");
  await expect(editor).toBeVisible({ timeout: 10_000 });
  await expect(editor.locator("h2", { hasText: "First Section" })).toBeVisible();
  await expect(editor.locator("h2", { hasText: "Second Section" })).toBeVisible();

  // Paragraphs immediately following First Section are visible to start.
  const firstSectionContent = editor.locator("p", { hasText: "Content under first section." });
  await expect(firstSectionContent).toBeVisible();

  // Force the first-section chevron to render (CSS opacity 0 until hover/focus
  // hides it from default visibility). The button still exists in the DOM and
  // is clickable.
  const firstChevron = editor
    .locator("h2", { hasText: "First Section" })
    .locator("[data-testid='heading-chevron']");
  await expect(firstChevron).toHaveCount(1);

  // force: true bypasses the auto-actionability checks (opacity:0 makes it
  // "invisible" to Playwright by default).
  await firstChevron.click({ force: true });

  // The First Section's content paragraph should now be hidden (display: none
  // node decoration on the sibling paragraph).
  await expect(firstSectionContent).toBeHidden();

  // Second Section heading and its content should remain visible.
  await expect(editor.locator("h2", { hasText: "Second Section" })).toBeVisible();
  await expect(editor.locator("p", { hasText: "Content under second section." })).toBeVisible();

  // Chevron is now in collapsed state (data attribute flipped + always-visible).
  await expect(firstChevron).toHaveAttribute("data-collapsed", "true");

  // -- Persistence: reload the page and verify the collapse survives --------
  await page.reload();
  await expect(editor).toBeVisible({ timeout: 10_000 });

  const reloadedFirstSection = editor.locator("p", { hasText: "Content under first section." });
  // After reload, the localStorage rehydration should re-apply the collapse.
  await expect(reloadedFirstSection).toBeHidden();

  // Click chevron again to expand and verify toggling works.
  const reloadedChevron = editor
    .locator("h2", { hasText: "First Section" })
    .locator("[data-testid='heading-chevron']");
  await reloadedChevron.click({ force: true });
  await expect(reloadedFirstSection).toBeVisible();
  await expect(reloadedChevron).toHaveAttribute("data-collapsed", "false");
});

test("editing a collapsed heading's text keeps the section collapsed (#815 HIGH)", async ({
  page,
}) => {
  const filePath = path.join(tmpDir, "heading-collapse.md");
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");

  const editor = page.locator(".tandem-editor");
  await expect(editor).toBeVisible({ timeout: 10_000 });
  const firstHeading = editor.locator("h2", { hasText: "First Section" });
  await expect(firstHeading).toBeVisible();

  const firstSectionContent = editor.locator("p", { hasText: "Content under first section." });
  await expect(firstSectionContent).toBeVisible();

  // Collapse the First Section.
  const firstChevron = firstHeading.locator("[data-testid='heading-chevron']");
  await firstChevron.click({ force: true });
  await expect(firstSectionContent).toBeHidden();

  // Edit the heading text: click at the end of the heading and type. This
  // re-hashes the heading. The OLD behavior wiped persistence + re-expanded;
  // the fix migrates the collapsed entry to the new hash so it stays collapsed.
  await firstHeading.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Renamed");

  // Heading text updated...
  await expect(editor.locator("h2", { hasText: "First Section Renamed" })).toBeVisible();
  // ...and the section is STILL collapsed (content paragraph remains hidden).
  await expect(firstSectionContent).toBeHidden();

  // The chevron on the renamed heading reports collapsed state.
  const renamedChevron = editor
    .locator("h2", { hasText: "First Section Renamed" })
    .locator("[data-testid='heading-chevron']");
  await expect(renamedChevron).toHaveAttribute("data-collapsed", "true");
});

test("collapse survives a force:true reload (Y.Doc swap in place)", async ({ page }) => {
  const filePath = path.join(tmpDir, "heading-collapse.md");
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");

  const editor = page.locator(".tandem-editor");
  await expect(editor).toBeVisible({ timeout: 10_000 });
  await expect(editor.locator("h2", { hasText: "Second Section" })).toBeVisible();

  const secondSectionContent = editor.locator("p", { hasText: "Content under second section." });
  await expect(secondSectionContent).toBeVisible();

  // Collapse Second Section.
  const secondChevron = editor
    .locator("h2", { hasText: "Second Section" })
    .locator("[data-testid='heading-chevron']");
  await secondChevron.click({ force: true });
  await expect(secondSectionContent).toBeHidden();

  // force:true clears + repopulates the Y.Doc IN PLACE (no page reload). The
  // plugin's rehydrate guard exists precisely for this content re-arrival path.
  await mcp.callTool("tandem_open", { filePath, force: true });

  // After the in-place swap, the section should re-collapse from localStorage.
  await expect(secondSectionContent).toBeHidden();
  await expect(
    editor.locator("h2", { hasText: "Second Section" }).locator("[data-testid='heading-chevron']"),
  ).toHaveAttribute("data-collapsed", "true");
});

test("collapsing an h2 hides an intervening h3 (nested-level collapse)", async ({ page }) => {
  // A dedicated fixture with an h3 nested inside an h2 section.
  const nestedPath = path.join(tmpDir, "nested.md");
  fsWriteNested(nestedPath);
  await mcp.callTool("tandem_open", { filePath: nestedPath });
  await page.goto("/");

  const editor = page.locator(".tandem-editor");
  await expect(editor).toBeVisible({ timeout: 10_000 });
  await expect(editor.locator("h2", { hasText: "Parent" })).toBeVisible();
  await expect(editor.locator("h3", { hasText: "Child" })).toBeVisible();

  const childSubheading = editor.locator("h3", { hasText: "Child" });
  const afterParent = editor.locator("h2", { hasText: "Sibling" });
  await expect(afterParent).toBeVisible();

  // Collapse the Parent (h2). Everything up to the next same-or-higher heading
  // (the h2 "Sibling") should hide — including the intervening h3 "Child".
  const parentChevron = editor
    .locator("h2", { hasText: "Parent" })
    .locator("[data-testid='heading-chevron']");
  await parentChevron.click({ force: true });

  await expect(childSubheading).toBeHidden();
  // The next same-level heading stays visible.
  await expect(afterParent).toBeVisible();
});

test("jumping from the outline to a heading inside a collapsed section opens the section", async ({
  page,
}) => {
  // The heading had no box while its section was collapsed, so the jump
  // measured nothing and scrolled to the top with the section still shut.
  const nestedPath = path.join(tmpDir, "nested.md");
  fsWriteNested(nestedPath);
  await mcp.callTool("tandem_open", { filePath: nestedPath });
  await page.goto("/");

  const editor = page.locator(".tandem-editor");
  await expect(editor).toBeVisible({ timeout: 10_000 });
  const child = editor.locator("h3", { hasText: "Child" });
  await expect(child).toBeVisible();

  const parentChevron = editor
    .locator("h2", { hasText: "Parent" })
    .locator("[data-testid='heading-chevron']");
  await parentChevron.click({ force: true });
  await expect(child).toBeHidden();

  // The outline rail is closed by default; its shortcut pins it open.
  await page.keyboard.press("Alt+Shift+ArrowLeft");
  await page.locator("[data-testid='outline-panel'] .outline-item", { hasText: "Child" }).click();

  await expect(child).toBeVisible();
  await expect(child).toBeInViewport();
  await expect(parentChevron).toHaveAttribute("data-collapsed", "false");
  await expect(editor.locator("p", { hasText: "Child paragraph content." })).toBeVisible();
});

test("revealing a comment that runs from a collapsed heading into its section opens the section", async ({
  page,
}) => {
  // The range starts in drawn text (the heading itself), so expanding around its
  // start alone left the rest of the commented text hidden.
  const nestedPath = path.join(tmpDir, "nested.md");
  fsWriteNested(nestedPath);
  await mcp.callTool("tandem_open", { filePath: nestedPath });
  const { data } = (await mcp.callTool("tandem_getTextContent", {})) as { data: { text: string } };
  // After the "## " prefix, which a comment may not start inside.
  const from = data.text.indexOf("Parent\n");
  const to = data.text.indexOf("intro") + "intro".length;
  expect(from).toBeGreaterThan(0);
  expect(to).toBeGreaterThan(from);
  await mcp.callTool("tandem_comment", { from, to, text: "Spans the heading and its first line" });
  await page.goto("/");

  const editor = page.locator(".tandem-editor");
  await expect(editor).toBeVisible({ timeout: 10_000 });
  const intro = editor.locator("p", { hasText: "Parent intro paragraph." });
  await expect(intro).toBeVisible();

  const parentChevron = editor
    .locator("h2", { hasText: "Parent" })
    .locator("[data-testid='heading-chevron']");
  await parentChevron.click({ force: true });
  await expect(intro).toBeHidden();

  // The comment's card sits in the margin beside the heading, which is still drawn.
  await page.getByText("Spans the heading and its first line").first().click();

  await expect(intro).toBeVisible();
  await expect(parentChevron).toHaveAttribute("data-collapsed", "false");
});

for (const [key, after] of [
  ["Backspace", ["Intro.Head", "Body."]],
  ["Delete", ["Intro.", "ead", "Body."]],
  ["Enter", ["Intro.", "", "Head", "Body."]],
] as const) {
  test(`${key} right after Home acts at the start of a heading, and not where the caret was`, async ({
    page,
  }) => {
    const filePath = path.join(tmpDir, "home.md");
    fs.writeFileSync(filePath, "Intro.\n\n## Head\n\nBody.\n");
    await mcp.callTool("tandem_open", { filePath });
    await page.goto("/");
    await page.locator(".tiptap h2").click({ timeout: 10_000 });
    await page.keyboard.press("End");
    // The caret the keys below must not act on has arrived.
    await expect.poll(() => caretOffset(page)).toBe("Head".length);
    await page.waitForTimeout(100);
    // Sent together: the browser reports a moved caret up to a frame later.
    await Promise.all([page.keyboard.press("Home"), page.keyboard.press(key)]);
    await expect.poll(() => blockTexts(page)).toEqual(after);
  });
}
