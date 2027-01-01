import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  EDITOR_CONTEXT_MENU_ITEMS,
  McpTestClient,
  nextFrames,
  standInForDesktopShell,
} from "./helpers";

/**
 * The selection popup stands above the right-click menu, as Word's small toolbar does,
 * and it is always the same one popup (Bryan 2026-12-31). Like
 * `themed-context-menu.spec.ts`, this stands in for the desktop shell.
 *
 * A long press here is the events of one, in both orders: Windows sends `contextmenu`
 * after the finger lifts, the others before. `long-press.spec.ts` has the browser's own.
 */

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async ({ page }) => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir("sample.md");
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.addInitScript(() => {
    Object.assign(window, { mostPopups: 0 });
    new MutationObserver(() => {
      const now = document.querySelectorAll("[data-testid='selection-popup']").length;
      const w = window as unknown as { mostPopups: number };
      w.mostPopups = Math.max(w.mostPopups, now);
    }).observe(document, { childList: true, subtree: true });
  });
});

test.afterEach(async ({ page }) => {
  const most = await page.evaluate(() => (window as unknown as { mostPopups: number }).mostPopups);
  expect(most, "more than one selection popup at a time").toBeLessThanOrEqual(1);
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

const editor = (page: Page) => page.locator(".tandem-editor");
const menu = (page: Page) => page.getByTestId("context-menu");
const popup = (page: Page) => page.getByTestId("selection-popup");
const annotateRow = (page: Page) => page.getByTestId("popup-annotate-row");
const firstParagraph = (page: Page) => editor(page).locator("p").first();

async function boot(
  page: Page,
  { desktop = true, items = EDITOR_CONTEXT_MENU_ITEMS as unknown[] } = {},
): Promise<void> {
  if (desktop) {
    await standInForDesktopShell(page, { context_menu_items: items });
  }
  await page.goto("/");
  await expect(editor(page)).toContainText("first paragraph", { timeout: 15_000 });
}

async function box(of: Locator) {
  const found = await of.boundingBox();
  if (!found) throw new Error("not on screen");
  return { ...found, right: found.x + found.width, bottom: found.y + found.height };
}

/** The middle of the word "first", and the word's own box. */
async function word(page: Page) {
  const rect = await firstParagraph(page).evaluate((p) => {
    // A selection splits the text, so look for the piece that has the word.
    const texts = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    let text = texts.nextNode() as Text | null;
    while (text && !text.data.includes("first")) text = texts.nextNode() as Text | null;
    if (!text) throw new Error("the word is gone");
    const from = text.data.indexOf("first");
    const range = document.createRange();
    range.setStart(text, from);
    range.setEnd(text, from + "first".length);
    const { left, right, top, bottom } = range.getBoundingClientRect();
    return { left, right, top, bottom };
  });
  return { ...rect, x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 };
}

async function selectWord(page: Page) {
  const at = await word(page);
  await page.mouse.dblclick(at.x, at.y);
  await expect(popup(page)).toBeVisible();
  return at;
}

/** Popup over the menu, neither over the other nor over the word. */
async function expectPair(page: Page) {
  await expect(menu(page)).toBeVisible();
  await expect(popup(page)).toHaveCount(1);
  const above = await box(popup(page));
  const below = await box(menu(page));
  const at = await word(page);
  expect(above.bottom).toBeLessThan(below.y);
  for (const surface of [above, below]) {
    const clear =
      surface.bottom <= at.top ||
      surface.y >= at.bottom ||
      surface.x >= at.right ||
      surface.right <= at.left;
    expect(clear, "covers the word").toBe(true);
  }
  await expect(popup(page)).toHaveCSS("opacity", "1");
  return { above, below, at };
}

test("a right-click moves the popup that is already open above the menu", async ({ page }) => {
  await boot(page);
  const at = await selectWord(page);
  await popup(page).evaluate((el) => (el.dataset.mark = "same one"));
  await page.mouse.click(at.x, at.y, { button: "right" });
  const pair = await expectPair(page);
  await expect(popup(page)).toHaveAttribute("data-mark", "same one");
  expect(Math.abs(pair.above.x - pair.below.x)).toBeLessThan(2);
  await expect(annotateRow(page)).toBeVisible();

  // The mouse goes down the menu, which would fade a popup on its own.
  await page.mouse.move(pair.below.x + 40, pair.below.bottom - 12, { steps: 4 });
  await expect(popup(page)).toHaveCSS("opacity", "1");

  // Escape takes the menu, and the popup stays where it is; the next takes the popup.
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await nextFrames(page);
  expect((await box(popup(page))).y).toBeCloseTo(pair.above.y, 0);
  await page.keyboard.press("Escape");
  await expect(popup(page)).toHaveCount(0);
});

for (const order of ["pointerup first", "contextmenu first"] as const) {
  test(`a long press opens the two as a pair, finger-sized (${order})`, async ({ page }) => {
    await boot(page);
    const at = await word(page);
    await page.evaluate(
      ([x, y, menuLast]) => {
        const target = document.elementFromPoint(x, y);
        const fire = (type: string) =>
          target?.dispatchEvent(
            new PointerEvent(type, {
              bubbles: true,
              cancelable: true,
              clientX: x,
              clientY: y,
              isPrimary: true,
              pointerType: "touch",
            }),
          );
        fire("pointerdown");
        // The browser selects the word itself while the finger is down.
        const text = target?.firstChild as Text;
        const from = text.data.indexOf("first");
        (document.querySelector(".tandem-editor") as HTMLElement).focus();
        getSelection()?.setBaseAndExtent(text, from, text, from + 5);
        setTimeout(() => {
          for (const type of menuLast ? ["pointerup", "contextmenu"] : ["contextmenu", "pointerup"])
            fire(type);
        }, 300);
      },
      [at.x, at.y, order === "pointerup first" ? 1 : 0] as const,
    );
    await expectPair(page);
    await expect(annotateRow(page)).toBeVisible();
    await expect(popup(page)).toHaveClass(/is-touch/);
    const row = await box(page.getByRole("menuitem", { name: "Copy", exact: true }));
    expect(row.height).toBeGreaterThanOrEqual(40);
    // Nothing moves once the dwell of the lifted finger has passed.
    const before = await box(popup(page));
    await page.waitForTimeout(300);
    expect(await box(popup(page))).toEqual(before);
  });
}

test("with nothing selected it brings the format row, which can be used", async ({ page }) => {
  await boot(page);
  const at = await word(page);
  await page.mouse.click(at.x, at.y, { button: "right" });
  const { above } = await expectPair(page);
  await expect(page.getByTestId("popup-format-row")).toBeVisible();
  await expect(annotateRow(page)).toHaveCount(0);

  // The key works, the menu goes, and the popup stays for the next key.
  await popup(page)
    .getByRole("button", { name: /^Bullet list/i })
    .click();
  await expect(menu(page)).toHaveCount(0);
  await expect(editor(page).locator("ul")).toHaveCount(1);
  await expect(popup(page)).toHaveCount(1);
  expect((await box(popup(page))).y).toBeCloseTo(above.y, 0);
  await popup(page).getByRole("button", { name: /^Bold/i }).click();
  await expect(popup(page)).toHaveCount(1);
  await page.keyboard.type("x");
  await expect(popup(page)).toHaveCount(0);
  await expect(editor(page).locator("strong")).toHaveText("x");
});

for (const way of ["Escape", "a press elsewhere", "a pick"] as const) {
  test(`with nothing selected it goes with the menu: ${way}`, async ({ page }) => {
    await boot(page);
    const at = await word(page);
    await page.mouse.click(at.x, at.y, { button: "right" });
    await expectPair(page);
    if (way === "Escape") await page.keyboard.press("Escape");
    else if (way === "a pick") await page.getByRole("menuitem", { name: "Undo" }).click();
    else await editor(page).locator("h2").last().click();
    await expect(menu(page)).toHaveCount(0);
    await expect(popup(page)).toHaveCount(0);
  });
}

for (const [name, keys] of [
  ["Delete", ["Delete"]],
  ["typing over it", ["a", "b"]],
] as const) {
  test(`once its selection is gone, the popup is too: ${name}`, async ({ page }) => {
    await boot(page);
    const at = await selectWord(page);
    await page.mouse.click(at.x, at.y, { button: "right" });
    await expectPair(page);
    await popup(page).getByRole("button", { name: /^Bold/i }).click();
    await expect(editor(page).locator("strong")).toHaveText("first");
    await expect(popup(page)).toHaveCount(1);
    for (const key of keys) await page.keyboard.press(key);
    await expect(popup(page)).toHaveCount(0);
  });
}

test("a popup faded by the mouse can be pressed once the menu brings it back", async ({ page }) => {
  await boot(page);
  const at = await selectWord(page);
  await page.mouse.move(at.x + 5, at.y);
  await page.mouse.move(at.x + 400, at.y + 380, { steps: 5 });
  await expect(popup(page)).toHaveClass(/is-proximity-ghost/);
  await page.mouse.move(at.x, at.y);
  await page.mouse.click(at.x, at.y, { button: "right" });
  await expectPair(page);
  await expect(popup(page)).not.toHaveClass(/is-proximity-ghost/);
});

test("a scroll does not take the popup from under the keyboard", async ({ page }) => {
  await boot(page);
  const at = await word(page);
  await page.mouse.click(at.x, at.y, { button: "right" });
  await expectPair(page);
  await page.keyboard.press("Tab");
  const first = popup(page).getByRole("button").first();
  await expect(first).toBeFocused();
  const scroll = () => page.evaluate(() => document.dispatchEvent(new Event("scroll")));
  await scroll();
  await nextFrames(page);
  await expect(first).toBeFocused();

  await editor(page).focus();
  await scroll();
  await expect(popup(page)).toHaveCount(0);
});

test("where the system draws the menu, the popup is whole and over the words", async ({ page }) => {
  await boot(page, { desktop: false });
  const at = await selectWord(page);
  await page.keyboard.press("Escape");
  await expect(popup(page)).toHaveCount(0);
  await page.mouse.dblclick(at.x, at.y);
  await page.mouse.click(at.x, at.y, { button: "right" });
  await expect(popup(page)).toHaveCount(1);
  await expect(menu(page)).toHaveCount(0);
  await expect.poll(async () => (await box(popup(page))).bottom).toBeLessThanOrEqual(at.top);
  const shown = await box(popup(page));
  expect(shown.right).toBeLessThanOrEqual(1280);
  expect(shown.width).toBeGreaterThan(300);

  // Nothing says when that menu closes, so with nothing selected nothing comes.
  await editor(page).locator("h2").last().click();
  await expect(popup(page)).toHaveCount(0);
  await page.mouse.click(at.x, at.y, { button: "right" });
  await page.waitForTimeout(300);
  await expect(popup(page)).toHaveCount(0);
});

test("a swatch pressed while the menu is open highlights and closes both", async ({ page }) => {
  await boot(page);
  const at = await selectWord(page);
  await page.mouse.click(at.x, at.y, { button: "right" });
  await expectPair(page);
  await page.getByTestId("popup-highlight-green").click();
  await expect(menu(page)).toHaveCount(0);
  await expect(popup(page)).toHaveCount(0);
  await expect(firstParagraph(page).locator("[data-annotation-id]")).toHaveText("first");
});

/** A right-click put the popup over the word, and Escape took the menu again. */
async function popupByTheWord(page: Page) {
  const at = await selectWord(page);
  await page.mouse.click(at.x, at.y, { button: "right" });
  await expectPair(page);
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
}

/** The popup is in the window and touches the word's row from above or below. */
async function expectByTheWord(page: Page) {
  await expect
    .poll(async () => {
      const at = await word(page);
      const now = await box(popup(page));
      const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
      const inWindow = now.x >= 0 && now.y >= 0 && now.right <= width && now.bottom <= height;
      const apart = now.y > at.top ? now.y - at.bottom : at.top - now.bottom;
      return inWindow && apart >= 0 && apart < 20;
    })
    .toBe(true);
}

/** An edit by the AI makes the heading over the word longer. */
async function pushTheWordDown(page: Page, by: number) {
  const before = await word(page);
  await mcp.callTool("tandem_edit", { from: 2, to: 2, newText: "A longer heading, ".repeat(by) });
  await expect.poll(async () => (await word(page)).top).toBeGreaterThan(before.top + 20);
}

test("the popup goes along when an edit from elsewhere moves the words", async ({ page }) => {
  await boot(page);
  await popupByTheWord(page);
  await pushTheWordDown(page, 12);
  await expectByTheWord(page);
});

test("words that move while the menu is open have the popup by them when it closes", async ({
  page,
}) => {
  await boot(page);
  const at = await selectWord(page);
  await page.mouse.click(at.x, at.y, { button: "right" });
  await expectPair(page);
  await pushTheWordDown(page, 12);
  await nextFrames(page);
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await expectByTheWord(page);
});

/** A right-click some way into the first paragraph, sent without moving the mouse there. */
async function rightClickAt(page: Page, fromLeft: number) {
  await firstParagraph(page).evaluate((p, fromLeft) => {
    const { left, top } = p.getBoundingClientRect();
    const at = { clientX: left + fromLeft, clientY: top + 10 };
    p.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, ...at }));
  }, fromLeft);
}

