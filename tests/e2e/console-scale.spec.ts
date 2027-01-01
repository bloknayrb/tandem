import fs from "node:fs";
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

/** The Console theme's scale: the document drawn small, at its right edge. */

test.describe.configure({ timeout: 90_000 });

const DOC = `# Station\n\nOpening words.\n\n${["Alpha", "Bravo", "Charlie", "Delta"]
  .map((name) => `## ${name}\n\n${`${name} has a line of its own.\n\n`.repeat(14)}`)
  .join("")}The last line.\n`;

let mcp: McpTestClient;
let dir: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  dir = createFixtureDir("sample.md");
});
test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(dir);
});

async function open(text = DOC): Promise<string> {
  const filePath = path.join(dir, "station.md");
  fs.writeFileSync(filePath, text);
  const opened = (await mcp.callTool("tandem_open", { filePath })) as {
    data: { documentId: string };
  };
  return opened.data.documentId;
}

async function boot(page: Page, width = 1680, settings: Record<string, unknown> = {}) {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(
    ([key, more]) => {
      localStorage.setItem("tandem:console-unlocked", "1");
      localStorage.setItem(
        key as string,
        JSON.stringify({
          ...JSON.parse(localStorage.getItem(key as string) ?? "{}"),
          theme: "console",
          marginView: true,
          ...(more as object),
        }),
      );
    },
    [TANDEM_SETTINGS_KEY, settings] as const,
  );
  await page.goto("/");
  await expect(page.locator(".tiptap h1")).toBeVisible({ timeout: 20_000 });
  await setRailVisible(page, "right", false);
  await setRailVisible(page, "left", true);
}

/** Where things are on the lane, and where they should be: shares of its height. */
const places = (page: Page) =>
  page.evaluate(() => {
    const scroller = document.querySelector(".editor-scroll") as HTMLElement;
    const lane = document.querySelector(".console-scale .lane")?.getBoundingClientRect();
    if (!lane) return null;
    const spacer = (document.querySelector("[data-scroll-spacer]") as HTMLElement).offsetHeight;
    const length = scroller.scrollHeight - spacer;
    const share = (y: number) => (y - lane.top) / lane.height;
    const inDoc = (y: number) =>
      (y - scroller.getBoundingClientRect().top + scroller.scrollTop) / length;
    const box = (selector: string) =>
      [...document.querySelectorAll(selector)].map((el) => el.getBoundingClientRect());
    const marker = box(".console-scale .marker")[0];
    const caret = getSelection()?.rangeCount
      ? getSelection()?.getRangeAt(0).startContainer.parentElement?.getBoundingClientRect()
      : undefined;
    const thumb = box(".editor-column-wrap > .scroll-pill-track > .scroll-pill-thumb")[0];
    return {
      lane: lane.height,
      ticks: box(".console-scale .tick").map((b) => share(b.top + b.height / 2)),
      headings: box(".tiptap > :is(h1, h2)").map((b) => inDoc(b.top)),
      marks: box(".console-scale .mark").map((b) => share(b.top + b.height / 2)),
      comments: box(".tiptap [data-annotation-id]").map((b) => inDoc(b.top)),
      marker: share(marker.top),
      caret: caret ? inDoc((caret.top + caret.bottom) / 2) : null,
      thumb: [share(thumb.top), share(thumb.bottom)],
      view: [scroller.scrollTop / length, (scroller.scrollTop + scroller.clientHeight) / length],
    };
  });

/** The largest gap between two lists of shares, in pixels of the lane. */
const off = (a: number[], b: number[], lane: number) =>
  a.length === b.length ? Math.max(0, ...a.map((v, i) => Math.abs(v - b[i]) * lane)) : Infinity;

test("the scale shows the sections, the comments, the cursor, and the part on screen", async ({
  page,
}) => {
  const documentId = await open();
  const { data } = (await mcp.callTool("tandem_getTextContent", { documentId })) as {
    data: { text: string };
  };
  for (const name of ["Alpha", "Delta"]) {
    const line = `${name} has a line`;
    const from = data.text.indexOf(line);
    await mcp.callTool("tandem_comment", {
      documentId,
      from,
      to: from + line.length,
      textSnapshot: line,
      text: "Why?",
    });
  }
  await boot(page);
  await expect(page.locator("html")).toHaveAttribute("data-console-scale", "full");
  await expect(page.locator(".console-scale .tick")).toHaveText(["01", "02", "03", "04", "05"]);
  await expect(page.locator(".console-scale .mark")).toHaveCount(2);
  await page.locator(".tiptap p").nth(9).click();

  const check = async () => {
    const p = await places(page);
    if (!p?.caret) return null;
    return [
      off(p.ticks, p.headings, p.lane) < 4,
      off(p.marks, p.comments, p.lane) < 4,
      off([p.marker], [p.caret], p.lane) < 4,
      off(p.thumb, p.view, p.lane) < 6,
    ];
  };
  await expect.poll(check).toEqual([true, true, true, true]);

  // The light block is the scroll bar: it can be dragged, and it doesn't fade.
  const thumb = page.getByTestId("editor-scroll-pill-thumb").first();
  const box = await thumb.boundingBox();
  if (!box) throw new Error("no thumb");
  await page.mouse.move(box.x + 6, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 6, box.y + 220, { steps: 4 });
  await page.mouse.up();
  await page.mouse.move(5, 5);
  expect(await page.locator(".editor-scroll").evaluate((el) => el.scrollTop)).toBeGreaterThan(200);
  await page.waitForTimeout(1500);
  await expect(thumb).toHaveCSS("opacity", "1");
  await expect.poll(check).toEqual([true, true, true, true]);
});

test("the text is as wide as before in a 1280px window, and nothing covers it", async ({
  page,
}) => {
  await open();
  await boot(page, 1280);
  await expect(page.locator("html")).toHaveAttribute("data-console-scale", "slim");
  const gap = () =>
    page.evaluate(() => {
      const scroller = document.querySelector(".editor-scroll") as HTMLElement;
      const scale = document.querySelector(".console-scale .end") as HTMLElement;
      const inner =
        scroller.getBoundingClientRect().right -
        Number.parseFloat(getComputedStyle(scroller).paddingRight);
      const plain = Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue("--tandem-space-5"),
      );
      return {
        padding: Number.parseFloat(getComputedStyle(scroller).paddingRight) - plain,
        clear: scale.getBoundingClientRect().left - inner,
      };
    });
  expect((await gap()).padding).toBe(0);
  for (const density of ["compact", "cozy", "spacious"]) {
    await page.evaluate((d) => {
      document.documentElement.dataset.density = d;
    }, density);
    expect((await gap()).clear, density).toBeGreaterThanOrEqual(-2);
  }
});

test("a document that fits is lit from end to end", async ({ page }) => {
  await open("# Station\n\nOne line.\n");
  await boot(page);
  const track = page.getByTestId("editor-scroll-pill").first();
  await expect(track).toHaveAttribute("data-fits", "");
  await expect(track).toHaveCSS("background-color", "rgb(255, 204, 153)");
});

test("no scale without its colors, in another theme, or in the source view", async ({ page }) => {
  await open();
  await boot(page);
  const html = page.locator("html");
  const scale = page.getByTestId("console-scale");
  await expect(html).toHaveAttribute("data-console-scale", "full");
  await page.emulateMedia({ forcedColors: "active" });
  await expect(html).not.toHaveAttribute("data-console-scale");
  await expect(scale.locator(".lane")).toBeHidden();
  await page.emulateMedia({ forcedColors: "none" });
  await expect(html).toHaveAttribute("data-console-scale", "full");

  await page.getByTestId("formatbar-source-toggle").click();
  await expect(scale).toHaveCount(0);
  await expect(html).not.toHaveAttribute("data-console-scale");
});

test("the scale keeps up with typing that never pauses", async ({ page }) => {
  await open();
  await boot(page);
  const marker = page.locator(".console-scale .marker");
  await page.locator(".tiptap p").nth(2).click();
  await expect(marker).toHaveAttribute("style", /translate/);
  await expect(page.locator(".console-scale .tick").first()).toBeAttached();
  await marker.evaluate((el) => {
    const seen = new Set<string>();
    new MutationObserver(() => {
      seen.add((el as HTMLElement).style.translate);
      (window as unknown as { moves: number }).moves = seen.size;
    }).observe(el, { attributeFilter: ["style"] });
  });
  // Faster than the pause that the sections and comments wait for, all in the page.
  const { moves, ticks } = await page.locator(".tiptap").evaluate(async (el) => {
    const last = () =>
      ([...document.querySelectorAll(".console-scale .tick")].at(-1) as HTMLElement).style.top;
    const before = last();
    let moves = 0;
    for (let i = 0; i < 30; i++) {
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          keyCode: 13,
          bubbles: true,
          cancelable: true,
        }),
      );
      await new Promise((done) => setTimeout(done, 50));
      if (i === 11) moves = (window as unknown as { moves?: number }).moves ?? 0;
    }
    return { moves, ticks: last() !== before };
  });
  expect(moves).toBeGreaterThan(4);
  expect(ticks, "the sections moved before the typing ended").toBe(true);
});
