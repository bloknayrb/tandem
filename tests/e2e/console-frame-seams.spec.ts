import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { TANDEM_SETTINGS_KEY } from "../../src/shared/constants";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  setRailVisible,
} from "./helpers";

/**
 * The Console frame has no lines through it at any zoom level.
 *
 * Its corners are several boxes in one color. Zoom and display scaling put
 * their edges between screen pixels, and where two of them only touched, a dark
 * line showed. No computed style says so, so this looks at the pixels.
 */

test.describe.configure({ timeout: 120_000 });

/** The app's zoom levels at 125% display scaling, on one 1500x1000 window. */
const ZOOM = [0.5, 2 / 3, 0.75, 0.9, 1, 1.1, 1.25, 2];
const [WIDTH, HEIGHT, SCALE] = [1500, 1000, 1.25];

let mcp: McpTestClient;
let dir: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  dir = createFixtureDir("sample.md");
  await mcp.callTool("tandem_open", { filePath: path.join(dir, "sample.md") });
});
test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(dir);
});

/**
 * Lines at most three pixels thick and at least eight long, with one color on
 * both sides. Returns how many areas were read too, so a check of nothing fails.
 */
async function seams(page: Page) {
  // In a narrow window the toolbar runs through the corner, and its keys have cuts.
  const style = ":root:not([data-console-keys]) .tandem-fmtbar-wrap { visibility: hidden }";
  // `animations` also ends the frame's own drawing-in.
  const shot = (await page.screenshot({ animations: "disabled", style })).toString("base64");
  return page.evaluate(async (png) => {
    const bitmap = await createImageBitmap(
      await (await fetch(`data:image/png;base64,${png}`)).blob(),
    );
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ink = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    ink.drawImage(bitmap, 0, 0);
    const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();

    const areas: Record<string, [number, number, number, number]> = {};
    const title = box(".outline-header-label");
    // Past the leg, or the curve is never read, and short of the readout. Four
    // pixels into the title, which is above its letters.
    if (title) areas["top left"] = [0, 0, title.right + 20, title.top + 4];
    const footer = box(".console-footer");
    const elbow = document.querySelector(".console-elbow");
    if (footer && elbow && getComputedStyle(elbow, "::before").display !== "none")
      areas["bottom left"] = [0, footer.bottom, footer.right + 36, innerHeight];
    const bar = box("[data-testid='formatting-bar-wrap']");
    if (bar && document.documentElement.hasAttribute("data-console-keys")) {
      areas["top right"] = [bar.left - 16, bar.top, bar.right, bar.top + 60];
      const keys = [
        ...document.querySelectorAll(".tandem-fmtbar-wrap [data-console-group='history']"),
      ].map((key) => key.getBoundingClientRect());
      if (keys.length)
        areas["key strip"] = [bar.left, keys[0].top, bar.left + 12, keys[keys.length - 1].bottom];
    }

    const found: string[] = [];
    for (const [name, [left, top, right, bottom]] of Object.entries(areas)) {
      const [x0, y0] = [Math.ceil(left * devicePixelRatio), Math.ceil(top * devicePixelRatio)];
      const w = Math.floor(right * devicePixelRatio) - x0;
      const h = Math.floor(bottom * devicePixelRatio) - y0;
      const { data } = ink.getImageData(x0, y0, w, h);
      const at = (x: number, y: number) => data.subarray((y * w + x) * 4, (y * w + x) * 4 + 3);
      const far = (a: Uint8ClampedArray, b: Uint8ClampedArray) =>
        Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) > 15;
      const lit = (p: Uint8ClampedArray) => p[0] + p[1] + p[2] > 150;
      for (const across of [true, false]) {
        const [long, wide] = across ? [h, w] : [w, h];
        const read = (along: number, over: number) => (across ? at(over, along) : at(along, over));
        for (let over = 0; over < wide - 2; over++) {
          let run = 0;
          for (let along = 0; along < long; along++) {
            const before = read(along, over);
            const differs = lit(before) && far(before, read(along, over + 1));
            const closes = [2, 3, 4].some(
              (n) => over + n < wide && !far(before, read(along, over + n)),
            );
            run = differs && closes ? run + 1 : 0;
            if (run === 8) {
              const [x, y] = across ? [over + 1, along] : [along, over + 1];
              found.push(`${name}: ${across ? "upright" : "level"} line at ${x + x0},${y + y0}`);
            }
          }
        }
      }
    }
    return { found, read: Object.keys(areas) };
  }, shot);
}

for (const colors of ["classic", "slate"]) {
  test(`the frame has no lines through it at any zoom level: ${colors}`, async ({ browser }) => {
    for (const zoom of ZOOM) {
      const deviceScaleFactor = zoom * SCALE;
      const context = await browser.newContext({
        baseURL: test.info().project.use.baseURL,
        deviceScaleFactor,
        viewport: {
          width: Math.round(WIDTH / deviceScaleFactor),
          height: Math.round(HEIGHT / deviceScaleFactor),
        },
      });
      try {
        await context.addInitScript(
          ([key, set]) => {
            localStorage.setItem("tandem:console-unlocked", "1");
            localStorage.setItem("tandem:console-colors", set);
            localStorage.setItem(
              key,
              JSON.stringify({ theme: "console", rightPanelVisible: true }),
            );
          },
          [TANDEM_SETTINGS_KEY, colors] as const,
        );
        const page = await context.newPage();
        await page.goto("/");
        await expect(page.locator(".tiptap p").first()).toBeVisible({ timeout: 15_000 });
        await setRailVisible(page, "left", true);
        const result = await seams(page);
        const at = `${Math.round(zoom * 100)}%`;
        expect.soft(result.found, at).toEqual([]);
        // Zooming in drops the column of keys, and then the bottom corner.
        const areas = ["top left"];
        if (zoom < 2) areas.push("bottom left");
        if (zoom <= 1) areas.push("top right", "key strip");
        expect.soft(result.read, at).toEqual(areas);
      } finally {
        await context.close();
      }
    }
  });
}
