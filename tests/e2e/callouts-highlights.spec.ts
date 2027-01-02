/**
 * Callouts and `==marked==` words in a Markdown document: where they stand on screen, the
 * caret through their hidden signs, and a file that stays as it was written.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { CALLOUT_LOOKS } from "../../src/shared/callout";
import { cleanupAllOpenDocuments, cleanupFixtureDir, McpTestClient } from "./helpers";

const DOC = `# Trip

The caret rests here.

> [!warning] Passport
> Check the **date** before you go,
> and take a copy.

> [!my-kind]
> No title, so its name stands there.

Some ==marked words== and ==🔵 blue ones== too.

> An ordinary quote.
`;

let mcp: McpTestClient;
let dir: string;
const note = () => path.join(dir, "Trip.md");

async function openNote(page: Page, text: string): Promise<void> {
  fs.writeFileSync(note(), text);
  await mcp.callTool("tandem_open", { filePath: note() });
  await page.goto("/");
  await expect(page.locator(".tandem-editor .callout").first()).toBeVisible({ timeout: 15_000 });
}

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-callouts-"));
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(dir);
});

const box = async (page: Page, selector: string) => {
  const found = await page.locator(selector).first().boundingBox();
  if (!found) throw new Error(`${selector} is not on screen`);
  return found;
};
/** What the caret stands before and after, in the document's own text. */
const caretAt = (page: Page) =>
  page.evaluate(() => {
    const s = getSelection();
    return [s?.anchorNode?.textContent, s?.anchorOffset];
  });

test("a callout's title has a line of its own, and nothing moves when its marker shows", async ({
  page,
}) => {
  await openNote(page, DOC);
  const first = ".callout >> nth=0";
  const title = await box(page, `${first} >> .callout-title`);
  const strong = await box(page, `${first} >> strong`);
  expect(strong.y).toBeGreaterThanOrEqual(title.y + title.height - 1);
  const icon = await page
    .locator(`${first} >> .callout-icon`)
    .evaluate((e) => getComputedStyle(e, "::before").width);
  expect(Number.parseFloat(icon)).toBeGreaterThan(12);

  const before = await box(page, first);
  await page
    .locator(".callout-title")
    .first()
    .click({ position: { x: 1, y: 8 } });
  await page.keyboard.press("Home");
  await expect(page.locator(".callout-source").first()).toBeVisible();
  const after = await box(page, first);
  expect([after.y, after.height]).toEqual([before.y, before.height]);
});

test("the caret goes through the hidden signs by the arrow keys", async ({ page }) => {
  await openNote(page, DOC);
  await page
    .locator(".md-mark")
    .first()
    .click({ position: { x: 20, y: 8 } });
  await expect(page.locator(".md-mark").first()).toHaveText("==marked words==");
  await page.keyboard.press("Home");
  await expect(page.locator(".md-mark").first()).toHaveText("marked words");
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
  await expect(page.locator(".md-mark").first()).toHaveText("==marked words==");
  const seen = new Set<string>();
  for (let i = 0; i < 17; i++) {
    seen.add(JSON.stringify(await caretAt(page)));
    await page.keyboard.press("ArrowRight");
  }
  expect(seen.size).toBe(17);
  await expect(page.locator(".md-mark").first()).toHaveText("marked words");
});

test("the file stays as it was written, and the words typed in are saved", async ({ page }) => {
  await openNote(page, DOC);
  for (const spot of [".callout-title", ".md-mark", ".callout-name"]) {
    await page.locator(spot).first().click({ force: true });
  }
  await mcp.callTool("tandem_save", {});
  expect(fs.readFileSync(note(), "utf-8")).toBe(DOC);
  await page.locator(".callout-title").first().click();
  await page.keyboard.press("End");
  await page.keyboard.type(" and ==visa==");
  await expect
    .poll(async () => {
      await mcp.callTool("tandem_save", {});
      return fs.readFileSync(note(), "utf-8");
    })
    .toBe(DOC.replace("Passport", "Passport and ==visa=="));
});

test("the slash menu starts a callout, and a kind typed over it changes the box", async ({
  page,
}) => {
  await openNote(page, `${DOC}\nLast line.\n`);
  await page.getByText("Last line.").click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/callout");
  await page.getByRole("option", { name: /Callout/ }).click();
  await page.keyboard.type("words");
  await expect(page.locator(".callout")).toHaveCount(3);
  await expect(page.locator(".callout").last()).toHaveAttribute("data-callout", "note");
  // A space left after the marker would make it a plain quote in Obsidian.
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("End");
  await page.keyboard.type(" ");
  await page.keyboard.press("ArrowDown");
  await expect
    .poll(async () => {
      await mcp.callTool("tandem_save", {});
      return fs.readFileSync(note(), "utf-8");
    })
    .toMatch(/Last line\.\n\n> \[!note\]\n>\n> words\n/);
});

test("every kind, color, and theme", async ({ page }, info) => {
  const kinds = CALLOUT_LOOKS.map(
    (k, i) => `> [!${k}]${i % 2 ? ` A title for ${k}` : ""}\n> Words with a [link](a.md).\n`,
  );
  const marks = "==none== ==🔴red== ==🟠orange== ==🟡yellow== ==🟢green== ==🔵blue== ==🟣purple==";
  const nested = "> [!note] Out\n> ==marked== here\n>\n> > [!tip] In\n> > words\n>\n> > plain\n";
  await openNote(page, `${marks}\n\n${nested}\n${kinds.join("\n")}`);
  await expect(page.locator(".callout")).toHaveCount(CALLOUT_LOOKS.length + 2);
  for (const theme of ["light", "warm", "dark", "console"]) {
    await page.evaluate((t) => {
      document.documentElement.dataset.theme = t;
    }, theme);
    const grounds = await page.locator(".callout").evaluateAll((all) =>
      all.map((e) => {
        const { backgroundColor, color } = getComputedStyle(e);
        return backgroundColor !== color && backgroundColor !== "rgba(0, 0, 0, 0)";
      }),
    );
    expect(grounds, theme).not.toContain(false);
    if (process.env.SHOTS) {
      await page.screenshot({ path: path.join(process.env.SHOTS, `${theme}.png`) });
      await page.locator(".callout").last().scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(process.env.SHOTS, `${theme}-2.png`) });
      await page.locator(".md-mark").first().scrollIntoViewIfNeeded();
    }
  }
  expect(info.errors).toEqual([]);
});
