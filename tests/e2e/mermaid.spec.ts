/**
 * Mermaid diagrams in a Markdown document: drawn over their source, edited as
 * source, and saved as written. A real browser is the point: the worker, the
 * picture, and where things stand on the page do not exist in happy-dom.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { cleanupAllOpenDocuments, cleanupFixtureDir, McpTestClient, nextFrames } from "./helpers";

const fence = (source: string) => `\`\`\`mermaid\n${source}\n\`\`\`\n`;
const FLOW =
  'flowchart TD\n    A[Start] --> B{Ready?}\n    B -->|Yes| C[Go]\n    click A "https://example.com"';
const DOC = `# Plan

The start.

${fence(FLOW)}
Between the two.

${fence("graph TD\n    A[Open --> B")}
The end.
`;

let mcp: McpTestClient;
let tmpDir: string;
let filePath: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-mermaid-"));
  filePath = path.join(tmpDir, "doc.md");
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

const drawn = (page: Page) => page.getByTestId("mermaid-drawn");
const picture = (page: Page) => drawn(page).locator("img");
const preview = (page: Page) => page.getByTestId("mermaid-preview");
const source = (page: Page) => page.locator(".drawn-editing");
const saved = () => fs.readFileSync(filePath, "utf-8");

async function openDoc(page: Page, content = DOC, count = 1): Promise<void> {
  fs.writeFileSync(filePath, content, "utf-8");
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  await expect(drawn(page)).toHaveCount(count, { timeout: 20_000 });
}

/** Counts the frames in which `selector` matches nothing, from now until it is read. */
async function countFramesWithout(page: Page, selector: string): Promise<() => Promise<number>> {
  await page.evaluate((sel) => {
    const w = window as unknown as { framesWithout: number };
    w.framesWithout = 0;
    const look = () => {
      if (!document.querySelector(sel)) w.framesWithout++;
      requestAnimationFrame(look);
    };
    look();
  }, selector);
  return () => page.evaluate(() => (window as unknown as { framesWithout: number }).framesWithout);
}

test("a document that starts with a diagram shows the source the caret is in", async ({ page }) => {
  fs.writeFileSync(filePath, `${fence("graph TD\n    A --> B")}\nThe end.\n`, "utf-8");
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  await expect(preview(page).locator("img")).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(".tandem-editor")).toBeFocused();
  await expect(source(page)).toBeVisible();
});

test("draws a diagram, says what is wrong with another, and leaves the file alone", async ({
  page,
}) => {
  const outside: string[] = [];
  page.on("request", (r) => {
    if (!/^(?:https?:\/\/(?:127\.0\.0\.1|localhost)[:/]|data:|blob:)/.test(r.url()))
      outside.push(r.url());
  });
  await openDoc(page);
  const img = picture(page);
  await expect(img).toHaveAttribute("src", /^data:image\/svg\+xml,/);
  expect(
    await img.evaluate((e: HTMLImageElement) => e.decode().then(() => e.naturalWidth)),
  ).toBeGreaterThan(50);
  // The link in its source is gone, and the source takes no room.
  expect(decodeURIComponent((await img.getAttribute("src")) ?? "")).not.toContain("example.com");
  const block = await page.locator(".drawn-block").boundingBox();
  const box = await drawn(page).boundingBox();
  expect(block && box && block.height - box.height).toBeLessThan(4);
  // The other keeps its source, with the line it goes wrong on.
  await expect(page.locator("pre.drawn-error")).toContainText("A[Open --> B");
  await expect(preview(page)).toContainText(/Line 2: .*`\]`/);
  await mcp.callTool("tandem_save", {});
  expect(saved()).toBe(DOC);
  expect(outside).toEqual([]);
});

test("a click opens the source with the drawing under it, which stays while it is typed in", async ({
  page,
}) => {
  await openDoc(page);
  await picture(page).evaluate((e: HTMLImageElement) => e.decode());
  const top = (await page.locator(".drawn-block").boundingBox())?.y ?? 0;
  await drawn(page).click();
  await expect(source(page)).toContainText("B{Ready?}");
  // The source comes where the drawing was.
  expect(Math.abs(((await source(page).boundingBox())?.y ?? 0) - top)).toBeLessThan(3);
  await expect(preview(page).first().locator("img")).toBeVisible();
  const missing = await countFramesWithout(page, '[data-testid="mermaid-preview"] img');
  const before = await preview(page).first().locator("img").getAttribute("src");
  await drawnCaretAtEnd(page);
  await page.keyboard.type("\n    C --> D[Done]");
  await expect(preview(page).first().locator("img")).not.toHaveAttribute("src", before ?? "");
  await expect(preview(page).first()).not.toHaveClass(/drawn-stale/);
  await page.keyboard.type("\n    D --> E[");
  await expect(preview(page).first()).toHaveClass(/drawn-stale/);
  await expect(preview(page).first()).toContainText("Line ");
  expect(await missing()).toBe(0);
  await page.keyboard.type("Over]");
  await expect(preview(page).first()).not.toHaveClass(/drawn-stale/);
  await page.getByText("Between the two.").click();
  await expect(source(page)).toHaveCount(0);
  await expect(drawn(page)).toHaveCount(1);
  await mcp.callTool("tandem_save", {});
  expect(saved()).toBe(DOC.replace(FLOW, `${FLOW}\n    C --> D[Done]\n    D --> E[Over]`));
});

