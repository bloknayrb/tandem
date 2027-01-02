import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { INSERT_KEY_HEIGHT } from "../../src/client/shell/key-column";
import { PANEL_WIDTH_KEYS } from "../../src/shared/constants";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  enableForcedColors,
  McpTestClient,
  ownsItsPixels,
  selectTextStable,
} from "./helpers";

/**
 * The Console toolbar as a column of keys at the right edge. The failures
 * worth catching are all about space: a key that is squeezed, covered or off
 * the window, or a menu that opens where nobody can reach it. So the checks
 * measure and hit-test rather than compare against fixed positions.
 */

test.describe.configure({ timeout: 90_000 });

const KEYS = "[data-testid='formatting-bar-wrap'] .tandem-toolbar-ctl";
let mcp: McpTestClient;
let dir: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  dir = createFixtureDir("sample.md");
  await mcp.callTool("tandem_open", { filePath: path.join(dir, "sample.md") });
});

test.afterEach(async ({ page }) => {
  await page.goto("about:blank");
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(dir);
});

async function boot(page: Page, settings: Record<string, unknown> = {}) {
  await page.addInitScript((extra) => {
    const key = "tandem:settings";
    const saved = JSON.parse(localStorage.getItem(key) ?? "{}");
    localStorage.setItem(
      key,
      JSON.stringify({
        ...saved,
        theme: "console",
        formattingBarVisible: true,
        rightPanelVisible: true,
        railHoverReveal: true,
        ...extra,
      }),
    );
  }, settings);
  await page.goto("/");
  await expect(page.locator(".tiptap p").first()).toContainText("first paragraph");
}

const column = (page: Page) => page.locator("html[data-console-keys]");

/** Every way a key can be unusable, by name. Empty means all of them work. */
async function brokenKeys(page: Page) {
  return page.locator(KEYS).evaluateAll((keys) => {
    const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
    const doc = box(".editor-scroll")!;
    const footer = box("[data-testid='activity-pill']")!;
    const out: string[] = keys.length < 4 ? [`only ${keys.length} keys`] : [];
    for (const key of keys) {
      const name = key.getAttribute("aria-label") ?? key.textContent?.trim();
      const r = key.getBoundingClientRect();
      const fail = (why: string) => out.push(`${name}: ${why}`);
      if (r.width < 24 || r.height < 23.99) fail(`${r.width}x${r.height}`);
      if (r.right > innerWidth || r.top < 0) fail("off the window");
      if (r.bottom > footer.top) fail("on the footer");
      if (r.left < doc.right) fail("on the document");
      if (key.scrollWidth > key.clientWidth) fail("word cut off");
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      if (!key.contains(hit)) fail(`covered by ${hit?.className}`);
    }
    return out;
  });
}

const panelClearsKeys = (page: Page) =>
  page.evaluate(() => {
    const panel = document.querySelector(".rail-full-right")!.getBoundingClientRect();
    const keys = document
      .querySelector("[data-testid='formatting-bar-wrap']")!
      .getBoundingClientRect();
    return panel.right <= keys.left;
  });

test("every key is usable at each size, and the row returns when they don't fit", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await boot(page);
  // A release build shows the trial banner here. The next test covers banners;
  // these sizes are the limits without one.
  await page.addStyleTag({ content: "[data-testid='banner-stack'] { display: none }" });
  for (const [width, height] of [
    [1440, 900],
    [1200, 800],
    [1101, 744],
    // Eight pixels under the limit: an open column holds on to here.
    [1101, 736],
    [1920, 1040],
  ]) {
    await page.setViewportSize({ width, height });
    await expect(column(page)).toHaveCount(1);
    await expect.poll(() => brokenKeys(page), `${width}x${height}`).toEqual([]);
    if (height === 744) {
      // key-column.ts repeats the column's CSS heights to find this limit. If
      // the two drift apart, the keys no longer fit their column here.
      const [bar, last] = await page
        .locator("[data-testid='formatting-bar-wrap'], .fmtbar-hide")
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().bottom));
      expect(last).toBeLessThanOrEqual(bar + 0.5);
    }
    const words = await page
      .locator(`${KEYS}[data-console-word]`)
      .evaluateAll((keys) => keys.map((key) => getComputedStyle(key, "::after").content));
    for (const word of words) expect(word).toMatch(/^"[A-Z]+"$/);
    // The corner joins the panel's tabs.
    const tops = await page
      .locator(".rail-tabs-row, [data-testid='formatting-bar-wrap']")
      .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top));
    expect(tops[0]).toBe(tops[1]);
  }
  for (const [width, height] of [
    [1100, 900],
    [1440, 720],
  ]) {
    await page.setViewportSize({ width, height });
    await expect(column(page)).toHaveCount(0);
    const tops = await page
      .locator(KEYS)
      .evaluateAll((keys) => new Set(keys.map((key) => key.getBoundingClientRect().top)).size);
    expect(tops).toBe(1);
  }
});

