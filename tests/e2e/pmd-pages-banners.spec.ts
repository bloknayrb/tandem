import fs from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  setRailVisible,
} from "./helpers";

/**
 * In a narrow window the Pages view covers the text and makes it inert, which
 * used to take the "changed on disk" banner with it: Keep, Reload and Compare
 * could not be reached until the user went back to Text.
 */

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir();
  fs.copyFileSync(
    path.join(import.meta.dirname, "../fixtures/pmd/report.pmd"),
    path.join(tmpDir, "report.pmd"),
  );
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

test.setTimeout(90_000);

async function serverText(): Promise<string> {
  const r = (await mcp.callTool("tandem_getTextContent", {})) as { data?: { text?: string } };
  return r.data?.text ?? "";
}

/** Type an unsaved edit, cover the text with Pages, then rewrite the file on disk. */
async function conflictUnderPages(page: Page): Promise<void> {
  const filePath = path.join(tmpDir, "report.pmd");
  await page.setViewportSize({ width: 1000, height: 800 });
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  const text = page.locator(".tiptap > p").first();
  await expect(text).toBeVisible({ timeout: 10_000 });
  await text.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" MY EDIT");
  await expect.poll(serverText).toContain("MY EDIT");
  await page.getByTestId("pmd-view-switch-pages").click();
  await expect(page.getByTestId("pmd-page").first()).toBeVisible({ timeout: 20_000 });
  const raw = fs.readFileSync(filePath, "utf8");
  const changed = raw.replace(/^(# .*)$/m, "$1 DISKSIDE");
  expect(changed).not.toBe(raw);
  fs.writeFileSync(filePath, changed);
}

test("the changed-on-disk banner can be answered while Pages cover the text", async ({ page }) => {
  await conflictUnderPages(page);
  const banner = page.getByTestId("external-conflict-banner");
  await expect(banner).toHaveCount(1, { timeout: 10_000 });

  // It stays in reach however far down the pages are scrolled.
  const pages = page.getByTestId("pmd-pages-view");
  await pages.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect(banner).toBeInViewport({ ratio: 1 });

  // The rail brings a page to the top of what the banner leaves.
  await setRailVisible(page, "left", true);
  await page.getByTestId("pages-tab").click();
  await page.getByTestId("pmd-thumb").nth(1).click();
  await expect
    .poll(async () => {
      const [b, second] = await Promise.all([
        banner.boundingBox(),
        pages.locator('.pmd-page[data-page="1"]').boundingBox(),
      ]);
      // 16 px, give or take the banner's fraction of a pixel, which differs by font.
      return b && second ? Math.abs(second.y - (b.y + b.height) - 16) : null;
    })
    .toBeLessThan(2);

  // A real click: it fails if anything covers the button or it is inert.
  await page.getByTestId("external-conflict-reload-btn").click({ timeout: 5_000 });
  await expect(banner).toHaveCount(0, { timeout: 10_000 });
  await expect.poll(serverText).toContain("DISKSIDE");
  // The answered banner had the focus: the pages have it now, so Escape works.
  await expect(pages).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(pages).toHaveCount(0);
});

test("the banner goes back to the text with the view", async ({ page }) => {
  await conflictUnderPages(page);
  const banner = page.getByTestId("external-conflict-banner");
  await expect(banner).toHaveCount(1, { timeout: 10_000 });
  await page.getByTestId("pmd-view-switch-text").click();
  await expect(
    page.getByTestId("editor-scroll-container").getByTestId("external-conflict-banner"),
  ).toBeVisible();
  await page.getByTestId("external-conflict-keep-btn").click({ timeout: 5_000 });
  await expect(banner).toHaveCount(0, { timeout: 10_000 });
  expect(await serverText()).toContain("MY EDIT");
});

test("Escape on a banner's button goes back to Text", async ({ page }) => {
  await conflictUnderPages(page);
  const keep = page.getByTestId("external-conflict-keep-btn");
  await keep.focus({ timeout: 10_000 });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("pmd-pages-view")).toHaveCount(0);
  await expect(keep).toBeVisible();
});

test("a wide window keeps one copy, beside the pages", async ({ page }) => {
  await conflictUnderPages(page);
  const banner = page.getByTestId("external-conflict-banner");
  const pages = page.getByTestId("pmd-pages-view");
  await expect(pages.getByTestId("external-conflict-banner")).toHaveCount(1, { timeout: 10_000 });
  await page.setViewportSize({ width: 1800, height: 900 });
  await expect(
    page.getByTestId("editor-scroll-container").getByTestId("external-conflict-banner"),
  ).toBeVisible();
  await expect(banner).toHaveCount(1);
  await expect(pages).toBeVisible();
});

test("Escape in a banner's field stays in Pages", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "report.pmd") });
  await page.goto("/");
  await expect(page.locator(".tiptap > p").first()).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("pmd-view-switch-pages").click();
  const pages = page.getByTestId("pmd-pages-view");
  await expect(page.getByTestId("pmd-page").first()).toBeVisible({ timeout: 20_000 });
  await page.keyboard.press("Control+Shift+P");
  await page.keyboard.type("Comments in this file");
  await page.keyboard.press("Enter");
  const name = page.getByTestId("pmd-comments-name");
  await name.fill("Sam");
  await name.press("Escape");
  await expect(name).toHaveValue("Sam");
  await expect(pages).toBeVisible();
  // The one banner moves with the view, half-typed name and all.
  await page.getByTestId("pmd-view-switch-text").click();
  await expect(page.getByTestId("editor-scroll-container").locator(name)).toHaveValue("Sam");
  // Widening the window moves it too, and the caret stays in the field.
  await page.getByTestId("pmd-view-switch-pages").click();
  await name.focus();
  await page.setViewportSize({ width: 1800, height: 900 });
  await expect(page.getByTestId("editor-scroll-container").locator(name)).toBeFocused();
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.getByTestId("pmd-view-switch-pages").click();
  await expect(pages.locator(name)).toHaveValue("Sam");
  await pages.focus();
  await page.keyboard.press("Escape");
  await expect(pages).toHaveCount(0);
});