/** Puts the caret at the end of the first diagram's source. */
async function drawnCaretAtEnd(page: Page): Promise<void> {
  await page.evaluate(() => {
    const dom = document.querySelector(".tandem-editor") as Element & {
      editor: import("@tiptap/core").Editor;
    };
    const { editor } = dom;
    let end = 0;
    editor.state.doc.descendants((n, pos) => {
      if (n.type.name === "codeBlock" && !end) end = pos + 1 + n.content.size;
    });
    editor.commands.setTextSelection(end);
  });
}

test("a long diagram opens and closes without losing the reader's place", async ({ page }) => {
  const steps = Array.from(
    { length: 30 },
    (_, i) => `    S${i}[Step ${i}] --> S${i + 1}[Step ${i + 1}]`,
  );
  await openDoc(
    page,
    `# Long\n\n${fence(`flowchart TD\n${steps.join("\n")}`)}\nRight after it.\n${"\nMore.\n".repeat(40)}`,
  );
  await picture(page).evaluate((e: HTMLImageElement) => e.decode());
  const box = await drawn(page).boundingBox();
  expect(box?.height).toBeGreaterThan(1500);
  const after = page.getByText("Right after it.");
  await after.scrollIntoViewIfNeeded();
  // Pressed near its bottom, far below where its source will end.
  const scroller = page.getByTestId("editor-scroll-container");
  const view = await scroller.boundingBox();
  const low = await drawn(page).boundingBox();
  if (!view || !low) throw new Error("nothing on screen");
  await page.mouse.click(
    low.x + low.width / 2,
    Math.min(low.y + low.height, view.y + view.height) - 40,
  );
  await expect(source(page)).toHaveCount(1);
  const caret = () =>
    page.evaluate(() => {
      const r = document.getSelection()?.getRangeAt(0).getClientRects()[0];
      return r ? r.top : null;
    });
  await expect.poll(caret).toBeGreaterThan(view.y - 1);
  expect(await caret()).toBeLessThan(view.y + view.height);
  // Leaving: what was pressed stays under the pointer.
  await after.scrollIntoViewIfNeeded();
  await nextFrames(page);
  const was = (await after.boundingBox())?.y ?? 0;
  await after.click();
  await expect(source(page)).toHaveCount(0);
  await expect(drawn(page)).toHaveCount(1);
  expect(Math.abs(((await after.boundingBox())?.y ?? 0) - was)).toBeLessThan(3);
});

for (const [name, block] of [
  ["diagram", fence("flowchart TD\n    A --> B\n    B --> C\n    C --> D")],
  ["formula", "$$\n\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}\n$$\n"],
]) {
  test(`Down goes into a drawn ${name} at its first line, and Up at its last`, async ({ page }) => {
    fs.writeFileSync(filePath, `Words above it.\n\n${block}\n${block}\nWords below it.\n`);
    await mcp.callTool("tandem_open", { filePath });
    await page.goto("/");
    await expect(page.locator(".drawn-block")).toHaveCount(2, { timeout: 20_000 });
    // Which block the caret is in, the line in it, and whether it kept off the line's start.
    const caret = () =>
      page.evaluate(() => {
        const dom = document.querySelector(".tandem-editor") as Element & {
          editor: import("@tiptap/core").Editor;
        };
        const { $head } = dom.editor.state.selection;
        const lines = $head.parent.textBetween(0, $head.parentOffset).split("\n");
        return [$head.index(0), lines.length, (lines.at(-1) ?? "").length > 0];
      });
    const last = 4;
    const click = async (text: string, block: number) => {
      await page.getByText(text).click({ position: { x: 40, y: 10 } });
      await expect.poll(caret).toEqual([block, 1, true]);
    };
    await click("Words above it.", 0);
    const seen = [];
    for (let i = 0; i <= last; i++) {
      await page.keyboard.press("ArrowDown");
      await nextFrames(page);
      seen.push((await caret()).slice(0, 2));
    }
    expect(seen).toEqual([...Array.from({ length: last }, (_, i) => [1, i + 1]), [2, 1]]);
    await click("Words below it.", 3);
    await page.keyboard.press("ArrowUp");
    await nextFrames(page);
    expect(await caret()).toEqual([2, last, true]);
    await page.keyboard.press("ArrowDown");
    await expect.poll(async () => (await caret())[0]).toBe(3);
  });
}

