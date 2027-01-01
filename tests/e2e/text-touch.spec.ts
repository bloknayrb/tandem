import { writeFileSync } from "node:fs";
import path from "node:path";
import { type CDPSession, expect, type Locator, type Page, test } from "@playwright/test";
import { SELECTION_POPUP_TOUCH_FORMAT_HEIGHT } from "../../src/client/editor/toolbar/selection-toolbar";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  EDITOR_CONTEXT_MENU_ITEMS,
  McpTestClient,
  standInForDesktopShell,
} from "./helpers";

/**
 * The text by finger: where the selection popup stands, and the fold arrows, which a
 * mouse uncovers by hovering. Touches go through the browser's own input pipeline (CDP).
 */

test.use({ hasTouch: true, viewport: { width: 1400, height: 900 } });

let mcp: McpTestClient;
let tmpDir: string;

const TEXT = [
  "# Title",
  ...Array.from({ length: 9 }, (_, i) => `Filler paragraph number ${i + 1}.`),
  "## Parent",
  "Some words around the target here.",
  "### Child",
  "#### Nested",
  "##### Fifth",
  "###### Sixth",
  "###### Sixth again",
  "The text under it.",
].join("\n\n");

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir("sample.md");
  writeFileSync(path.join(tmpDir, "sample.md"), TEXT);
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

const editor = (page: Page) => page.locator(".tandem-editor");
const popup = (page: Page) => page.getByTestId("selection-popup");

async function open(page: Page, settings: Record<string, unknown>) {
  await page.addInitScript(
    (s) => localStorage.setItem("tandem:settings", JSON.stringify(s)),
    settings,
  );
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await expect(editor(page)).toContainText("The text under it", { timeout: 10_000 });
}

async function box(of: Locator) {
  const { x, y, width, height } = (await of.boundingBox())!;
  return { x, y, width, height, right: x + width, bottom: y + height };
}

/** The place of a word in the document. */
const wordRect = (page: Page, word: string) =>
  editor(page).evaluate((root, w) => {
    const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let t = texts.nextNode() as Text | null; t; t = texts.nextNode() as Text | null) {
      const from = t.data.indexOf(w);
      if (from < 0) continue;
      const range = document.createRange();
      range.setStart(t, from);
      range.setEnd(t, from + w.length);
      return range.getBoundingClientRect().toJSON() as DOMRect;
    }
    throw new Error(`no ${w}`);
  }, word);

async function doubleTap(page: Page, cdp: CDPSession, word: string) {
  const at = await wordRect(page, word);
  const point = { x: at.left + at.width / 2, y: at.top + at.height / 2 };
  for (let i = 0; i < 2; i++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  await expect(popup(page)).toBeVisible();
  await popup(page).evaluate((el) =>
    Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished)),
  );
  return wordRect(page, word);
}

async function openComposer(page: Page) {
  await page.getByTestId("popup-annotate-btn").tap();
  await expect(popup(page).locator("textarea")).toBeFocused();
  // The morph into the composer.
  await page.waitForTimeout(400);
  return box(popup(page));
}

