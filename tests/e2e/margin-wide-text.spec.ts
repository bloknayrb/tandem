import { expect, type Page, test } from "@playwright/test";
import fs from "fs";
import path from "path";
import {
  CURRENT_SCHEMA_VERSION,
  type TandemSettings,
} from "../../src/client/hooks/useTandemSettings";
import { TANDEM_SETTINGS_KEY } from "../../src/shared/constants";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  nextFrames,
  openAnnotatePopup,
  selectTextStable,
  submitAnnotation,
} from "./helpers";

/**
 * Margin cards beside text at line width "Full", where a line at rest starts, and
 * what has to fit in the short cards of a narrower window.
 */

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir();
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

const LONG = "This paragraph is long enough to take up several rows at any width we test. ".repeat(
  8,
);

async function open(
  page: Page,
  text: string,
  settings: Partial<TandemSettings> = {},
  name = "wide.md",
) {
  const filePath = path.join(tmpDir, name);
  fs.writeFileSync(filePath, text);
  await mcp.callTool("tandem_open", { filePath });
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [
    TANDEM_SETTINGS_KEY,
    JSON.stringify({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      marginView: true,
      editorMeasure: "full",
      leftPanelVisible: false,
      rightPanelVisible: false,
      ...settings,
    }),
  ] as const);
  await page.goto("/");
  // The first word of the text itself, past a `.pmd`'s opening lines.
  const begins = text.slice(text.indexOf("# ") + 2).slice(0, 5);
  await expect(page.locator(".tiptap")).toContainText(begins, { timeout: 10_000 });
}

/** Comments on the first place the document has `words`. Answers the comment's id. */
async function comment(words: string): Promise<string> {
  const found = (await mcp.callTool("tandem_resolveRange", { pattern: words })) as {
    data: { from: number; to: number };
  };
  const { from, to } = found.data;
  const made = (await mcp.callTool("tandem_comment", { from, to, text: "About this" })) as {
    data: { annotationId: string };
  };
  return made.data.annotationId;
}

const widthOf = (page: Page, selector: string) =>
  page.locator(selector).evaluate((el) => el.getBoundingClientRect().width);

/** Window x of the dot at a line's start, and of its text column's right edge. */
const dotX = (page: Page, id: string) =>
  page
    .locator(`circle[data-testid='margin-anchor-dot'][data-annotation-id='${id}']`)
    .evaluate((dot) => {
      const { left, right } = dot.getBoundingClientRect();
      const column = document.querySelector(".editor-content-track")?.getBoundingClientRect();
      return { x: (left + right) / 2, edge: column?.right ?? 0 };
    });

/** Window x where the drawn part of an element's contents ends. */
const endOf = (page: Page, selector: string) =>
  page
    .locator(selector)
    .first()
    .evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return Math.max(...Array.from(range.getClientRects(), (r) => r.right));
    });

for (const width of [1440, 1920]) {
  test(`at ${width}px, Full text stops beside its cards, and fills the editor without`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, `# Title\n\n${LONG}\n`);
    const stage = await widthOf(page, "[data-testid='editor-stage']");
    const text = () => widthOf(page, ".editor-content-track");
    expect(await text()).toBe(stage);

    const id = await comment("Title");
    await expect(page.getByTestId(`margin-bubble-${id}`)).toBeVisible();
    const beside = await text();
    expect(beside).toBeGreaterThan(847);
    expect(beside).toBeLessThan(1100);
    // The cards take what the text gave up, not the 240px they have at least. How much
    // that is depends on the width of a digit, which differs by machine (328 on GitHub at 1440).
    expect(await widthOf(page, "[data-testid='margin-column-right']")).toBeGreaterThan(300);

    await mcp.callTool("tandem_resolveAnnotation", { id, action: "dismiss" });
    await expect.poll(text).toBe(stage);
  });
}

