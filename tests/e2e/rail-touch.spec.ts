import { writeFileSync } from "node:fs";
import { type CDPSession, expect, type Page, test } from "@playwright/test";
import path from "path";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  type RailSide,
  setRailVisible,
} from "./helpers";

/**
 * The side panels by finger. Touches go through the browser's own input pipeline (CDP),
 * because a dispatched PointerEvent never pans, cancels or sends the emulated mouse
 * events that used to open the right panel twice.
 */

test.use({ hasTouch: true, viewport: { width: 1400, height: 900 } });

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

async function open(page: Page, settings: Record<string, unknown>) {
  await page.addInitScript(
    (s) => localStorage.setItem("tandem:settings", JSON.stringify(s)),
    settings,
  );
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });
}

/** The panel's inner edge, once its opening or closing motion has ended. */
async function innerEdge(page: Page, side: RailSide): Promise<number> {
  const shell = page.locator(`.rail-shell-${side}`);
  await shell.evaluate((el) => Promise.allSettled(el.getAnimations().map((a) => a.finished)));
  const box = (await shell.boundingBox())!;
  return side === "left" ? box.x + box.width : box.x;
}

/** One tap in the text, and the wait after it: the page now knows a finger is in use. */
async function useFinger(page: Page) {
  const box = (await page.locator(".tandem-editor").boundingBox())!;
  await page.touchscreen.tap(box.x + box.width / 2, box.y + 100);
  await expect(page.locator("html")).toHaveAttribute("data-finger");
}

const touch = (
  cdp: CDPSession,
  type: "touchStart" | "touchMove" | "touchEnd",
  x?: number,
  y = 450,
) =>
  cdp.send("Input.dispatchTouchEvent", {
    type,
    touchPoints: x === undefined ? [] : [{ x, y }],
  });

