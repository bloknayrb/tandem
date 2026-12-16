import { expect, type Locator, type Page, test } from "@playwright/test";
import path from "path";
import { HIT_TEST_MIN_OPACITY } from "../../src/client/editor/proximity";
import {
  SELECTION_POPUP_FADE_ARM_MS,
  SELECTION_POPUP_FADE_FAR_PX,
} from "../../src/client/editor/toolbar/selection-toolbar";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  dragSelectFirstLine,
  McpTestClient,
} from "./helpers";

/**
 * The selection popup fades with mouse distance (Bryan 2026-12-15): solid near
 * it, invisible past SELECTION_POPUP_FADE_FAR_PX, and never faded while in use.
 *
 * What each test pins, because each is a way the feature fails silently:
 *  - the fade itself, and that an invisible popup is click-through (its controls
 *    act on mousedown, so a click aimed at the text under it would otherwise
 *    run an invisible Bold or swatch);
 *  - the in-use overrides (focus inside, composer open, a menu open), where a
 *    fade would hide controls the user is working with;
 *  - a selection change counting as a fresh appearance, so a keyboard extend
 *    after a mouse fade shows the popup again.
 *
 * Opacity is read with getComputedStyle, never `toBeVisible`: Playwright counts
 * an opacity-0 element as visible.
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

async function openDoc(page: Page): Promise<Locator> {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  const editor = page.locator(".tiptap");
  await expect(editor).toBeVisible({ timeout: 10_000 });
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  return editor;
}

/** Mouse-drag across the first line; the popup opens at the release point. */
async function dragSelect(page: Page, editor: Locator): Promise<Locator> {
  await dragSelectFirstLine(page, editor);
  const popup = page.locator("[data-testid='selection-popup']");
  await expect(popup).toBeVisible();
  // Wait out the entrance unroll: a far point measured off a half-grown box
  // can end up inside the fade band once the popup reaches full size.
  let previous = "";
  await expect
    .poll(async () => {
      const box = await popup.boundingBox();
      const current = box ? `${Math.round(box.width)}x${Math.round(box.height)}` : "";
      const stable = current !== "" && current === previous;
      previous = current;
      return stable;
    })
    .toBe(true);
  return popup;
}

function opacity(popup: Locator): Promise<number> {
  return popup.evaluate((el) => Number(getComputedStyle(el).opacity));
}

/** A viewport point well past the far radius from the popup's box. */
async function farPoint(page: Page, popup: Locator): Promise<{ x: number; y: number }> {
  const box = await popup.boundingBox();
  if (!box) throw new Error("popup has no box");
  const viewport = page.viewportSize() ?? { width: 1280, height: 720 };
  const margin = SELECTION_POPUP_FADE_FAR_PX + 60;
  const below = box.y + box.height + margin;
  const y = below < viewport.height - 4 ? below : box.y - margin;
  expect(y, "no room above or below the popup for a far point").toBeGreaterThan(4);
  return { x: box.x + 10, y };
}

async function moveFar(page: Page, popup: Locator) {
  const p = await farPoint(page, popup);
  await page.mouse.move(p.x, p.y, { steps: 6 });
}

test("fades out as the mouse moves away and returns as it comes back", async ({ page }) => {
  const editor = await openDoc(page);
  const popup = await dragSelect(page, editor);
  // Freshly opened at the release point: solid.
  await expect.poll(() => opacity(popup)).toBe(1);

  await moveFar(page, popup);
  await expect.poll(() => opacity(popup)).toBe(0);
  await expect(popup).toHaveClass(/is-proximity-ghost/);

  // Back over the popup: solid again, and clickable once the arm window passes.
  const box = await popup.boundingBox();
  if (!box) throw new Error("popup has no box");
  await page.mouse.move(box.x + 8, box.y + 8, { steps: 6 });
  await expect.poll(() => opacity(popup)).toBe(1);
  await expect(popup).not.toHaveClass(/is-proximity-ghost/);
});

