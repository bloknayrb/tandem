/**
 * Pictures that a Markdown document names, from its own folder. A real browser is
 * the point: what loads, its size, and what is asked of whom do not exist in happy-dom.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { grayPng as png } from "../helpers/png";
import { cleanupAllOpenDocuments, cleanupFixtureDir, McpTestClient } from "./helpers";

let mcp: McpTestClient;
let tmpDir: string;
let filePath: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pictures-"));
  filePath = path.join(tmpDir, "notes", "doc.md");
  put("notes/.obsidian/app.json", "{}");
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

function put(name: string, what: Buffer | string): void {
  const at = path.join(tmpDir, name);
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, what);
}

const images = (page: Page) => page.locator(".note-picture > img");
const notes = (page: Page) => page.getByTestId("picture-note");
const drawn = (page: Page) => page.getByTestId("picture-drawn");

async function openDoc(page: Page, content: string): Promise<void> {
  fs.writeFileSync(filePath, content, "utf-8");
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText("The end.", { timeout: 20_000 });
}

/** The width each picture really has, and the one it is shown with. */
const widths = (page: Page) =>
  images(page).evaluateAll((all) =>
    all.map((img) => [
      (img as HTMLImageElement).naturalWidth,
      Math.round(img.getBoundingClientRect().width),
    ]),
  );

const DOC = `# Trip

![Alone](one.png)

![Sized|30](one.png)

![Spaced](<my pic.png>)

In a line ![small](img/icon.png) and ![[far.png]] and **![[far.png|50]]**.

- ![](one.png)

| a | b |
| --- | --- |
| ![[far.png\\|20]] | ![x](img/icon.png) |

[![linked](img/icon.png)](https://example.com)

The end.
`;

test("shows a picture in every form it is written in, and leaves the file alone", async ({
  page,
}) => {
  put("notes/one.png", png(100, 60));
  put("notes/my pic.png", png(101, 60));
  put("notes/img/icon.png", png(16, 16));
  put("notes/deep/down/far.png", png(120, 40));
  const asked: string[] = [];
  page.on("request", (r) => asked.push(r.url()));
  await openDoc(page, DOC);
  await expect(images(page)).toHaveCount(10);
  await expect
    .poll(() => widths(page))
    .toEqual([
      [100, 100],
      [100, 30],
      [101, 101],
      [16, 16],
      [120, 120],
      [120, 50],
      [100, 100],
      [120, 20],
      [16, 16],
      [16, 16],
    ]);
  await expect(notes(page)).toHaveCount(0);
  const names = /\/(?:one|my.*pic|icon|far)\.png/;
  expect(asked.filter((u) => names.test(u))).toEqual([]);
  await mcp.callTool("tandem_save", {});
  expect(fs.readFileSync(filePath, "utf-8")).toBe(DOC);
});

test("says why a picture can't be shown, and shows it once it is there", async ({ page }) => {
  put("outside.png", png(10, 10));
  put("notes/text.png", "not a picture");
  const text = `![a](gone.png)

![b](../outside.png)

See ![c](text.png) and ![d](https://example.com/x.png).

The end.
`;
  await openDoc(page, text);
  await expect(notes(page)).toHaveText([
    "a: picture not found",
    "b: picture outside this document's folder",
    "c: not a PNG, JPEG, GIF, or WebP picture",
    "d: picture on the web, not loaded",
  ]);
  put("notes/gone.png", png(33, 10));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => widths(page)).toEqual([[33, 33]]);
  put("notes/gone.png", png(44, 10));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  // Asked about at most every 5 seconds, which is as long as a poll waits by itself.
  await expect.poll(() => widths(page), { timeout: 15_000 }).toEqual([[44, 44]]);
  await expect(notes(page)).toHaveCount(3);
});

test("a click on a picture in a line opens its source, which is drawn again after", async ({
  page,
}) => {
  put("notes/one.png", png(100, 60));
  put("notes/two.png", png(70, 60));
  await openDoc(page, "Here ![[one.png]] it is.\n\nThe end.\n");
  await expect.poll(() => widths(page)).toEqual([[100, 100]]);
  await drawn(page).click();
  await expect(drawn(page)).toHaveCount(0);
  await expect(page.locator(".picture-source")).toHaveText("![[one.png]]");
  for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowLeft");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Backspace");
  await page.keyboard.type("two");
  await page.getByText("The end.").click();
  await expect.poll(() => widths(page)).toEqual([[70, 70]]);
  await mcp.callTool("tandem_save", {});
  expect(fs.readFileSync(filePath, "utf-8")).toContain("Here ![[two.png]] it is.");
});