for (const theme of ["light", "console"]) {
  test(`${theme}: one tap opens the closed right panel once`, async ({ page }) => {
    await open(page, { theme });
    await setRailVisible(page, "right", false);
    const shell = page.locator(".rail-shell-right");
    await innerEdge(page, "right");
    const box = (await shell.boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await expect(shell).not.toHaveClass(/\bcollapsed\b/);
    // Past the hover reveal's 120 ms.
    await page.waitForTimeout(300);
    await expect(shell).not.toHaveClass(/\bfloating\b/);
  });

  for (const side of ["left", "right"] as const) {
    test(`${theme}: a finger beside the ${side} panel's edge drags it wider`, async ({ page }) => {
      await open(page, { theme });
      await setRailVisible(page, side, true);
      await useFinger(page);
      const edge = await innerEdge(page, side);
      const out = side === "left" ? 1 : -1;
      const width = async () => (await page.locator(`.rail-shell-${side}`).boundingBox())!.width;
      const before = await width();

      // 14px out: well off the 4px that used to be all of it.
      const from = edge + 14 * out;
      const cdp = await page.context().newCDPSession(page);
      await touch(cdp, "touchStart", from);
      for (const step of [10, 30, 60]) await touch(cdp, "touchMove", from + step * out);
      await touch(cdp, "touchEnd");

      await expect.poll(width).toBeCloseTo(before + 60, 0);
      await expect(page.locator(`.rail-shell-${side}`)).not.toHaveClass(/\bdragging\b/);
    });

    test(`${theme}: an up and down swipe beside the ${side} panel scrolls the text`, async ({
      page,
    }) => {
      writeFileSync(path.join(tmpDir, "sample.md"), "A paragraph of text.\n\n".repeat(120));
      await open(page, { theme });
      await setRailVisible(page, side, true);
      await useFinger(page);
      const edge = await innerEdge(page, side);
      const width = async () => (await page.locator(`.rail-shell-${side}`).boundingBox())!.width;
      const before = await width();
      const scrolled = () =>
        page.getByTestId("editor-scroll-container").evaluate((el) => el.scrollTop);
      const top = await scrolled();

      const at = edge + 14 * (side === "left" ? 1 : -1);
      const cdp = await page.context().newCDPSession(page);
      await touch(cdp, "touchStart", at);
      // With the wobble of a thumb.
      for (const step of [5, 40, 120]) await touch(cdp, "touchMove", at + step / 12, 450 - step);
      await touch(cdp, "touchEnd");

      expect(await scrolled()).toBeCloseTo(top + 120, 0);
      expect(await width()).toBeCloseTo(before, 0);

      // The mouse passing over the strip afterward scrolls nothing.
      const handle = page.locator(
        `.rail-shell-${side} + .rail-resize-handle, .rail-resize-handle:has(+ .rail-shell-${side})`,
      );
      const strip = (await handle.boundingBox())!;
      for (const y of [300, 400, 500]) await page.mouse.move(strip.x + 2, y);
      expect(await scrolled()).toBeCloseTo(top + 120, 0);
    });
  }

  test(`${theme}: a swipe that starts on the scroll bar scrolls the text`, async ({ page }) => {
    writeFileSync(path.join(tmpDir, "sample.md"), "A paragraph of text.\n\n".repeat(120));
    await open(page, { theme });
    await setRailVisible(page, "right", true);
    await useFinger(page);
    await innerEdge(page, "right");
    const scroller = page.getByTestId("editor-scroll-container");
    const scrolled = () => scroller.evaluate((el) => el.scrollTop);
    await scroller.evaluate((el) => {
      el.scrollTo({ top: 600, behavior: "instant" });
      // In Light it fades a second after the text scrolls, and this test is about a lit one.
      setInterval(() => el.dispatchEvent(new Event("scroll")), 100);
    });
    const thumb = page.getByTestId("editor-scroll-pill-thumb");
    await expect(thumb).toHaveCSS("pointer-events", "auto");
    // It moves a frame after the text.
    await expect(thumb).not.toHaveAttribute("style", /translateY\(0px\)/);
    const box = (await thumb.boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    const beneath = await page.evaluate(
      ([px, py]) => document.elementsFromPoint(px, py)[1]?.getAttribute("data-testid"),
      [x, y],
    );
    expect(beneath).toBe("editor-scroll-pill-thumb");

    const cdp = await page.context().newCDPSession(page);
    await touch(cdp, "touchStart", x, y);
    for (const step of [5, 40, 120]) await touch(cdp, "touchMove", x, y - step);
    await touch(cdp, "touchEnd");
    expect(await scrolled()).toBeCloseTo(720, 0);
  });
}

/** What a press would hit, this many pixels to the document's side of the panel's edge. */
async function hitBeside(page: Page, side: RailSide, px: number): Promise<boolean> {
  const x = (await innerEdge(page, side)) + (side === "left" ? px : -px);
  return page.evaluate(
    (at) => !!document.elementFromPoint(at, 450)?.closest(".rail-resize-handle"),
    x,
  );
}

test("the mouse gets the document's edge back with its first move", async ({ page }) => {
  await open(page, { theme: "light" });
  for (const side of ["left", "right"] as const) {
    await setRailVisible(page, side, true);
    await useFinger(page);
    expect(await hitBeside(page, side, 14)).toBe(true);
    await page.mouse.move(700, 400);
    await page.mouse.move(701, 400);
    expect(await hitBeside(page, side, 14)).toBe(false);
    expect(await hitBeside(page, side, 2)).toBe(true);
  }
});

test("a tap on a fold arrow under the strip folds the section", async ({ page }) => {
  // Narrow enough that the text has no margin of its own and the arrow is in the padding.
  await page.setViewportSize({ width: 1000, height: 900 });
  await open(page, { theme: "light" });
  await setRailVisible(page, "left", true);
  await useFinger(page);
  await innerEdge(page, "left");
  const arrow = page.locator("h1 [data-testid='heading-chevron']").first();
  const box = (await arrow.boundingBox())!;
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const onStrip = await page.evaluate(
    (p) => !!document.elementFromPoint(p.x, p.y)?.closest(".rail-resize-handle"),
    at,
  );
  expect(onStrip).toBe(true);
  await page.touchscreen.tap(at.x, at.y);
  await expect(arrow).toHaveAttribute("data-collapsed", "true");
});