test("an invisible popup does not take clicks aimed at the text under it", async ({ page }) => {
  const editor = await openDoc(page);
  const popup = await dragSelect(page, editor);
  await moveFar(page, popup);
  await expect.poll(() => opacity(popup)).toBe(0);

  // Hit-test the popup's own centre without moving the mouse: it must fall
  // through to whatever is underneath.
  const hitsPopup = await popup.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && el.contains(hit);
  });
  expect(hitsPopup).toBe(false);

  // A flick straight onto it stays click-through for the arm window, so a click
  // landing in that window reaches the text, not an invisible control.
  const annotate = page.locator("[data-testid='popup-annotate-btn']");
  const a = await annotate.boundingBox();
  if (!a) throw new Error("annotate button has no box");
  // The probe is installed in the page, and that install awaited, BEFORE the
  // move: the move cannot outrun it, and no Playwright round-trip sits inside
  // the 150 ms window. From the pointermove it waits
  // frame by frame until the fade has actually recomputed (opacity back above
  // the hit-test floor), then reads the class in that same frame: reading it
  // before the recompute would pass vacuously. No wall-clock bound: the first
  // frame past the floor is the moment the arm window starts, whatever a
  // loaded runner's frame time is.
  await popup.evaluate((el, minOpacity) => {
    const w = window as unknown as { __flickProbe?: Promise<boolean | null> };
    w.__flickProbe = new Promise((resolve) => {
      const onMove = async () => {
        for (let i = 0; i < 30; i++) {
          await new Promise((r) => requestAnimationFrame(r));
          const v = Number.parseFloat(getComputedStyle(el).getPropertyValue("--popup-proximity"));
          if (v > minOpacity) return resolve(el.classList.contains("is-proximity-ghost"));
        }
        resolve(null);
      };
      document.addEventListener("pointermove", onMove, { capture: true, once: true });
    });
  }, HIT_TEST_MIN_OPACITY);
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  const ghostAtFirstVisibleFrame = await page.evaluate(
    () => (window as unknown as { __flickProbe?: Promise<boolean | null> }).__flickProbe,
  );
  expect(ghostAtFirstVisibleFrame).toBe(true);
  // …and it re-arms once the fade-in has had time to paint.
  await page.waitForTimeout(SELECTION_POPUP_FADE_ARM_MS + 100);
  await expect(popup).not.toHaveClass(/is-proximity-ghost/);
});

test("stays solid while keyboard focus is inside it, wherever the mouse is", async ({ page }) => {
  const editor = await openDoc(page);
  const popup = await dragSelect(page, editor);
  await moveFar(page, popup);
  await expect.poll(() => opacity(popup)).toBe(0);

  // Real keyboard focus (a programmatic focus alone is not held): put focus on
  // the annotate button, then Shift+Tab to the control before it.
  await page.locator("[data-testid='popup-annotate-btn']").focus();
  await page.keyboard.press("Shift+Tab");
  expect(await popup.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await expect.poll(() => opacity(popup)).toBe(1);
  expect(await popup.evaluate((el) => getComputedStyle(el).pointerEvents)).not.toBe("none");
});

test("stays solid while the comment composer is open", async ({ page }) => {
  const editor = await openDoc(page);
  const popup = await dragSelect(page, editor);
  await page.locator("[data-testid='popup-annotate-btn']").click();
  await expect(page.locator("[data-testid='popup-annotation-input']")).toBeVisible();
  await page.locator("[data-testid='popup-annotation-input']").blur();

  await moveFar(page, popup);
  // A fade would start within a frame and finish in one --proximity-fade; wait
  // past both before asserting it did not happen.
  await page.waitForTimeout(300);
  expect(await opacity(popup)).toBe(1);
});

test("stays solid while a menu it owns is open", async ({ page }) => {
  const editor = await openDoc(page);
  const popup = await dragSelect(page, editor);
  await popup.locator("[data-testid='display-menu-trigger']").click();
  await expect(popup.locator("[aria-expanded='true']")).toHaveCount(1);
  // Take focus out of the popup if the menu moved it in, so it is the open
  // menu, not keyboard focus, that holds the popup solid here.
  await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    if (active && document.querySelector("[data-testid='selection-popup']")?.contains(active))
      active.blur();
  });
  expect(await popup.evaluate((el) => el.contains(document.activeElement))).toBe(false);
  await expect(popup.locator("[aria-expanded='true']")).toHaveCount(1);

  await moveFar(page, popup);
  await page.waitForTimeout(300);
  expect(await opacity(popup)).toBe(1);
});

test("a keyboard extend after a mouse fade brings the popup back", async ({ page }) => {
  const editor = await openDoc(page);
  const popup = await dragSelect(page, editor);
  await moveFar(page, popup);
  await expect.poll(() => opacity(popup)).toBe(0);

  await page.keyboard.press("Shift+ArrowLeft");
  await expect.poll(() => opacity(popup)).toBe(1);
  await expect(popup).not.toHaveClass(/is-proximity-ghost/);
});

test("a menu used with the mouse does not keep the popup solid after it closes", async ({
  page,
}) => {
  const editor = await openDoc(page);
  const popup = await dragSelect(page, editor);
  await popup.locator("[data-testid='display-menu-trigger']").click();
  const menu = popup.locator("[data-testid='display-menu']");
  await expect(menu).toBeVisible();
  // Re-pick the option already chosen, so nothing about the page changes.
  await menu.locator("[data-testid^='display-menu-text-size-'][aria-checked='true']").click();
  await expect(popup.locator("[aria-expanded='true']")).toHaveCount(0);
  // Closing the menu hands focus back to its trigger, inside the popup.
  expect(await popup.evaluate((el) => el.contains(document.activeElement))).toBe(true);

  await moveFar(page, popup);
  await expect.poll(() => opacity(popup)).toBe(0);
});