test("only pictures near the view are loaded, and nothing moves when one is", async ({ page }) => {
  put("notes/big.png", png(600, 500));
  const many = Array.from({ length: 40 }, (_, i) => {
    put(`notes/p${i}.png`, png(600, 500 + i));
    return `![p${i}](p${i}.png)\n\nText ${i}.\n`;
  }).join("\n");
  await openDoc(page, `${many}\nThe end.\n`);
  await expect(images(page)).toHaveCount(40);
  const loaded = () => page.locator(".note-picture > img[src]").count();
  await expect.poll(loaded).toBeGreaterThan(2);
  const first = await loaded();
  expect(first).toBeLessThan(15);
  await page.getByText("Text 30.").scrollIntoViewIfNeeded();
  const top = await page.getByText("Text 30.").evaluate((el) => el.getBoundingClientRect().top);
  await expect(page.locator('.note-picture > img[alt="p30"]')).toHaveAttribute("src", /^blob:/);
  expect(await page.getByText("Text 30.").evaluate((el) => el.getBoundingClientRect().top)).toBe(
    top,
  );
});

test("the text stays where it is when a picture in it is opened and closed", async ({ page }) => {
  put("notes/big.png", png(300, 400));
  const text = Array.from({ length: 30 }, (_, i) => `Text ${i}.`).join("\n\n");
  await openDoc(page, `${text}\n\nBefore ![[big.png]] after.\n\n${text}\n\nThe end.\n`);
  await expect.poll(() => widths(page)).toEqual([[300, 300]]);
  await images(page).scrollIntoViewIfNeeded();
  const before = page.locator(".tandem-editor p", { hasText: "Before" });
  const top = () => before.evaluate((el) => Math.round(el.getBoundingClientRect().top));
  const was = await top();
  await images(page).click();
  await expect(page.locator(".picture-source")).toBeVisible();
  expect(Math.abs((await top()) - was)).toBeLessThan(3);
});

test("shows a picture while raw Markdown is hidden, and its source when it is clicked", async ({
  page,
}) => {
  put("notes/a b.png", png(40, 40));
  await page.addInitScript(() => {
    const key = "tandem:settings";
    const now = JSON.parse(localStorage.getItem(key) ?? "{}");
    localStorage.setItem(key, JSON.stringify({ ...now, showRawMarkdown: false }));
  });
  await openDoc(page, "See ![x](<a b.png>) here<br>.\n\n![y](<a b.png>)\n\nThe end.\n");
  await expect(page.locator(".hide-raw-md")).toHaveCount(1);
  await expect(page.locator(".tandem-raw-md", { hasText: "<br>" })).toBeHidden();
  await expect(drawn(page)).toHaveCount(2);
  for (const i of [0, 1]) {
    await expect(drawn(page).nth(i)).toBeVisible();
    await drawn(page).nth(i).click();
    await expect(page.locator(".picture-source")).toBeVisible();
    await page.getByText("The end.").click();
    await expect(drawn(page)).toHaveCount(2);
  }
});

test("a comment on a picture in a line frames it, and a click on it opens the comment", async ({
  page,
}) => {
  put("notes/a.png", png(40, 30));
  await openDoc(page, "See ![[a.png]] here.\n\nThe end.\n");
  await expect(drawn(page)).toHaveCount(1);
  const found = (await mcp.callTool("tandem_search", { query: "![[a.png]]" })) as {
    data: { matches: { from: number; to: number }[] };
  };
  const { from, to } = found.data.matches[0];
  await mcp.callTool("tandem_comment", { from, to, text: "Nice." });
  const mark = drawn(page).locator("[data-annotation-id]");
  await expect(mark).toBeVisible();
  const box = await mark.boundingBox();
  expect(box?.width).toBeGreaterThanOrEqual(40);
  expect(box?.height).toBeGreaterThanOrEqual(30);
  const id = await mark.getAttribute("data-annotation-id");
  await mark.click();
  await expect(
    page.locator(`[data-annotation-id="${id}"].tandem-annotation-active`),
  ).not.toHaveCount(0);
});

/** And not on the picture it starts with, which would open the popup for it. */
async function expectCaretInText(page: Page): Promise<void> {
  await expect(page.locator(".tandem-editor")).toBeFocused();
  const text = () => page.evaluate(() => getSelection()?.anchorNode?.parentElement?.textContent);
  await expect.poll(text).toBe("Text 0.");
  await expect(page.locator(".ProseMirror-selectednode")).toHaveCount(0);
  const scroller = page.getByTestId("editor-scroll-container");
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(0);
}

test("is there at once when its tab is shown again, and nothing moves", async ({ page }) => {
  put("notes/a.png", png(300, 200));
  const text = Array.from({ length: 30 }, (_, i) => `Text ${i}.`).join("\n\n");
  await openDoc(page, `![](a.png)\n\n${text}\n\nThe end.\n`);
  await expect.poll(() => widths(page)).toEqual([[300, 300]]);
  await expectCaretInText(page);
  put("notes/other.md", "Another one.\n");
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "notes", "other.md") });
  await expect(page.locator(".tandem-editor")).toContainText("Another one.");
  // The height the page has from the first frame it is shown in.
  await page.evaluate(() => {
    const seen: number[] = [];
    Object.assign(window, { seen });
    const look = () => {
      const p = [...document.querySelectorAll(".tandem-editor p")].find(
        (e) => e.textContent === "Text 0.",
      );
      if (p) seen.push(Math.round(p.getBoundingClientRect().top));
      if (seen.length < 30) requestAnimationFrame(look);
    };
    look();
  });
  await page.locator("[data-testid^='tab-name-']", { hasText: "doc.md" }).click();
  await expect.poll(() => widths(page)).toEqual([[300, 300]]);
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { seen: number[] }).seen.length))
    .toBe(30);
  const seen = await page.evaluate(() => (window as unknown as { seen: number[] }).seen);
  expect(new Set(seen).size).toBe(1);
  await expectCaretInText(page);
});

