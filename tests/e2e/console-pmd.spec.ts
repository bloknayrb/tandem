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
 * The Console theme around a `.pmd`: its Pages view and its left-rail tabs are
 * the two places the frame has to make room for something no other file has.
 * Both broke without any other spec noticing: the pages covered the section
 * readout, and the tab row took the outline's place as the rail's first child,
 * which left the outline stopping short of the footer.
 */

let mcp: McpTestClient;
let tmpDir: string;

const FIXTURE = path.join(import.meta.dirname, "../fixtures/pmd/report.pmd");

test.setTimeout(90_000);

test.beforeEach(async ({ page }) => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir();
  fs.copyFileSync(FIXTURE, path.join(tmpDir, "report.pmd"));
  await page.addInitScript(() => {
    const key = "tandem:settings";
    localStorage.setItem(
      key,
      JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? "{}"), theme: "console" }),
    );
  });
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

async function box(page: Page, selector: string) {
  const found = await page.locator(selector).first().boundingBox();
  if (!found) throw new Error(`${selector} is not on screen`);
  return found;
}

/** Empty space between the bottom of `selector` and the rail's footer keys. */
async function gapAboveFooter(page: Page, selector: string): Promise<number> {
  const above = await box(page, selector);
  const footer = await box(page, ".console-footer");
  return footer.y - (above.y + above.height);
}

async function openPmd(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "report.pmd") });
  await page.goto("/");
  await expect(page.locator(".tiptap p").first()).toBeVisible({ timeout: 10_000 });
  await setRailVisible(page, "left", true);
}

test("the outline and the page thumbnails both reach the rail's footer", async ({ page }) => {
  await openPmd(page, 1440);
  await expect
    .poll(() => gapAboveFooter(page, "[data-testid='outline-panel']"))
    .toBeLessThanOrEqual(12);

  await page.getByTestId("pages-tab").click();
  await expect(page.getByTestId("pmd-thumb").first()).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => gapAboveFooter(page, ".pmd-thumbs-grid")).toBeLessThanOrEqual(12);
});

for (const [name, width] of [
  ["over the text", 1200],
  ["beside the text", 1900],
] as const) {
  test(`the pages start under the section readout, ${name}`, async ({ page }) => {
    await openPmd(page, width);
    await page.getByTestId("pmd-view-switch-pages").click();
    await expect(page.getByTestId("pmd-page").first()).toBeVisible({ timeout: 20_000 });
    await expect(page.locator(".pmd-pages.beside")).toHaveCount(width > 1500 ? 1 : 0);
    await expect
      .poll(async () => {
        const readout = await box(page, ".console-readout");
        const pages = await box(page, ".pmd-pages");
        return pages.y - (readout.y + readout.height);
      })
      .toBeGreaterThanOrEqual(-1);
  });
}