for (const theme of ["light", "console"]) {
  for (const density of ["compact", "cozy"]) {
    test(`${theme}, ${density}: no fold arrow's place to tap covers another arrow`, async ({
      page,
    }) => {
      await open(page, { theme, density });
      const filler = await wordRect(page, "Filler");
      await page.touchscreen.tap(filler.left + 20, filler.top + 8);
      await expect(page.locator("html")).toHaveAttribute("data-finger");
      const report = await editor(page).evaluate((root) =>
        [...root.querySelectorAll<HTMLElement>(".tandem-heading-chevron")].map((arrow) => {
          arrow.scrollIntoView({ block: "center" });
          const { left, right, top, bottom } = arrow.getBoundingClientRect();
          const takes = (y: number) =>
            document
              .elementsFromPoint((left + right) / 2, y)
              .find((el) => el.matches(".tandem-heading-chevron")) === arrow;
          const at = [top + 1, (top + bottom) / 2, bottom - 1];
          return {
            heading: arrow.parentElement?.textContent,
            own: at.map(takes),
          };
        }),
      );
      expect(report.length).toBe(7);
      for (const { heading, own } of report) expect(own, heading ?? "").toEqual([true, true, true]);
    });
  }

  test(`${theme}: a tap on the panel's strip reaches the fold arrow under it, a drag doesn't`, async ({
    page,
  }) => {
    await open(page, { theme, density: "compact" });
    const filler = await wordRect(page, "Filler");
    await page.touchscreen.tap(filler.left + 20, filler.top + 8);
    await expect(page.locator("html")).toHaveAttribute("data-finger");
    const handle = page.getByTestId("left-panel-resize-handle");
    if (!(await handle.isVisible())) await page.keyboard.press("Alt+Shift+ArrowLeft");
    await expect(handle).toBeVisible();
    await page.waitForTimeout(500); // the panel slides open
    const arrow = editor(page).locator("h2 .tandem-heading-chevron");
    // The browser can still send a click after a short drag, so send that order of events.
    const pressAndMove = async (by: number) => {
      const at = await box(arrow);
      const strip = await box(handle);
      await handle.evaluate(
        (el, { x, y, by }) => {
          const send = (type: string, clientX: number, buttons: number) => {
            const init = { clientX, clientY: y, buttons, pointerId: 7, isPrimary: true };
            el.dispatchEvent(
              new PointerEvent(type, { ...init, bubbles: true, pointerType: "touch" }),
            );
          };
          send("pointerdown", x, 1);
          if (by) send("pointermove", x + by, 1);
          send("pointerup", x + by, 0);
          // Without its pointer type, as some versions of WebKit send it.
          el.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x + by, clientY: y }));
        },
        { x: strip.right + 3, y: at.y + at.height / 2, by },
      );
    };
    await pressAndMove(8);
    await expect(arrow).toHaveAttribute("data-collapsed", "false");
    await pressAndMove(0);
    await expect(arrow).toHaveAttribute("data-collapsed", "true");
    // At its widest the panel doesn't follow, and it is still a drag.
    await handle.press("End");
    await pressAndMove(8);
    await expect(arrow).toHaveAttribute("data-collapsed", "true");
  });

  test(`${theme}: a double tap brings the popup up above the word`, async ({ page }) => {
    await open(page, { theme });
    const cdp = await page.context().newCDPSession(page);
    const at = await doubleTap(page, cdp, "target");
    expect(await page.evaluate(() => getSelection()?.toString().trim())).toBe("target");
    const above = await box(popup(page));
    expect(above.bottom).toBeLessThanOrEqual(at.top);
    expect(at.top - above.bottom).toBeLessThan(16);
    expect(above.height).toBeLessThanOrEqual(SELECTION_POPUP_TOUCH_FORMAT_HEIGHT);

    const composer = await openComposer(page);
    expect(composer.bottom).toBeLessThanOrEqual(at.top);
  });

  test(`${theme}: a double tap in the Windows app brings no right-click menu`, async ({ page }) => {
    await standInForDesktopShell(page, { context_menu_items: EDITOR_CONTEXT_MENU_ITEMS });
    // Windows asks for the menu in the middle of the second tap, at the word's left edge.
    await page.addInitScript(() => {
      window.addEventListener(
        "mouseup",
        (e) => {
          if (e.detail !== 2) return;
          const word = getSelection()!.getRangeAt(0).getBoundingClientRect();
          const init = { bubbles: true, cancelable: true, clientY: e.clientY };
          e.target?.dispatchEvent(
            new PointerEvent("contextmenu", { ...init, clientX: word.left + 1 }),
          );
        },
        true,
      );
    });
    await open(page, { theme });
    const cdp = await page.context().newCDPSession(page);
    await doubleTap(page, cdp, "target");
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => getSelection()?.toString().trim())).toBe("target");
    await expect(page.getByTestId("context-menu")).toHaveCount(0);
    await expect(page.getByTestId("popup-annotate-btn")).toBeVisible();
  });

  test(`${theme}: a composer with no room above moves under the word and stays there`, async ({
    page,
  }) => {
    await open(page, { theme });
    const cdp = await page.context().newCDPSession(page);
    // Room for the keys above this one, and not for a composer, with the trial banner or without.
    const at = await doubleTap(page, cdp, "2");
    expect((await box(popup(page))).bottom).toBeLessThanOrEqual(at.top);
    const composer = await openComposer(page);
    expect(composer.y).toBeGreaterThanOrEqual(at.bottom);

    // Another program's edit above it moves the words, and not the composer in use.
    await mcp.callTool("tandem_edit", { from: 2, to: 2, newText: "A new ".repeat(60) });
    await expect.poll(async () => (await wordRect(page, "2")).top).toBeGreaterThan(at.top + 20);
    expect((await box(popup(page))).y).toBe(composer.y);
    await expect(popup(page).locator("textarea")).toBeFocused();
  });

  test(`${theme}: with no room above, the popup stands under the word and its handles`, async ({
    page,
  }) => {
    await open(page, { theme });
    const cdp = await page.context().newCDPSession(page);
    const at = await doubleTap(page, cdp, "Title");
    const under = await box(popup(page));
    expect(under.y).toBeGreaterThan(at.bottom + 20);
  });

  for (const density of ["compact", "spacious"]) {
    test(`${theme}, ${density}: fold arrows show by finger, and a tap beside one folds`, async ({
      page,
    }) => {
      await open(page, { theme, density });
      await page.mouse.move(600, 300);
      const arrow = editor(page).locator("h2 .tandem-heading-chevron");
      await expect(arrow).toHaveCSS("opacity", "0");
      const before = await box(editor(page).locator("h2"));

      const filler = await wordRect(page, "Filler");
      await page.touchscreen.tap(filler.left + 20, filler.top + 8);
      await expect(page.locator("html")).toHaveAttribute("data-finger");
      await expect(arrow).toHaveCSS("opacity", "1");
      expect(await box(editor(page).locator("h2"))).toEqual(before);
      // The largest arrow isn't cut off where the text starts near the edge.
      const largest = await box(editor(page).locator("h1 .tandem-heading-chevron"));
      const scroller = await box(page.locator(".editor-scroll"));
      expect(largest.x).toBeGreaterThan(scroller.x - 3);

      // Off the arrow: at the edge of the text's area, where the panel's own strip for
      // dragging it wider may lie on top, and a little above.
      const at = await box(arrow);
      const edge = scroller.x + 3;
      await page.touchscreen.tap(edge, at.y - 6);
      await expect(editor(page).getByText("Some words around")).toBeHidden();
      await expect(arrow).toHaveAttribute("data-collapsed", "true");
      await page.touchscreen.tap(edge, at.y - 6);
      await expect(editor(page).getByText("Some words around")).toBeVisible();

      // The heading's first letter still takes the caret. Soon after the last tap it
      // would be the second of a double tap, which selects the word.
      await page.waitForTimeout(500);
      const letter = await wordRect(page, "Parent");
      await page.touchscreen.tap(letter.left + 2, letter.top + letter.height / 2);
      await expect(arrow).toHaveAttribute("data-collapsed", "false");
      const caretIn = () =>
        page.evaluate(() => getSelection()?.anchorNode?.parentElement?.closest("h2")?.textContent);
      await expect.poll(caretIn).toContain("Parent");

      await page.mouse.move(600, 300);
      await expect(page.locator("html")).not.toHaveAttribute("data-finger");
      await expect(arrow).toHaveCSS("opacity", "0");
    });
  }
}
