import { type CDPSession, expect, type Page, test } from "@playwright/test";
import path from "path";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  standInForDesktopShell,
} from "./helpers";

/**
 * The tab strip by finger: a swipe scrolls it, a hold lifts a tab, a tap switches.
 * Touches go through the browser's own input pipeline (CDP): a dispatched PointerEvent
 * never pans, so it would pass a strip that can't be swiped.
 */

test.use({ hasTouch: true, viewport: { width: 900, height: 700 } });

/** Past the hold (`HOLD_MS` in tab-press.ts). */
const HELD = 450;

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir("sample.md", "sample2.md");
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

const strip = (page: Page) => page.locator("[data-testid='tab-scroll-container']");
const names = (page: Page) =>
  page.locator(".tab-flip [data-testid^='tab-name-']").allTextContents();

async function open(page: Page, count: number): Promise<CDPSession> {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample2.md") });
  for (let i = 2; i < count; i++) await mcp.callTool("tandem_scratchpad", {});
  await page.goto("/");
  await expect(page.locator(".tab-flip")).toHaveCount(count, { timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
  await strip(page).evaluate((el) =>
    Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished)),
  );
  return page.context().newCDPSession(page);
}

async function centre(page: Page, index: number) {
  const box = (await page.locator(".tab-flip").nth(index).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

const send = (
  cdp: CDPSession,
  type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel",
  x = 0,
  y = 0,
) =>
  cdp.send("Input.dispatchTouchEvent", {
    type,
    touchPoints: type === "touchEnd" || type === "touchCancel" ? [] : [{ x, y }],
  });

async function slide(cdp: CDPSession, from: { x: number; y: number }, dx: number) {
  for (let i = 1; i <= 8; i++) await send(cdp, "touchMove", from.x + (dx * i) / 8, from.y);
}

test("a swipe scrolls the strip and moves no tab", async ({ page }) => {
  const cdp = await open(page, 12);
  await strip(page).evaluate((el) => {
    el.scrollLeft = 0;
  });
  const before = await names(page);
  const at = await centre(page, 3);
  await send(cdp, "touchStart", at.x, at.y);
  await slide(cdp, at, -200);
  await send(cdp, "touchEnd");
  await expect.poll(() => strip(page).evaluate((el) => el.scrollLeft)).toBeGreaterThan(100);
  expect(await names(page)).toEqual(before);
  await expect(page.locator("[data-lifted='true']")).toHaveCount(0);

  // Nothing of the first swipe is left to hold the second one back.
  await page.waitForTimeout(HELD);
  const reached = await strip(page).evaluate((el) => el.scrollLeft);
  await send(cdp, "touchStart", at.x, at.y);
  await slide(cdp, at, 200);
  await send(cdp, "touchEnd");
  await expect.poll(() => strip(page).evaluate((el) => el.scrollLeft)).toBeLessThan(reached - 100);
});

test("a hold lifts the tab, which then follows the finger and drops", async ({ page }) => {
  const cdp = await open(page, 12);
  await strip(page).evaluate((el) => {
    el.scrollLeft = 0;
  });
  const [first, second, ...rest] = await names(page);
  const from = await centre(page, 0);
  const to = await centre(page, 1);
  await send(cdp, "touchStart", from.x, from.y);
  await page.waitForTimeout(HELD);
  await expect(page.locator(".tab-flip").first().locator("[role='tab']")).toHaveAttribute(
    "data-lifted",
    "true",
  );
  await slide(cdp, from, to.x - from.x + 20);
  expect(await strip(page).evaluate((el) => el.scrollLeft)).toBe(0);
  await send(cdp, "touchEnd");
  await expect.poll(() => names(page)).toEqual([second, first, ...rest]);
});

test("a hold let go in place puts the tab back", async ({ page }) => {
  const cdp = await open(page, 2);
  const before = await names(page);
  const at = await centre(page, 0);
  await send(cdp, "touchStart", at.x, at.y);
  await page.waitForTimeout(HELD);
  await expect(page.locator("[data-lifted='true']")).toHaveCount(1);
  await send(cdp, "touchEnd");
  await expect(page.locator("[data-lifted='true']")).toHaveCount(0);
  await expect
    .poll(() =>
      page
        .locator(".tab-flip")
        .first()
        .evaluate((el) => el.style.cssText),
    )
    .not.toMatch(/transform|transition|z-index/);
  expect(await names(page)).toEqual(before);
});

test("a tap slow enough to lift the tab still switches", async ({ page }) => {
  const cdp = await open(page, 2);
  const tab = page.locator(".tab-flip [role='tab'][aria-selected='false']");
  const id = await tab.getAttribute("data-testid");
  const name = (await tab.locator("[data-testid^='tab-name-']").boundingBox())!;
  await send(cdp, "touchStart", name.x + name.width / 2, name.y + name.height / 2);
  // Between the lift and the system's long press, which sends no click.
  await page.waitForTimeout(400);
  await send(cdp, "touchEnd");
  await expect(page.locator(`[data-testid='${id}']`)).toHaveAttribute("aria-selected", "true");
});

test("another tab opening under a resting finger moves nothing", async ({ page }) => {
  const cdp = await open(page, 12);
  await strip(page).evaluate((el) => {
    el.scrollLeft = 0;
  });
  const before = await names(page);
  const at = await centre(page, 3);
  for (const delay of [100, 250]) {
    await send(cdp, "touchStart", at.x, at.y);
    await page.waitForTimeout(delay);
    // What a switch by Claude does to the strip.
    await strip(page).evaluate((el) => el.scrollBy({ left: 300, behavior: "smooth" }));
    await page.waitForTimeout(HELD);
    await send(cdp, "touchEnd");
    await page.waitForTimeout(100);
    expect(await names(page)).toEqual(before);
    await strip(page).evaluate((el) => {
      el.scrollLeft = 0;
    });
  }
});

test("a menu asked for under the finger opens on the lift, or when the system takes the finger, unless the tab was dragged", async ({
  page,
}) => {
  await standInForDesktopShell(page, {
    tab_context_menu_items: [{ type: "item", id: "ctx:tab:close", label: "Close", enabled: true }],
  });
  const cdp = await open(page, 2);
  const at = await centre(page, 0);
  /** Linux sends this while the finger is down; the app has dealt with it if it says so. */
  const ask = () =>
    page.evaluate(({ x, y }) => {
      const e = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
      });
      document.elementFromPoint(x, y)?.dispatchEvent(e);
      return e.defaultPrevented;
    }, at);
  const before = await names(page);
  const menu = page.getByTestId("context-menu");

  await send(cdp, "touchStart", at.x, at.y);
  await expect(page.locator("[data-lifted='true']")).toHaveCount(1);
  expect(await ask()).toBe(true);
  await expect(menu).toHaveCount(0);
  await send(cdp, "touchEnd");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await send(cdp, "touchStart", at.x, at.y);
  await expect(page.locator("[data-lifted='true']")).toHaveCount(1);
  expect(await ask()).toBe(true);
  await send(cdp, "touchCancel");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await send(cdp, "touchStart", at.x, at.y);
  await expect(page.locator("[data-lifted='true']")).toHaveCount(1);
  expect(await ask()).toBe(true);
  // Still lifted, so the finger can go on to drag it.
  await expect(page.locator("[data-lifted='true']")).toHaveCount(1);
  const to = await centre(page, 1);
  await slide(cdp, at, to.x - at.x + 20);
  await send(cdp, "touchEnd");
  await expect.poll(() => names(page)).toEqual([...before].reverse());
  await expect(menu).toHaveCount(0);
});

test("a tap switches", async ({ page }) => {
  await open(page, 2);
  const tab = page.locator(".tab-flip [role='tab'][aria-selected='false']");
  const id = await tab.getAttribute("data-testid");
  const box = (await tab.locator("[data-testid^='tab-name-']").boundingBox())!;
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.locator(`[data-testid='${id}']`)).toHaveAttribute("aria-selected", "true");
});
