/**
 * LaTeX formulas in a Markdown document: drawn over their source, edited as
 * source, and saved exactly as written. A real browser is the point: layout,
 * hit testing and KaTeX's fonts do not exist in happy-dom.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import type { Editor } from "@tiptap/core";
import { cleanupAllOpenDocuments, cleanupFixtureDir, McpTestClient } from "./helpers";

const DOC = String.raw`# Math

The set $\{x \in \mathbb{R}\}$ is large, and it costs $5 to $10.

$$
\begin{pmatrix}
a & b \\
c & d
\end{pmatrix}
$$

Broken: $\frac{a$ here. Defines: $\def\a{b}\a$ too.

The end.
`;

let mcp: McpTestClient;
let tmpDir: string;
let filePath: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-math-"));
  filePath = path.join(tmpDir, "doc.md");
  fs.writeFileSync(filePath, DOC, "utf-8");
  await mcp.callTool("tandem_open", { filePath });
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

const drawn = (page: Page) => page.getByTestId("math-drawn");
const saved = () => fs.readFileSync(filePath, "utf-8");

async function openEditor(page: Page): Promise<void> {
  await page.goto("/");
  await page.waitForSelector("[data-testid=math-drawn] .katex", { timeout: 15_000 });
}

test("draws inline and block formulas, and leaves prices and broken formulas as text", async ({
  page,
}) => {
  await openEditor(page);
  await expect(drawn(page)).toHaveCount(2);
  await expect(page.locator(".tandem-editor")).toContainText("it costs $5 to $10.");
  await expect(page.locator(".math-error")).toHaveCount(2);
  await expect(page.locator(".math-error").nth(1)).toHaveAttribute("title", /define macros/);
  // KaTeX's own fonts, not a fallback.
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(() => document.fonts.check("16px KaTeX_Main"))).toBe(true);
  // The hidden source takes no room: the block is about as tall as its drawing.
  const block = await page.locator(".math-block-drawn").boundingBox();
  const drawing = await page.locator(".math-block-drawn [data-testid=math-drawn]").boundingBox();
  expect(block && drawing && block.height - drawing.height).toBeLessThan(60);
});

test("a click shows the source to edit, and leaving draws it again", async ({ page }) => {
  await openEditor(page);
  await drawn(page).first().click();
  const source = page.locator(".math-source:not(.math-error)");
  await expect(source).toHaveText(String.raw`$\{x \in \mathbb{R}\}$`);
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("^2");
  await expect(page.locator(".tandem-editor p").first()).toContainText(
    String.raw`$\{x \in \mathbb{R}\}^2$ is large`,
  );
  await page.getByText("The end.").click();
  await expect(source).toHaveCount(0);
  await expect(drawn(page)).toHaveCount(2);
  await mcp.callTool("tandem_save", {});
  expect(saved()).toBe(DOC.replace(String.raw`\mathbb{R}\}$`, String.raw`\mathbb{R}\}^2$`));
});

test("a block keeps its drawing under the source while it is edited", async ({ page }) => {
  await openEditor(page);
  await drawn(page).nth(1).click();
  await expect(page.locator(".math-editing")).toContainText(String.raw`\begin{pmatrix}`);
  await expect(page.getByTestId("math-preview").locator(".katex")).toHaveCount(1);
  await page.keyboard.type("}");
  await expect(page.getByTestId("math-preview")).toBeVisible();
  await page.keyboard.press("Backspace");
  await expect(page.getByTestId("math-preview").locator(".katex")).toHaveCount(1);
});

test("typing a formula keeps every character, and $$ opens a block", async ({ page }) => {
  await openEditor(page);
  await page.getByText("The end.").click();
  // A key pressed within a few ms of the click would run before the editor has read the new caret.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const dom = document.querySelector(".tandem-editor") as Element & { editor: Editor };
        return dom.editor.state.selection.$from.parent.textContent;
      }),
    )
    .toBe("The end.");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Then $a*b*c$ and $2x_i+_j$ but $5 *bold* text.");
  await expect(drawn(page)).toHaveCount(4);
  await expect(page.locator(".tandem-editor em")).toHaveText("bold");
  await page.keyboard.press("Enter");
  await page.keyboard.type("$$");
  await page.keyboard.press("Enter");
  await page.keyboard.type(String.raw`E = mc^2`);
  await expect(page.getByTestId("math-preview").locator(".katex")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await page.keyboard.type("$$");
  await page.keyboard.press("Enter");
  await page.keyboard.type("After.");
  await expect(drawn(page)).toHaveCount(5);
  await mcp.callTool("tandem_save", {});
  expect(saved()).toBe(
    `${DOC}\nThen $a*b*c$ and $2x_i+_j$ but $5 *bold* text.\n\n$$\nE = mc^2\n$$\n\nAfter.\n`,
  );
});

test("a comment on a formula marks the drawing, and a click on it opens the comment", async ({
  page,
}) => {
  const text = String.raw`$\{x \in \mathbb{R}\}$`;
  const found = (await mcp.callTool("tandem_search", { query: text })) as {
    data: { matches: { from: number; to: number }[] };
  };
  const { from, to } = found.data.matches[0];
  await mcp.callTool("tandem_comment", { from, to, text: "Which reals?" });
  const end = (await mcp.callTool("tandem_search", { query: "The end." })) as typeof found;
  await mcp.callTool("tandem_comment", {
    from: end.data.matches[0].from,
    to: end.data.matches[0].to,
    text: "Shorter",
    suggestedText: "End.",
  });
  // The desktop app's content policy refuses `style` attributes set by a script.
  await page.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      const policy = document.createElement("meta");
      policy.httpEquiv = "Content-Security-Policy";
      policy.content = "style-src-attr 'none'";
      document.head.append(policy);
    });
  });
  await openEditor(page);
  const mark = page.locator("[data-testid=math-drawn] [data-annotation-id]");
  await expect(mark).toHaveCount(1);
  await expect(mark).not.toHaveCSS("border-bottom-style", "none");
  const id = await mark.getAttribute("data-annotation-id");
  // Solo fades a comment's mark once: the cards' own fade must not add to it.
  await page.getByTestId("mode-solo-btn").click();
  for (const one of [mark, page.locator(".tandem-editor .tandem-suggestion")]) {
    await expect(one).toHaveCSS("opacity", "0.45");
    await expect(one).toHaveCSS("filter", "none");
  }
  await page.getByTestId("mode-tandem-btn").click();
  await mark.click();
  await expect(
    page.locator(`[data-annotation-id="${id}"].tandem-annotation-active`),
  ).not.toHaveCount(0);
});

test("a formula that fits has nothing to scroll", async ({ page }) => {
  // Playwright's Chromium hides scrollbars; Windows would draw one under each of these.
  const formulas = [
    "x_i",
    "a_{ij}",
    "2x_i+_j",
    String.raw`\sqrt{x}`,
    String.raw`\hat{y}_j`,
    String.raw`\sqrt[3]{x_{i_j}}`,
    "x^2",
  ];
  fs.writeFileSync(filePath, formulas.map((f) => `Say $${f}$ now.\n`).join("\n"), "utf-8");
  await mcp.callTool("tandem_open", { filePath, force: true });
  await openEditor(page);
  await expect(drawn(page)).toHaveCount(formulas.length);
  const over = () =>
    drawn(page).evaluateAll((all) => all.map((e) => e.scrollWidth - e.clientWidth));
  for (const size of ["13px", "16px", "24px"]) {
    await page
      .locator(".tandem-editor")
      .first()
      .evaluate((e, s) => {
        (e as HTMLElement).style.setProperty("--tandem-editor-font-size", s);
      }, size);
    expect(await over()).toEqual(formulas.map(() => 0));
  }
});

test("Enter at the end of a block shows the new line at once", async ({ page }) => {
  await openEditor(page);
  await drawn(page).last().click();
  const source = page.locator(".math-editing");
  const height = async () => (await source.boundingBox())?.height ?? 0;
  const before = await height();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect.poll(height).toBeGreaterThan(before + 10);
  await page.keyboard.type("+ x");
  expect(await source.textContent()).toMatch(/\\end\{pmatrix\}\n\+ x$/);
});

test("a formula wider than the page scrolls in its own box, on the line's baseline", async ({
  page,
}) => {
  const long = String.raw`\frac{${"a+".repeat(80)}a}{b}`;
  fs.writeFileSync(filePath, `x $y$ z\n\nw $${long}$ v\n`, "utf-8");
  await mcp.callTool("tandem_open", { filePath, force: true });
  await openEditor(page);
  await expect(drawn(page)).toHaveCount(2);
  const m = await page.evaluate(() => {
    const [small, wide] = [...document.querySelectorAll<HTMLElement>("[data-testid=math-drawn]")];
    const scroller = [wide, ...wide.querySelectorAll<HTMLElement>("*")].find(
      (e) => getComputedStyle(e).overflowX === "auto" && e.scrollWidth > e.clientWidth,
    );
    // An empty inline block sits on the baseline.
    const base = (e: Element) => {
      const probe = document.createElement("span");
      probe.style.cssText = "display:inline-block;width:1px;height:1px";
      e.after(probe);
      const y = probe.getBoundingClientRect().bottom;
      probe.remove();
      return y;
    };
    const inner = small.querySelector(".katex-html .katex-base") as Element;
    return {
      scrolls: !!scroller,
      off: Math.abs(base(small) - base(inner.lastElementChild as Element)),
    };
  });
  expect(m.scrolls).toBe(true);
  expect(m.off).toBeLessThan(1);
});

test("a drawn formula's own line ends never show, whatever the setting says", async ({ page }) => {
  fs.writeFileSync(filePath, "The $a\n    + b\n    + c$ sum.\n", "utf-8");
  await mcp.callTool("tandem_open", { filePath, force: true });
  await openEditor(page);
  const paragraph = page.locator(".tandem-editor p").first();
  const height = async () => (await paragraph.boundingBox())?.height ?? 0;
  await expect(drawn(page)).toHaveCount(1);
  const before = await height();
  await page.evaluate(() => {
    document.querySelector(".tandem-editor")?.parentElement?.classList.add("show-soft-breaks");
  });
  expect(await height()).toBeCloseTo(before, 0);
});