test("a right-click that brings no menu still lets the popup appear", async ({ page }) => {
  await boot(page, { items: [] });
  await firstParagraph(page).click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await rightClickAt(page, 20); // before the popup is there
  await expect(popup(page)).toBeVisible();
  await expect(menu(page)).toHaveCount(0);
});

test("a system menu near the top of the window leaves the popup where it was", async ({ page }) => {
  await boot(page, { desktop: false });
  await firstParagraph(page).click();
  await page.keyboard.press("Home");
  // A row with no room for the popup above it.
  await firstParagraph(page).evaluate((p) => {
    const text = p.closest(".tandem-editor")?.parentElement;
    if (text) text.style.transform = `translateY(${70 - p.getBoundingClientRect().top}px)`;
  });
  await page.keyboard.press("Shift+End");
  await expect(popup(page)).toBeVisible();
  await popup(page).evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  await nextFrames(page);
  const before = await box(popup(page));
  await rightClickAt(page, 20);
  await page.waitForTimeout(300);
  expect(await box(popup(page))).toEqual(before);
});

test("a comment being written stays by its words and in a smaller window", async ({ page }) => {
  await boot(page);
  await pushTheWordDown(page, 16);
  const at = await selectWord(page);
  await page.mouse.click(at.x, at.y, { button: "right" });
  await page.getByRole("menuitem", { name: "Private Note…" }).click();
  const draft = page.getByTestId("popup-annotation-input");
  await draft.fill("half a thought");
  await expectByTheWord(page); // the menu had taken the room between them
  await page.setViewportSize({ width: 1240, height: 600 });
  await expectByTheWord(page);
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue("half a thought");
});