test("banners shrink the keys only while they stay usable", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await boot(page);
  const seen = new Set<boolean>();
  for (const height of [0, 40, 80, 140]) {
    await page.locator("[data-testid='banner-stack']").evaluate((stack, px) => {
      stack.querySelector("[data-fake]")?.remove();
      const banner = document.createElement("div");
      banner.dataset.fake = "";
      banner.style.height = `${px}px`;
      stack.append(banner);
    }, height);
    // Wait for the measurement, then a frame for the attribute to follow it.
    await page.waitForFunction(() => {
      const { height: px, bottom } = document
        .querySelector("[data-testid='banner-stack']")!
        .getBoundingClientRect();
      const root = document.documentElement.style;
      const published = root.getPropertyValue("--tandem-banner-stack-bottom");
      return published === `${px > 0 ? Math.round(bottom) : 0}px`;
    });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const on = (await column(page).count()) === 1;
    seen.add(on);
    if (on) expect(await brokenKeys(page), `${height}px`).toEqual([]);
  }
  expect([...seen].sort()).toEqual([false, true]);
});

test("the panel never reaches the keys, whatever state it is in", async ({ page }) => {
  await page.setViewportSize({ width: 1101, height: 900 });
  await page.addInitScript((keys) => {
    for (const key of keys) localStorage.setItem(key, "600");
  }, Object.values(PANEL_WIDTH_KEYS));
  await boot(page);
  await expect(page.locator(".rail-full-right")).toHaveAttribute("style", /width: 600px/);
  await expect.poll(() => panelClearsKeys(page)).toBe(true);
  expect(await brokenKeys(page)).toEqual([]);
  const editor = await page.locator(".editor-scroll").boundingBox();
  expect(editor!.width).toBeGreaterThan(300);

  // The strip that hides the panel ends before the keys, with a gap between.
  const undo = await page.locator(KEYS).first().boundingBox();
  await page.mouse.click(undo!.x - 20, undo!.y + 60);
  await expect(page.getByTestId("panel-edge-collapse-right")).toBeVisible();

  await page.keyboard.press("Alt+Shift+ArrowRight");
  const strip = page.getByTestId("peek-strip-right");
  await expect(strip).toBeVisible();
  await expect.poll(() => brokenKeys(page)).toEqual([]);
  await strip.hover();
  await expect(page.getByTestId("rail-float-right")).toBeVisible();
  // Sampled while the panel slides, when it is furthest right.
  for (let i = 0; i < 6; i++) expect(await brokenKeys(page)).toEqual([]);
  await expect.poll(() => panelClearsKeys(page)).toBe(true);
});

test("menus open beside their key, on screen, and hand focus back", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await boot(page);
  const bar = page.getByTestId("formatting-bar");
  const reachable = (selector: string) =>
    bar.locator(selector).evaluate((menu) => {
      const r = menu.getBoundingClientRect();
      const points = [
        [r.left + 24, r.top + 24],
        [r.right - 12, r.top + 12],
        [r.left + 24, r.bottom - 14],
        [r.right - 12, r.bottom - 14],
      ];
      return (
        r.left >= 0 &&
        r.top >= 0 &&
        r.bottom <= innerHeight &&
        points.every(([x, y]) => menu.contains(document.elementFromPoint(x, y)))
      );
    });

  for (const [key, menu] of [
    ["[data-console-group='heading']", "[role='menu'][aria-label='Heading level']"],
    ["[data-testid='decorations-menu-caret']", ".menu"],
    ["[data-testid='display-menu-trigger']", ".dm-menu"],
  ]) {
    await page.locator(".tiptap p").first().click();
    await bar.locator(key).focus();
    await page.keyboard.press("Enter");
    await expect(bar.locator(menu)).toBeVisible();
    expect(await reachable(menu), menu).toBe(true);
    await page.keyboard.press("ArrowDown");
    expect(
      await bar.locator(menu).evaluate((el) => el.contains(document.activeElement)),
      `${menu} takes the arrow keys`,
    ).toBe(true);
    await page.keyboard.press("Escape");
    await expect(bar.locator(menu)).toHaveCount(0);
    // The heading menu hands focus to the document on purpose; the others go
    // back to their key.
    await expect(
      key.includes("heading") ? page.locator(".tiptap") : bar.locator(key),
    ).toBeFocused();
  }

  // These two need a selection, which a real pointer-down would clear.
  for (const [key, menu] of [
    ["[aria-label='Link']", "[role='dialog']"],
    ["[data-testid='toolbar-highlight-color-toggle']", ".highlight-picker-popover"],
  ]) {
    await page.locator(".tiptap").click();
    await selectTextStable(page.locator(".tiptap p").first());
    await expect(bar.locator(key)).toBeEnabled();
    await bar.locator(key).dispatchEvent("mousedown");
    await expect(bar.locator(menu)).toBeVisible();
    const box = await bar.locator(menu).boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(await ownsItsPixels(bar.locator(menu)), menu).toBe(true);
    await page.keyboard.press("Escape");
  }

  // Losing the column with a menu open must not strand the menu.
  await page.locator(".tiptap p").first().click();
  await bar.getByTestId("display-menu-trigger").click();
  await page.setViewportSize({ width: 1440, height: 700 });
  await expect(column(page)).toHaveCount(0);
  expect(await reachable(".dm-menu")).toBe(true);
});