test("pictures on screen come before those around it, when they are too many", async ({ page }) => {
  // 20 million pixels each, as a phone takes them: 20 of them are all that is held, and
  // 18 at most touch the screen.
  const photo = png(5000, 4000);
  const names = Array.from({ length: 48 }, (_, i) => `p${i}.png`);
  for (const name of names) put(`notes/${name}`, photo);
  const rows = names.map((name, i) => `![[${name}|200]]${i % 3 === 2 ? "\n\n" : " "}`);
  await openDoc(page, `${rows.join("")}The end.\n`);
  await expect(images(page)).toHaveCount(names.length);
  const empty = () =>
    images(page).evaluateAll((all) => {
      const scroller = document.querySelector('[data-testid="editor-scroll-container"]');
      const screen = scroller?.getBoundingClientRect() as DOMRect;
      const onScreen = all.filter((img) => {
        const box = img.getBoundingClientRect();
        return box.bottom > screen.top && box.top < screen.bottom;
      });
      return onScreen.filter((img) => !img.hasAttribute("src")).length;
    });
  await expect.poll(empty, { timeout: 15_000 }).toBe(0);
  for (const top of [500, 1_000, 300]) {
    await page.getByTestId("editor-scroll-container").evaluate((el, y) => el.scrollTo(0, y), top);
    await expect.poll(empty, { timeout: 15_000 }).toBe(0);
  }
});

test("opens at the top when many pictures come before the first text", async ({ page }) => {
  put("notes/a.png", png(300, 200));
  const text = Array.from({ length: 30 }, (_, i) => `Text ${i}.`).join("\n\n");
  await openDoc(page, `${"![](a.png)\n\n".repeat(24)}${text}\n\nThe end.\n`);
  await expect.poll(async () => (await widths(page)).some(([w]) => w === 300)).toBe(true);
  await page.waitForTimeout(500);
  const scroller = page.getByTestId("editor-scroll-container");
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(0);
});

test("a note that starts with a picture in a line shows it, until the caret is moved", async ({
  page,
}) => {
  put("notes/a.png", png(30, 20));
  await openDoc(page, "![[a.png]] is first.\n\nThe end.\n");
  await expect(page.locator(".tandem-editor")).toBeFocused();
  await expect(drawn(page)).toHaveCount(1);
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".picture-source")).toBeVisible();
});

test("a picture in a table is no wider than its column leaves it", async ({ page }) => {
  put("notes/a.png", png(900, 600));
  put("notes/icon.png", png(16, 8));
  const table = "| One | Two |\n| --- | --- |\n| ![[a.png]] | Words and ![[icon.png]] |\n";
  await openDoc(
    page,
    `${table}\n| ![](a.png) | ![](a.png) |\n| --- | --- |\n| x | y |\n\nThe end.\n`,
  );
  await expect.poll(async () => (await widths(page)).map(([w]) => w)).toEqual([900, 16, 900, 900]);
  const shown = await images(page).evaluateAll((all) =>
    all.map((img) => {
      const { width, height } = img.getBoundingClientRect();
      const cell = img.closest("td, th")?.getBoundingClientRect() as DOMRect;
      return { width, ratio: width / height, isInside: width < cell.width };
    }),
  );
  expect(shown.map((s) => [s.ratio.toFixed(1), s.isInside])).toEqual([
    ["1.5", true],
    ["2.0", true],
    ["1.5", true],
    ["1.5", true],
  ]);
  expect(shown[1].width).toBe(16);
  expect(shown[0].width).toBeGreaterThan(200);
  const text = (await page.locator(".tandem-editor").boundingBox())?.width ?? 0;
  for (const t of await page.locator(".tandem-editor table").all()) {
    expect((await t.boundingBox())?.width).toBeLessThanOrEqual(text);
  }
});

test("what is typed after a picture at the end of a note leaves it there", async ({ page }) => {
  put("notes/a.png", png(30, 20));
  await openDoc(page, "The end.\n");
  await page.getByText("The end.").click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("![A|20](a.png)Last.");
  await expect(images(page)).toHaveCount(1);
  await mcp.callTool("tandem_save", {});
  expect(fs.readFileSync(filePath, "utf-8")).toBe("The end.\n\n![A|20](a.png)\n\nLast.\n");
  await page.keyboard.press("Enter");
  await page.keyboard.type("![A|20](a.png)");
  await expect(images(page)).toHaveCount(2);
  await mcp.callTool("tandem_save", {});
  // The empty paragraph the caret is in, as after Enter at the end of any note.
  expect(fs.readFileSync(filePath, "utf-8")).toBe(
    "The end.\n\n![A|20](a.png)\n\nLast.\n\n![A|20](a.png)\n\n",
  );
});
