import fs from "node:fs";
import path from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
} from "./helpers";

/** The slim scroll bar in a `.pmd`'s Pages view, over the text and beside it. */

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir();
  // Long enough that the text side scrolls too, also with its end marker discounted.
  // Its own words, as its fonts hold only the characters it uses, and at the end,
  // as its comments count blocks from the start.
  const file = fs.readFileSync(
    path.join(import.meta.dirname, "../fixtures/pmd/report.pmd"),
    "utf8",
  );
  const more = "Results over the previous quarter.\n\n".repeat(40);
  const longer = file.replace("%PMD:style\n", () => `\n${more}%PMD:style\n`);
  expect(longer).not.toBe(file);
  fs.writeFileSync(path.join(tmpDir, "report.pmd"), longer);
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

test.setTimeout(90_000);

const pagesOf = (page: Page) => page.getByTestId("pmd-pages-view");
const textOf = (page: Page) => page.getByTestId("editor-scroll-container");
const pagesThumb = (page: Page) =>
  page.getByTestId("pmd-pages-scroll-pill").locator(".scroll-pill-thumb");
const textThumb = (page: Page) =>
  page.getByTestId("editor-scroll-pill").locator(".scroll-pill-thumb");
const top = (el: Locator) => el.evaluate((e) => e.scrollTop);

async function openPages(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 800 });
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "report.pmd") });
  await page.goto("/");
  await expect(page.locator(".tiptap > p").first()).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("pmd-view-switch-pages").click();
  await expect(page.getByTestId("pmd-page").first()).toBeVisible({ timeout: 20_000 });
}

/** Press on the thumb with the real mouse and pull it down, leaving the button held. */
async function pull(page: Page, thumb: Locator, by: number): Promise<void> {
  const box = await thumb.boundingBox();
  if (!box) throw new Error("no thumb");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  // It takes the pointer only once it shows.
  await expect.poll(() => thumb.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe("auto");
  await page.mouse.down();
  await page.mouse.move(x, y + by, { steps: 5 });
}

test("over the text: one bar, which scrolls the pages, and Escape takes a drag back", async ({
  page,
}) => {
  await openPages(page, 1000);
  await expect(pagesThumb(page)).toBeVisible();
  await expect(textThumb(page)).toBeHidden();
  expect(await pagesOf(page).evaluate((el) => getComputedStyle(el).scrollbarWidth)).toBe("none");

  await pagesOf(page).focus();
  await pull(page, pagesThumb(page), 80);
  await expect.poll(() => top(pagesOf(page))).toBeGreaterThan(50);
  await page.keyboard.press("Escape");
  await expect.poll(() => top(pagesOf(page))).toBe(0);
  await expect(pagesOf(page)).toBeVisible();
  await page.mouse.up();
});

test("beside the text: each side's bar is at its own edge and scrolls that side", async ({
  page,
}) => {
  await openPages(page, 1800);
  const pages = await pagesOf(page).boundingBox();
  const text = await textOf(page).boundingBox();
  if (!pages || !text) throw new Error("not laid out");
  for (const [thumb, side] of [
    [pagesThumb(page), pages],
    [textThumb(page), text],
  ] as const) {
    await expect
      .poll(async () => {
        const box = await thumb.boundingBox();
        return box ? side.x + side.width - (box.x + box.width) : -1;
      })
      .toBeGreaterThanOrEqual(0);
    const box = await thumb.boundingBox();
    expect(side.x + side.width - ((box?.x ?? 0) + (box?.width ?? 0))).toBeLessThan(20);
  }

  await pull(page, textThumb(page), 80);
  await page.mouse.up();
  await expect.poll(() => top(textOf(page))).toBeGreaterThan(50);
  expect(await top(pagesOf(page))).toBe(0);
  const textTop = await top(textOf(page));
  await pull(page, pagesThumb(page), 80);
  await page.mouse.up();
  await expect.poll(() => top(pagesOf(page))).toBeGreaterThan(50);
  expect(await top(textOf(page))).toBe(textTop);

  // Without the pages the text's bar is back at the column's right edge.
  await page.getByTestId("pmd-view-switch-text").click();
  await expect
    .poll(async () => (await textThumb(page).boundingBox())?.x ?? 0)
    .toBeGreaterThan(pages.x + pages.width - 40);
});

test("with the setting off the pages have the system's own bar", async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem("tandem:settings", JSON.stringify({ scrollPill: false })),
  );
  await openPages(page, 1000);
  await expect(pagesThumb(page)).toBeHidden();
  expect(await pagesOf(page).evaluate((el) => getComputedStyle(el).scrollbarWidth)).not.toBe(
    "none",
  );
});