async function scrollText(page: Page, by: number) {
  await editor(page).evaluate((el, by) => {
    let box: HTMLElement | null = el as HTMLElement;
    while (box && box.scrollHeight <= box.clientHeight + 1) box = box.parentElement;
    if (!box) throw new Error("nothing scrolls");
    box.scrollTop += by;
  }, by);
}

test("a comment left half-written goes with its words as the text scrolls", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await boot(page);
  await selectWord(page);
  await page.getByTestId("popup-annotate-btn").click();
  const draft = page.getByTestId("popup-annotation-input");
  await draft.fill("half a thought");
  await nextFrames(page); // the composer takes the focus as it opens
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await scrollText(page, 30);
  await expectByTheWord(page);
  const { x } = await box(popup(page));
  await scrollText(page, 2000);
  await expect(popup(page)).toBeHidden();
  await scrollText(page, -5000);
  await expect(draft).toBeVisible();
  expect((await box(popup(page))).x).toBe(x);
  await expect(draft).toHaveValue("half a thought");
  await expectByTheWord(page);
});

test("a half-written comment outlasts a resize and an Escape meant for something else", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await boot(page);
  await selectWord(page);
  await page.getByTestId("popup-annotate-btn").click();
  const draft = page.getByTestId("popup-annotation-input");
  await draft.fill("half a thought");
  await nextFrames(page);
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await scrollText(page, 60);
  await expectByTheWord(page);
  await page.setViewportSize({ width: 1240, height: 560 });
  await nextFrames(page);
  await expectByTheWord(page);

  await scrollText(page, 2000);
  await expect(popup(page)).toBeHidden();
  await page.keyboard.press("Escape");
  await scrollText(page, -5000);
  await expect(draft).toHaveValue("half a thought");
  await expectByTheWord(page);
  await page.keyboard.press("Escape");
  await expect(popup(page)).toHaveCount(0);
});