test("the line being typed stays put when the first comment rewraps the text", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 900 });
  const paragraphs = Array.from({ length: 30 }, (_, i) => `Number ${i}. ${LONG}`);
  await open(page, `# Title\n\n${paragraphs.join("\n\n")}\n`);
  const typed = page.locator(".tiptap p").nth(9);
  await typed.click({ position: { x: 5, y: 8 } });
  await page.keyboard.type("Here ");
  const top = () => typed.evaluate((el) => el.getBoundingClientRect().top);
  const before = await top();
  expect(before).toBeGreaterThan(200);

  const id = await comment("Title");
  await expect(page.getByTestId("margin-column-right")).toBeAttached();
  await nextFrames(page, 3);
  expect(Math.abs((await top()) - before)).toBeLessThan(2);

  // Reading, not typing: the top line is what stays.
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  const share = () =>
    page.getByTestId("editor-scroll-container").evaluate((scroller) => {
      const edge = scroller.getBoundingClientRect().top;
      const p = [...scroller.querySelectorAll(".tiptap p")].find(
        (el) => el.getBoundingClientRect().bottom > edge,
      );
      return p?.textContent?.slice(0, 10);
    });
  const reading = await share();
  await mcp.callTool("tandem_resolveAnnotation", { id, action: "dismiss" });
  await expect(page.getByTestId("margin-column-right")).toHaveCount(0);
  await nextFrames(page, 3);
  expect(await share()).toBe(reading);
});

test("a line at rest starts where its row of text ends", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await open(
    page,
    [
      "# Short",
      "The rate is $x^2 + y^2 + z^2$",
      "Ends in `code`",
      "| First | Second |\n| --- | --- |\n| inside | outside |",
      `Begins here. ${LONG}`,
    ].join("\n\n"),
  );
  const short = await comment("Short");
  const formula = await comment("rate");
  const code = await comment("Ends");
  const cell = await comment("inside");
  await expect(page.getByTestId("margin-anchor-dot")).toHaveCount(4);
  await nextFrames(page, 3);

  /** From the end of what is drawn on the row to the dot, in px. */
  const gapAfter = async (id: string, selector: string) =>
    (await dotX(page, id)).x - (await endOf(page, selector));
  for (const [id, selector] of [
    [short, ".tiptap h1"],
    [formula, ".tiptap p:nth-of-type(1)"],
    [code, ".tiptap p:nth-of-type(2)"],
  ]) {
    const gap = await gapAfter(id, selector);
    expect(gap, selector).toBeGreaterThan(2);
    expect(gap, selector).toBeLessThan(20);
  }
  // Another cell stands to the right of this one.
  const inCell = await dotX(page, cell);
  expect(Math.abs(inCell.x - inCell.edge)).toBeLessThan(6);

  // Typing at the end of the row pushes the line along.
  await page.locator(".tiptap h1").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" but longer now");
  await expect.poll(() => gapAfter(short, ".tiptap h1")).toBeLessThan(20);
  expect(await gapAfter(short, ".tiptap h1")).toBeGreaterThan(2);
});

test("a line is one path, as thick at its words as at its card", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await open(page, `# Short\n\nBegins here. ${LONG}\n`, { marginLineReach: "always" });
  const id = await comment("Begins");
  const run = page.getByTestId("margin-leader-run");
  await expect(run).toHaveCount(1);
  const card = page.getByTestId(`margin-bubble-${id}`);
  const word = page.locator(`.tiptap [data-annotation-id='${id}']`);
  await expect(card).toBeVisible();

  const { start, end, opacity } = await run.evaluate((el) => {
    const path = el as SVGPathElement;
    const at = (length: number) =>
      path.getPointAtLength(length).matrixTransform(path.getScreenCTM()!).x;
    return {
      start: at(0),
      end: at(path.getTotalLength()),
      opacity: getComputedStyle(path).strokeOpacity,
    };
  });
  expect(opacity).toBe("1");
  const [from, to] = [await word.boundingBox(), await card.boundingBox()];
  expect(Math.abs(start - (from!.x + from!.width))).toBeLessThan(2);
  expect(Math.abs(end - to!.x)).toBeLessThan(2);
  // Nothing else is drawn for the same comment.
  await expect(
    page.locator(`[data-testid='margin-leaders-right'] [data-annotation-id='${id}']`),
  ).toHaveCount(1);

  // The band that parts the lit line from others must not cover the text.
  await card.hover();
  const halo = await page.locator(".leader-halo").boundingBox();
  const { edge } = await page.locator(".editor-content-track").evaluate((el) => ({
    edge: el.getBoundingClientRect().right,
  }));
  // Its box counts the band's own width.
  expect(halo!.x).toBeGreaterThan(edge - 12);
});

