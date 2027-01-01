import { expect, type Page, test } from "@playwright/test";
import { E2E_MCP_PORT } from "../../scripts/test-ports.js";
import { TANDEM_SETTINGS_KEY } from "../../src/shared/constants";
import { rawContrastRatio } from "./axe-incomplete";
import { cleanupAllOpenDocuments, McpTestClient } from "./helpers";

/**
 * The Console bar is a row of flat blocks whatever it has to say.
 *
 * Which items carry the block's class is a unit test's job
 * (tests/client/console-status-cells.svelte.test.ts). This is what the class
 * looks like in the page, and that a full bar covers nothing.
 */

test.describe.configure({ timeout: 90_000 });

const MCP_BASE = `http://127.0.0.1:${E2E_MCP_PORT}`;
const FAILURE = "Could not open a copy of dropped.md.";

let mcp: McpTestClient;
test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
});
test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
});

async function openReviewOnly(page: Page, theme: string, colors = "classic") {
  await page.addInitScript(
    ([key, theme, colors]) => {
      localStorage.setItem("tandem:console-unlocked", "1");
      localStorage.setItem("tandem:console-colors", colors);
      localStorage.setItem(
        key,
        JSON.stringify({ theme, leftPanelVisible: true, rightPanelVisible: true }),
      );
    },
    [TANDEM_SETTINGS_KEY, theme, colors] as const,
  );
  await page.goto("/");
  const uploaded = await page.request.post(`${MCP_BASE}/api/upload`, {
    data: { fileName: "dropped.md", content: "Dropped text.\n" },
  });
  expect(uploaded.ok()).toBe(true);
  await expect(page.getByTestId("make-editable-btn")).toHaveText("Edit a copy");
}

/** Every block in the bar. Its text and ground are opaque, so they can be compared as they are. */
const blocks = (page: Page) =>
  page.locator(".status-dock :is(.console-cell, .mode-toggle button)").evaluateAll((cells) =>
    cells.map((cell) => {
      const style = getComputedStyle(cell);
      return {
        text: cell.textContent?.trim().replace(/\s+/g, " ") ?? "",
        height: Math.round(cell.getBoundingClientRect().height),
        radius: style.borderRadius,
        border: style.borderTopWidth,
        capitals: style.textTransform,
        colors: [style.color, style.backgroundColor],
      };
    }),
  );

const rgba = (color: string) => {
  const [r, g, b, a = 1] = (color.match(/[\d.]+/g) ?? []).map(Number);
  expect(a, color).toBe(1);
  return [r, g, b, a] as [number, number, number, number];
};

for (const colors of ["classic", "slate"]) {
  test(`every item in the bar is a flat block: ${colors}`, async ({ page }) => {
    await openReviewOnly(page, "console", colors);
    for (const mode of ["solo", "tandem"]) {
      await page.getByTestId(`mode-${mode}-btn`).click();
      const found = await blocks(page);
      const texts = found.map((b) => b.text.toLowerCase());
      for (const item of ["solo", "tandem", "2 words", "review only", "edit a copy"])
        expect(texts, mode).toContain(item);
      for (const { text, colors, ...shape } of found) {
        expect.soft(shape, `${mode}: ${text}`).toEqual({
          height: 32,
          radius: "0px",
          border: "0px",
          capitals: "uppercase",
        });
        const contrast = rawContrastRatio(rgba(colors[0]), rgba(colors[1]));
        expect.soft(contrast, `${mode}: ${text}`).toBeGreaterThanOrEqual(4.5);
      }
    }

    // Why an edit didn't work is a sentence, and stays one.
    await page.route("**/make-editable", (route) =>
      route.fulfill({ status: 500, json: { message: FAILURE } }),
    );
    await page.getByTestId("make-editable-btn").click();
    const failure = page.locator(".status-dock .failure");
    await expect(failure).toHaveText(FAILURE);
    await expect(failure).toHaveCSS("text-transform", "none");
    await expect(failure).toHaveCSS("border-left-width", "8px");
  });
}

test("a full bar covers neither the Activity button, the document, nor the panels", async ({
  page,
}) => {
  await openReviewOnly(page, "console");
  await page.route("**/make-editable", (route) =>
    route.fulfill({ status: 500, json: { message: FAILURE } }),
  );
  await page.getByTestId("make-editable-btn").click();
  await expect(page.locator(".status-dock .failure")).toHaveText(FAILURE);

  let rows = 0;
  for (const width of [1280, 900, 800, 680]) {
    await page.setViewportSize({ width, height: 700 });
    const covered = () =>
      page.evaluate(() => {
        const items = [
          ...document.querySelectorAll(".status-dock :is(.console-cell, .failure, .mode-toggle)"),
        ].map((el) => el.getBoundingClientRect());
        const under = [".activity-anchor", ".editor-column-wrap", ".rail-shell-right"].filter(
          (selector) => {
            const box = document.querySelector(selector)?.getBoundingClientRect();
            if (!box) throw new Error(`${selector} is not in the page`);
            return items.some(
              (item) =>
                item.left < box.right &&
                item.right > box.left &&
                item.top < box.bottom &&
                item.bottom > box.top,
            );
          },
        );
        return { under, rows: new Set(items.map((item) => Math.round(item.top))).size };
      });
    await expect.poll(async () => (await covered()).under, { message: `${width}px` }).toEqual([]);
    rows = Math.max(rows, (await covered()).rows);
  }
  // Or no width here filled more than the two rows there is always room for.
  expect(rows).toBeGreaterThan(2);
});

test("the other themes keep their pill", async ({ page }) => {
  await openReviewOnly(page, "light");
  await expect(page.getByTestId("make-editable-btn")).toHaveCSS("border-top-width", "1px");
  await expect(page.getByTestId("make-editable-btn")).not.toHaveCSS("border-radius", "0px");
  await expect(page.getByTestId("make-editable-btn")).toHaveCSS("text-transform", "none");
});