test("a half-written comment goes to the words it is about when the selection changes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await boot(page);
  await selectWord(page);
  await page.getByTestId("popup-annotate-btn").click();
  const draft = page.getByTestId("popup-annotation-input");
  await draft.fill("half a thought");
  await nextFrames(page);
  await editor(page).focus();
  await scrollText(page, 60);
  await expectByTheWord(page);
  await page.keyboard.press("Shift+ArrowRight");
  await expect.poll(() => page.evaluate(() => String(getSelection()))).toBe("first ");
  await nextFrames(page);
  await expectByTheWord(page);
  await expect(draft).toHaveValue("half a thought");
});

/** A half-written comment on the word "first", with the focus back in the text. */
async function halfWritten(page: Page) {
  const at = await selectWord(page);
  await page.getByTestId("popup-annotate-btn").click();
  const draft = page.getByTestId("popup-annotation-input");
  await draft.fill("half a thought");
  await nextFrames(page); // the composer takes the focus as it opens
  await editor(page).focus();
  return { at, draft };
}

test("a comment on more than a screenful shows while any of its words do", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 400 });
  await boot(page);
  await pushTheWordDown(page, 16);
  await firstParagraph(page).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.getByTestId("popup-annotate-btn").click();
  await page.getByTestId("popup-annotation-input").fill("half a thought");
  await nextFrames(page);
  await editor(page).focus();
  await scrollText(page, 30);
  await nextFrames(page);
  await scrollText(page, -5000);
  await nextFrames(page);
  await expect(popup(page)).toBeVisible();
  const now = await box(popup(page));
  expect(now.y).toBeGreaterThanOrEqual(0);
  expect(now.bottom).toBeLessThanOrEqual(400);
});