test("a .pmd has the Insert key too, with its menu beside it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await boot(page);
  await page.addStyleTag({ content: "[data-testid='banner-stack'] { display: none }" });
  const pmd = path.join(dir, "report.pmd");
  fs.copyFileSync(path.join(import.meta.dirname, "../fixtures/pmd/report.pmd"), pmd);
  await mcp.callTool("tandem_open", { filePath: pmd });
  const trigger = page.getByTestId("insert-menu-trigger");
  await expect(trigger).toBeVisible();
  for (const [width, height] of [
    [1440, 900],
    [1101, 744 + INSERT_KEY_HEIGHT],
  ]) {
    await page.setViewportSize({ width, height });
    await expect(column(page)).toHaveCount(1);
    await expect.poll(() => brokenKeys(page), `${width}x${height}`).toEqual([]);
    const [bar, last] = await page
      .locator("[data-testid='formatting-bar-wrap'], .fmtbar-hide")
      .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().bottom));
    expect(last).toBeLessThanOrEqual(bar + 0.5);
    await trigger.click();
    const menu = page.getByTestId("insert-menu");
    expect(await ownsItsPixels(menu)).toBe(true);
    const box = await menu.boundingBox();
    const key = await trigger.boundingBox();
    expect(box!.x + box!.width).toBeLessThan(key!.x);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(height);
    await page.keyboard.press("Escape");
  }
  // Too short for one key more, though not for a Markdown file's.
  await page.setViewportSize({ width: 1101, height: 744 });
  await expect(column(page)).toHaveCount(0);
});

test("short columns, notices and hiding leave the frame whole", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await boot(page);
  const bar = page.getByTestId("formatting-bar");

  // A lit, focused or disabled key keeps its share of the group's bar.
  await page.locator(".tiptap h1").first().click();
  const bars = await page
    .locator(`${KEYS}:not(.half-caret, .highlight-swatch-toggle)`)
    .evaluateAll((keys) =>
      keys.map((key) => {
        (key as HTMLElement).focus();
        const { width, backgroundColor } = getComputedStyle(key, "::before");
        return `${width} ${backgroundColor === "rgba(0, 0, 0, 0)"}`;
      }),
    );
  expect(new Set(bars)).toEqual(new Set(["12px false"]));

  await page.getByTestId("formatbar-source-toggle").click();
  await expect(bar.locator(".format-tools")).toHaveCount(0);
  await expect.poll(() => brokenKeys(page)).toEqual([]);
  await bar.getByTestId("decorations-menu-caret").click();
  const top = await bar.locator(".menu").evaluate((el) => el.getBoundingClientRect().top);
  expect(top).toBeGreaterThan(56);
  await page.keyboard.press("Escape");
  await page.getByTestId("formatbar-source-toggle").click();
  await expect(bar.locator(".format-tools")).toHaveCount(1);

  // A notice arrives on its own, so it must land beside the keys.
  await page.keyboard.press("Alt+Shift+ArrowLeft");
  await expect(page.locator(".toast-card").first()).toBeVisible();
  await expect.poll(() => brokenKeys(page)).toEqual([]);

  await page.getByTestId("formatbar-hide-btn").click();
  await expect(column(page)).toHaveCount(0);
  expect(
    await page
      .getByTestId("panel-edge-collapse-right")
      .evaluate((el) => getComputedStyle(el, "::after").display),
  ).toBe("block");
});

test("the column passes the accessibility audit and survives forced colors", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await boot(page);
  await page.locator(".tiptap h1").first().click();
  await expect(column(page)).toHaveCount(1);
  const { violations } = await new AxeBuilder({ page })
    .include("[data-testid='formatting-bar']")
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join()}`)).toEqual([]);

  await enableForcedColors(page);
  expect(await page.evaluate(() => matchMedia("(forced-colors: active)").matches)).toBe(true);
  expect(await brokenKeys(page)).toEqual([]);
  expect(
    await page
      .locator(KEYS)
      .first()
      .evaluate((el) => getComputedStyle(el, "::before").display),
  ).toBe("none");
});