test("the line from a .pmd box's label keeps clear of the row under it", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  const text = `%PMD-0.1\n%PMD:meta\ntitle: Boxes\n%PMD:body\n# Boxes\n\n::: note\n${LONG}\n:::\n%PMD:end\n`;
  await open(page, text, {}, "box.pmd");
  const id = await comment("note");
  const dot = page.locator(`[data-testid='margin-anchor-dot'][data-annotation-id='${id}']`);
  await expect(dot).toHaveCount(1);
  const room = () =>
    page.locator(".tiptap .pmd-open").evaluate((label, dotId) => {
      const row = document.createRange();
      row.selectNodeContents(label.nextElementSibling!);
      const line = document
        .querySelector(`[data-testid='margin-anchor-dot'][data-annotation-id='${dotId}']`)!
        .getBoundingClientRect();
      return row.getClientRects()[0].top - (line.top + line.bottom) / 2;
    }, id);
  await expect.poll(room).toBeGreaterThan(1);
});

test("nothing on a private note's short card is cut off or sticks out", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  await open(page, "# Notes\n\nA first paragraph here.\n\nAnother one.\n");
  const paragraphs = page.locator(".tiptap p");
  await selectTextStable(paragraphs.first());
  await openAnnotatePopup(page);
  await page.getByTestId("popup-annotation-input").fill("Ask about the date");
  await submitAnnotation(page, "note");
  const card = page.getByTestId("margin-column-left").locator("[data-testid^='margin-bubble-']");
  await expect(card).toBeVisible();

  const problems = () =>
    card.evaluate((el) => {
      const { right } = el.getBoundingClientRect();
      const top = el.querySelector(".ach-row")!;
      return {
        cutOff: top.scrollWidth - top.clientWidth,
        // One row of text each: "Edit" once dropped below its pencil.
        tallest: Math.max(...[...top.children].map((c) => c.getBoundingClientRect().height)),
        out: [...el.querySelectorAll("button")].filter(
          (b) => b.getBoundingClientRect().right > right,
        ).length,
      };
    });
  await paragraphs.nth(1).click();
  await expect(card.locator(".ach-edit-btn")).toBeVisible();
  for (const act of [async () => {}, () => card.click({ position: { x: 20, y: 20 } })]) {
    await act();
    await expect.poll(async () => (await problems()).cutOff).toBeLessThanOrEqual(0);
    const { tallest, out } = await problems();
    expect(tallest).toBeLessThan(24);
    expect(out).toBe(0);
  }
  // The second pass was of the opened card.
  await expect(card.locator(".aca-btn--send")).toBeVisible();
});

test("the line widths are as wide in the Console theme as in the others", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 900 });
  const widths = async (theme: TandemSettings["theme"], name: string) => {
    const got: Record<string, number> = {};
    for (const editorMeasure of ["narrow", "comfortable", "wide"] as const) {
      await open(page, `# Sized\n\n${LONG}\n`, { theme, editorMeasure }, name);
      await nextFrames(page);
      got[editorMeasure] = await page
        .locator(".editor-content-track")
        .evaluate((el) => Math.round(el.getBoundingClientRect().width));
    }
    return got;
  };
  const inLight = await widths("light", "light.md");
  const inConsole = await widths("console", "console.md");
  expect(inConsole.narrow).toBeCloseTo(557, -1);
  for (const [name, width] of Object.entries(inLight)) {
    // A digit's width in the app font differs a little by machine.
    expect(
      Math.abs(inConsole[name] - width),
      `${name}: ${inConsole[name]} and ${width}`,
    ).toBeLessThan(width * 0.06);
  }
});

test("Full is never narrower than Wide in the Console theme, with large text beside a card", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1920, height: 900 });
  const width = async (editorMeasure: TandemSettings["editorMeasure"]) => {
    const settings = { theme: "console", editorMeasure, textSizePx: 20 } as const;
    await open(page, `# Sized\n\n${LONG}\n`, settings, `${editorMeasure}.md`);
    await comment("long enough");
    await expect(page.locator('[data-testid^="annotation-card-"]:visible').first()).toBeVisible();
    await nextFrames(page);
    return page
      .locator(".editor-content-track")
      .evaluate((el) => Math.round(el.getBoundingClientRect().width));
  };
  const wide = await width("wide");
  expect(wide).toBeGreaterThan(900);
  expect(await width("full")).toBeGreaterThanOrEqual(wide);
});