test("asking for the comment box brings it back from out of sight, with the focus", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await boot(page);
  const { draft } = await halfWritten(page);
  const text = await firstParagraph(page).textContent();
  await scrollText(page, 2000);
  await expect(popup(page)).toBeHidden();
  await page.keyboard.press("ControlOrMeta+Alt+m");
  await expect(draft).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.type(", and more");
  await expect(draft).toHaveValue("half a thought, and more");
  await expect(firstParagraph(page)).toHaveText(text ?? "");
});

test("asking for the comment box again leaves a half-written private note private", async ({
  page,
}) => {
  await boot(page);
  const at = await selectWord(page);
  await page.mouse.click(at.x, at.y, { button: "right" });
  await page.getByRole("menuitem", { name: "Private Note…" }).click();
  const draft = page.getByTestId("popup-annotation-input");
  await draft.fill("only for me");
  await nextFrames(page);
  // Back in the text with the word still selected.
  await page.mouse.click(at.x, at.y, { button: "right" });
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+Alt+m");
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue("only for me");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(popup(page)).toHaveCount(0);
  await expect(page.getByText("only for me").first()).toBeVisible();
  const read = JSON.stringify(await mcp.callTool("tandem_getAnnotations", {}));
  expect(read).not.toContain("only for me");
});

test("a system menu on other text leaves the popup by its words", async ({ page }) => {
  await boot(page, { desktop: false });
  await selectWord(page);
  await popup(page).evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  await nextFrames(page);
  const before = await box(popup(page));
  // Firefox keeps the selection for this.
  await editor(page)
    .locator("p")
    .last()
    .evaluate((p) => {
      const { left, top } = p.getBoundingClientRect();
      const at = { clientX: left + 200, clientY: top + 10 };
      p.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, ...at }));
    });
  await page.waitForTimeout(300);
  expect(await box(popup(page))).toEqual(before);
});

test("a press on the popup counts for that menu only, not for the next", async ({ page }) => {
  await boot(page);
  await pushTheWordDown(page, 12);
  const at = await selectWord(page);
  await page.mouse.click(at.x, at.y, { button: "right" });
  await expectPair(page);
  await popup(page).getByRole("button", { name: /bold/i }).click();
  await expect(menu(page)).toHaveCount(0);
  await page.getByTestId("popup-annotate-btn").click();
  await page.getByTestId("popup-annotation-input").fill("half a thought");
  await nextFrames(page);
  const now = await word(page);
  await page.mouse.click(now.x, now.y, { button: "right" });
  await expect(menu(page)).toBeVisible();
  await pushTheWordDown(page, 12);
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await expectByTheWord(page);
});

