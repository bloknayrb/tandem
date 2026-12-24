import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  ownsItsPixels,
  selectTextStable,
  setRailVisible,
  switchToAnnotationsTab,
} from "./helpers";

/**
 * #1370: the right-click menus Tandem draws itself. They exist only in the
 * desktop app, so this stands in for its shell: the menu commands answer with
 * what Rust returns (the editor's from the fixture a Rust test holds to it),
 * and every other command is refused.
 */

const EDITOR_ITEMS = JSON.parse(
  readFileSync(path.join(import.meta.dirname, "../fixtures/editor-context-menu.json"), "utf8"),
);
const TAB_ITEMS = [
  { type: "item", id: "ctx:tab:close", label: "Close", enabled: true },
  { type: "item", id: "ctx:tab:rename", label: "Rename", enabled: true },
];
const CARD_ITEMS = [
  { type: "item", id: "ctx:annotation:dismiss", label: "Dismiss", enabled: true },
  { type: "item", id: "ctx:annotation:reply", label: "Reply…", enabled: true },
];

let mcp: McpTestClient;
let tmpDir: string;

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

test.beforeEach(async ({ page }) => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir("sample.md");
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.addInitScript(
    (items) => {
      Object.defineProperty(navigator, "platform", { get: () => "Win32" });
      Object.assign(window, {
        __TAURI_INTERNALS__: {
          transformCallback: () => 0,
          metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
          invoke: async (command: string) => {
            if (command in items) return items[command];
            throw new Error(`${command} is not available in this test`);
          },
        },
      });
    },
    {
      context_menu_items: EDITOR_ITEMS,
      tab_context_menu_items: TAB_ITEMS,
      annotation_context_menu_items: CARD_ITEMS,
    } as Record<string, unknown>,
  );
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

const editor = (page: Page) => page.locator(".tandem-editor");
const menu = (page: Page) => page.getByTestId("context-menu");
const item = (page: Page, name: string) => page.getByRole("menuitem", { name, exact: true });

async function boot(page: Page): Promise<void> {
  await page.goto("/");
  await expect(editor(page)).toContainText("first paragraph", { timeout: 15_000 });
}

test("highlights, copies, pastes and undoes from the editor's menu", async ({ page }) => {
  await boot(page);
  const heading = editor(page).locator("h1");
  await selectTextStable(heading);

  await heading.click({ button: "right" });
  await item(page, "Copy").click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toContain("Test Document");

  // Pasting brings the heading back as a heading: the HTML half came too.
  await editor(page).locator("p").last().click();
  // The editor reads a moved caret a moment later; a key sent at once, as only a
  // test does, still acts on the old one.
  await page.waitForTimeout(200);
  await page.keyboard.press("End");
  await page.waitForTimeout(200);
  await page.keyboard.press("Enter");
  await expect(editor(page).locator("p")).toHaveCount(4);
  await editor(page).locator("p").last().click({ button: "right" });
  await item(page, "Paste").click();
  await expect(editor(page).locator("h1")).toHaveCount(2);

  await editor(page).locator("p").first().click({ button: "right" });
  await item(page, "Undo").click();
  await expect(editor(page).locator("h1")).toHaveCount(1);

  await selectTextStable(heading);
  await heading.click({ button: "right" });
  await item(page, "Highlight").hover();
  await item(page, "Green").click();
  await expect(menu(page)).toHaveCount(0);
  await expect(heading.locator("[data-annotation-id]").first()).toContainText("Test Document");
});

test("the tab menu opens over the title bar, and Rename keeps its box", async ({ page }) => {
  await boot(page);
  const tab = page.locator("[data-testid^='tab-'][role='tab']").first();
  await tab.click({ button: "right" });
  expect(await ownsItsPixels(item(page, "Close"))).toBe(true);
  await item(page, "Rename").click();
  const box = page.locator("input:focus");
  await expect(box).toHaveValue(/sample/);
  await page.waitForTimeout(300);
  await expect(box).toHaveCount(1);
});

test("stays inside the window, and Escape returns to the text", async ({ page }) => {
  await boot(page);
  const size = page.viewportSize();
  if (!size) throw new Error("no viewport");
  await page.setViewportSize({ width: size.width, height: 320 });
  const area = await editor(page).locator("p").first().boundingBox();
  if (!area) throw new Error("no paragraph");
  await editor(page).locator("p").first().click({ button: "right" });
  const box = await menu(page).boundingBox();
  expect(box && box.y >= 0 && box.y + box.height <= 320).toBe(true);
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await expect(editor(page)).toBeFocused();
});

for (const opener of ["dot", "hover"] as const) {
  test(`Reply… opens in a card shown by ${opener}, with the panel still there`, async ({
    page,
  }) => {
    await mcp.callTool("tandem_comment", { from: 2, to: 6, text: "First word" });
    await page.setViewportSize({ width: 750, height: 900 });
    await page.addInitScript((hover) => {
      const saved = JSON.parse(localStorage.getItem("tandem:settings") ?? "{}");
      const settings = { ...saved, railHoverReveal: hover, marginView: true };
      localStorage.setItem("tandem:settings", JSON.stringify(settings));
    }, opener === "hover");
    await boot(page);
    await switchToAnnotationsTab(page);
    await setRailVisible(page, "right", false);
    const panel = page.getByTestId("rail-float-right");
    if (opener === "hover") {
      await page.locator(".rail-shell-right").hover();
    } else {
      await page.locator("[data-density='stub']").first().click();
    }
    await expect(panel).toHaveCount(1);
    const card = panel.locator("[data-testid^='annotation-card-']").first();

    // Escape takes the menu only.
    await card.click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);
    await expect(panel).toHaveCount(1);

    await card.click({ button: "right" });
    await item(page, "Reply…").click();
    const box = panel.locator("[data-testid^='reply-input-']");
    await expect(box).toBeFocused();
    // Longer than the hover-float's leave delay.
    await page.mouse.move(100, 500);
    await page.waitForTimeout(500);
    await expect(box).toBeFocused();
    await expect(panel).toHaveCount(1);
  });
}

test("Escape lets go of a rail that is only out for the pointer", async ({ page }) => {
  await mcp.callTool("tandem_comment", { from: 2, to: 6, text: "A remark" });
  await page.goto("/");
  await setRailVisible(page, "right", true);
  await switchToAnnotationsTab(page);
  await editor(page).locator("p").first().click();
  await setRailVisible(page, "right", false);
  const shell = page.locator(".rail-shell").last();
  const box = await shell.boundingBox();
  if (!box) throw new Error("the right rail has no box");
  await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2);
  const float = page.getByTestId("rail-float-right");
  await expect(float).toBeVisible();
  await page.locator("[data-testid^='annotation-card-']").first().click({ button: "right" });
  await expect(menu(page)).toBeVisible();
  // Held while the menu is open, although the pointer has left it.
  await page.mouse.move(500, 400);
  await page.waitForTimeout(500);
  await expect(float).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(float).toHaveCount(0);
});