test("a diagram as wide as the text needs no scroll bar in the Console theme", async ({ page }) => {
  const wide = Array.from({ length: 6 }, (_, i) => `    S${i}[Step ${i}] --> S${i + 1}[Step]`);
  await openDoc(page, `Start.\n\n${fence(`flowchart LR\n${wide.join("\n")}`)}\nEnd.\n`);
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "console"));
  await expect(picture(page)).toHaveCSS("border-left-width", "2px");
  const [scroll, client] = await drawn(page).evaluate((e) => [e.scrollWidth, e.clientWidth]);
  expect(scroll).toBe(client);
});

test("follows the theme, without showing the source in between", async ({ page }) => {
  await openDoc(
    page,
    `First.\n\n${fence("graph TD\n    A --> B")}\n${fence("---\nconfig:\n  theme: forest\n---\ngraph TD\n    A --> B")}\nEnd.\n`,
    2,
  );
  const [mine, own] = [picture(page).first(), picture(page).last()];
  const light = await mine.getAttribute("src");
  await expect(own).toHaveCSS("background-color", "rgb(255, 255, 255)");
  const missing = await countFramesWithout(page, '[data-testid="mermaid-drawn"] img');
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await expect(mine).not.toHaveAttribute("src", light ?? "");
  // Its own theme was made for white paper, and keeps it.
  await expect(own).toHaveCSS("background-color", "rgb(255, 255, 255)");
  expect(await missing()).toBe(0);
});

test("an AI's edit changes the drawing in place", async ({ page }) => {
  await openDoc(page);
  await page.getByText("The end.").click();
  const before = await picture(page).getAttribute("src");
  const missing = await countFramesWithout(page, '[data-testid="mermaid-drawn"] img');
  const found = (await mcp.callTool("tandem_search", { query: "[Go]" })) as {
    data: { matches: { from: number; to: number }[] };
  };
  const { from, to } = found.data.matches[0];
  await mcp.callTool("tandem_edit", { from, to, newText: "[Go now]" });
  await expect(picture(page)).not.toHaveAttribute("src", before ?? "");
  expect(await missing()).toBe(0);
});

test("a comment on the source marks the drawing, and a click on it opens the comment", async ({
  page,
}) => {
  fs.writeFileSync(filePath, DOC, "utf-8");
  await mcp.callTool("tandem_open", { filePath });
  const found = (await mcp.callTool("tandem_search", { query: "Ready?" })) as {
    data: { matches: { from: number; to: number }[] };
  };
  const { from, to } = found.data.matches[0];
  await mcp.callTool("tandem_comment", { from, to, text: "Ready for what?" });
  await openDoc(page);
  const mark = drawn(page).locator("[data-annotation-id]");
  await expect(mark).toHaveCount(1);
  const id = await mark.getAttribute("data-annotation-id");
  await mark.click();
  await expect(
    page.locator(`[data-annotation-id="${id}"].tandem-annotation-active`),
  ).not.toHaveCount(0);
});

test("dragging a drawing moves nothing", async ({ page }) => {
  await openDoc(page);
  await page.getByText("The start.").dblclick({ position: { x: 45, y: 12 } });
  expect(await page.evaluate(() => String(getSelection()))).toBe("start");
  const from = await drawn(page).boundingBox();
  const to = await page.getByText("Between the two.").boundingBox();
  if (!from || !to) throw new Error("nothing on screen");
  await page.mouse.move(from.x + from.width / 2, from.y + 20);
  await page.mouse.down();
  await page.mouse.move(to.x + 60, to.y + 8, { steps: 8 });
  await page.mouse.up();
  await mcp.callTool("tandem_save", {});
  expect(saved()).toBe(DOC);
});

test("a diagram that would stop the window from painting is not drawn", async ({ page }) => {
  const circles = Array.from({ length: 100 }, (_, i) => `a${i}((x))`).join("\n");
  const dashes =
    "classDef default stroke-dasharray:0.001 0.001,stroke-linecap:round,stroke-width:20px";
  await openDoc(page, `${fence(`graph TD\n${circles}\n${dashes}`)}\n${fence(FLOW)}\nEnd.\n`);
  await expect(preview(page)).toContainText("too fine to draw");
  await page.screenshot({ timeout: 10_000 });
});

test("a fold hides what is wrong with a diagram along with it", async ({ page }) => {
  await openDoc(page);
  await expect(preview(page)).toBeVisible();
  const heading = page.locator(".tandem-editor h1");
  await heading.hover();
  await heading.locator("button").click();
  await expect(preview(page)).toBeHidden();
});

test("the slash menu puts a diagram under a line that has words", async ({ page }) => {
  await openDoc(page, `Some text\n\n${fence(FLOW)}\nEnd.\n`);
  await page.getByText("Some text").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" /diagram");
  await expect(page.getByRole("option", { name: /Diagram/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(source(page)).toContainText("A[Start] --> B[Finish]");
  await expect(preview(page).locator("img")).toBeVisible();
  await page.keyboard.type(" --> C");
  await mcp.callTool("tandem_save", {});
  expect(saved()).toMatch(
    /^Some text.*\n\n```mermaid\nflowchart LR\n {4}A\[Start\] --> B\[Finish\] --> C\n```\n/,
  );
});