test("a comment being written stays in a window made narrower without its words", async ({
  page,
}) => {
  await boot(page);
  const at = await selectWord(page);
  // At the far end of the row, where the popup then stands.
  await firstParagraph(page).click({ position: { x: 400, y: at.y - at.top } });
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await expect(popup(page)).toBeVisible();
  const end = await page.evaluate(() => getSelection()?.getRangeAt(0).getBoundingClientRect());
  await page.mouse.click((end?.right ?? 0) - 4, at.y, { button: "right" });
  await page.getByRole("menuitem", { name: "Private Note…" }).click();
  const draft = page.getByTestId("popup-annotation-input");
  await draft.fill("half a thought");
  await nextFrames(page);
  await page.setViewportSize({ width: 1280, height: 500 });
  await scrollText(page, 2000);
  await nextFrames(page);
  const before = await box(popup(page));
  const width = Math.round(before.right - 60);
  await page.setViewportSize({ width, height: 400 });
  await nextFrames(page);
  await expect(draft).toBeFocused();
  await expect.poll(async () => (await box(popup(page))).right).toBeLessThanOrEqual(width);
  expect((await box(popup(page))).bottom).toBeLessThanOrEqual(400);
});

for (const [where, top] of [
  ["near the top", 175],
  ["low in the window", 690],
] as const) {
  test(`a menu opened and closed over a half-written comment leaves it by its words: ${where}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 760 });
    await boot(page);
    await firstParagraph(page).evaluate((p, top) => {
      const text = p.closest(".tandem-editor")?.parentElement;
      if (text) text.style.transform = `translateY(${top - p.getBoundingClientRect().top}px)`;
    }, top);
    const { at, draft } = await halfWritten(page);
    await page.mouse.click(at.x, at.y, { button: "right" });
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);
    await expectByTheWord(page);
    await draft.fill("a\nlong\nthought\nthat\nfills\nthe\nbox\nup");
    await nextFrames(page);
    await expectByTheWord(page);
    expect((await box(popup(page))).y).toBeGreaterThanOrEqual(40); // the title bar
  });
}

test("a right-click while the popup is still opening gives it its whole room", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await boot(page, { desktop: false });
  await firstParagraph(page).evaluate((p) => {
    const text = p.closest(".tandem-editor")?.parentElement;
    if (text) text.style.transform = "translateX(600px)";
  });
  const at = await word(page);
  await page.mouse.dblclick(at.x, at.y);
  await popup(page).waitFor({ state: "attached" });
  await page.mouse.click(at.x, at.y, { button: "right" });
  await expect.poll(async () => (await box(popup(page))).bottom).toBeLessThanOrEqual(at.top);
  await page.waitForTimeout(600); // longer than it takes to open
  const shown = await box(popup(page));
  expect(at.x + shown.width, "it had to move left to fit").toBeGreaterThan(1280);
  expect(shown.right).toBeLessThanOrEqual(1280);
});

test("a popup that went along with its words stays with them", async ({ page }) => {
  await boot(page);
  await selectWord(page);
  await editor(page).evaluate((el) => (el as HTMLElement).blur());
  await pushTheWordDown(page, 24);
  await expectByTheWord(page);
  await editor(page).focus();
  await page.keyboard.press("Shift+ArrowRight");
  await nextFrames(page);
  await expectByTheWord(page);
  await page.setViewportSize({ width: 1240, height: 700 });
  await nextFrames(page);
  await expectByTheWord(page);
});

test("the format row doesn't come back after the find bar took its place", async ({ page }) => {
  await boot(page);
  const at = await word(page);
  await page.mouse.click(at.x, at.y, { button: "right" });
  await expect(popup(page)).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(menu(page)).toHaveCount(0);
  await expect(popup(page)).toBeVisible();
  await page.keyboard.press("ControlOrMeta+f");
  await expect(page.getByTestId("find-input")).toBeVisible();
  await expect(popup(page)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("find-input")).toHaveCount(0);
  await nextFrames(page);
  await expect(popup(page)).toHaveCount(0);
});

test("no popup is left when the words go while a menu is open", async ({ page }) => {
  await boot(page);
  const at = await selectWord(page);
  await page.mouse.click(at.x, at.y, { button: "right" });
  await expectPair(page);
  await popup(page).getByRole("button", { name: /bold/i }).click();
  await expect(menu(page)).toHaveCount(0);
  await page.mouse.click(at.x, at.y, { button: "right" });
  await expectPair(page);
  await mcp.callTool("tandem_edit", { from: 28, to: 33, newText: "" });
  await expect(firstParagraph(page)).toHaveText("This is the  paragraph of the test document.");
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await nextFrames(page);
  await expect(popup(page)).toHaveCount(0);
});

test("a menu that opens without the popup gives it back as it closes", async ({ page }) => {
  await boot(page);
  await firstParagraph(page).click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+ArrowRight");
  // The menu key before the popup is there, with the row under the title bar.
  await firstParagraph(page).evaluate((p) => {
    (p as HTMLElement).style.transform = "translateY(-2000px)";
    p.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 1 }),
    );
  });
  await expect(menu(page)).toBeVisible();
  await expect(popup(page)).toHaveCount(0);
  await firstParagraph(page).evaluate((p) => (p as HTMLElement).style.removeProperty("transform"));
  await page.keyboard.press("Escape");
  await expect(popup(page)).toBeVisible();
});

test("Tab goes from the menu to the popup, and Escape back to the text", async ({ page }) => {
  await boot(page);
  const at = await word(page);
  await page.mouse.click(at.x, at.y, { button: "right" });
  await expectPair(page);
  await page.keyboard.press("Shift+Tab");
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(menu(page)).toHaveCount(0);
  await expect(popup(page).getByRole("button").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(popup(page)).toHaveCount(0);
  await expect(editor(page)).toBeFocused();
});

test("the pair fits a small window, and a draft in it outlives the menu", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  await boot(page);
  const at = await selectWord(page);
  await page.mouse.click(at.x, at.y, { button: "right" });
  const { below } = await expectPair(page);
  expect(below.bottom).toBeLessThanOrEqual(600);

  await page.getByRole("menuitem", { name: "Private Note…" }).click();
  const draft = page.getByTestId("popup-annotation-input");
  await expect(draft).toBeFocused();
  await draft.fill("half a thought");
  const again = await word(page);
  await page.mouse.click(again.x, again.y, { button: "right" });
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(draft).toHaveValue("half a thought");
  await expect(popup(page)).toHaveCount(1);
});

test("leaves the menu alone where the popup is not wanted", async ({ page }) => {
  // Read-only text, nothing selected: no key of the format row would work.
  const html = path.join(tmpDir, "page.html");
  writeFileSync(html, "<p>This is the first page.</p>");
  await mcp.callTool("tandem_open", { filePath: html });
  await standInForDesktopShell(page, { context_menu_items: EDITOR_CONTEXT_MENU_ITEMS });
  await page.goto("/");
  await expect(editor(page)).toContainText("first page", { timeout: 15_000 });
  const inPage = await word(page);
  await page.mouse.click(inPage.x, inPage.y, { button: "right" });
  await expect(menu(page)).toBeVisible();
  await expect(popup(page)).toHaveCount(0);

  // Switched off in Settings.
  await page.addInitScript(() => {
    const saved = JSON.parse(localStorage.getItem("tandem:settings") ?? "{}");
    localStorage.setItem("tandem:settings", JSON.stringify({ ...saved, selectionToolbar: false }));
  });
  await page.reload();
  await expect(firstParagraph(page)).toBeVisible({ timeout: 15_000 });
  const at = await word(page);
  await page.mouse.dblclick(at.x, at.y);
  await page.mouse.click(at.x, at.y, { button: "right" });
  await expect(menu(page)).toBeVisible();
  await expect(popup(page)).toHaveCount(0);
});

test("a finger can't start a drag of the text, and a mouse still can", async ({ page }) => {
  await boot(page);
  await selectWord(page);
  const dragged = (pointerType: string) =>
    firstParagraph(page).evaluate((p, type) => {
      p.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: type }));
      const drag = new DragEvent("dragstart", {
        bubbles: true,
        cancelable: true,
        dataTransfer: new DataTransfer(),
      });
      p.dispatchEvent(drag);
      return !drag.defaultPrevented;
    }, pointerType);
  expect(await dragged("touch")).toBe(false);
  expect(await dragged("mouse")).toBe(true);
});
