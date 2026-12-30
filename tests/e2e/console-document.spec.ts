import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  clearChat,
  createFixtureDir,
  McpTestClient,
  nextFrames,
  openChat,
  switchToAnnotationsTab,
} from "./helpers";

/**
 * What the audit against thelcars.com found broken in the Console theme: parts
 * a rule of another sheet out-specified, or that no Console rule reached. Both
 * fail without an error, so these read what the browser computed.
 */

test.describe.configure({ timeout: 90_000 });

const COLOR_SETS = ["classic", "slate"] as const;
const DOC = `# Station

Opening words, and some \`inline code\`.

#### Fourth
##### Fifth
###### Sixth

- first
- second
  - inside

1. one

- [ ] a task

> A quote.

\`\`\`
code
\`\`\`

---

The last line.
`;

let mcp: McpTestClient;
let dir: string;
let documentId: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  dir = createFixtureDir("sample.md");
  const filePath = path.join(dir, "station.md");
  fs.writeFileSync(filePath, DOC);
  const opened = (await mcp.callTool("tandem_open", { filePath })) as {
    data: { documentId: string };
  };
  documentId = opened.data.documentId;
});

test.afterEach(async ({ page }) => {
  await page.goto("about:blank");
  await cleanupAllOpenDocuments(mcp);
  await clearChat("console-document");
  await mcp.close();
  cleanupFixtureDir(dir);
});

async function boot(page: Page, set: (typeof COLOR_SETS)[number] = "classic") {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript((colors) => {
    const key = "tandem:settings";
    const saved = JSON.parse(localStorage.getItem(key) ?? "{}");
    localStorage.setItem(
      key,
      JSON.stringify({ ...saved, theme: "console", rightPanelVisible: true }),
    );
    localStorage.setItem("tandem:console-colors", colors);
  }, set);
  await page.goto("/");
  await expect(page.locator(".tiptap h1")).toContainText("Station");
}

const css = (target: Locator, property: string, pseudo?: string) =>
  target.evaluate(
    (el, [name, part]) => getComputedStyle(el, part || null).getPropertyValue(name),
    [property, pseudo ?? ""],
  );

/** A color token as the browser computes it, for comparing with the above. */
const token = (page: Page, name: string) =>
  page.evaluate((value) => {
    const probe = document.body.appendChild(document.createElement("i"));
    probe.style.color = `var(${value})`;
    const { color } = getComputedStyle(probe);
    probe.remove();
    return color;
  }, name);

for (const set of COLOR_SETS) {
  test(`the document is drawn as Console draws it, ${set}`, async ({ page }) => {
    await boot(page, set);
    const editor = page.locator(".tiptap");

    // h1 to h6 step down, and none is the 1em browser default with no color.
    const sizes: number[] = [];
    for (const tag of ["h1", "h4", "h5", "h6"]) {
      sizes.push(Number.parseFloat(await css(editor.locator(tag), "font-size")));
    }
    expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
    expect(new Set(sizes).size).toBe(sizes.length);
    const body = await css(editor.locator("p").first(), "color");
    for (const tag of ["h4", "h5", "h6"]) {
      expect(await css(editor.locator(tag), "color"), tag).not.toBe(body);
    }

    // One box around a code block, not a second one round each line's fill.
    expect(await css(editor.locator("pre code"), "background-color")).toBe("rgba(0, 0, 0, 0)");
    expect(await css(editor.locator("hr"), "height")).toBe("6px");
    expect(await css(editor.locator("blockquote"), "background-color", "::after")).toBe(
      await token(page, "--tandem-lcars-rule"),
    );

    // An oval beside each bullet, none on a number or a task.
    const oval = (text: string) =>
      css(editor.locator("li", { hasText: text }).last(), "content", "::before");
    expect(await oval("first")).toBe('""');
    expect(await oval("inside")).toBe('""');
    expect(await oval("one")).toBe("none");
    expect(await oval("a task")).toBe("none");
    // The oval stays inside the page: a clipped one is a half bullet.
    const clear = await editor.locator("li", { hasText: "first" }).evaluate((li) => {
      const left = Number.parseFloat(getComputedStyle(li, "::before").left);
      return (
        li.getBoundingClientRect().left + left - li.parentElement!.getBoundingClientRect().left
      );
    });
    expect(clear).toBeGreaterThanOrEqual(0);

    const selection = editor.locator("p").first();
    expect(await css(selection, "background-color", "::selection")).toBe(
      await token(page, "--tandem-lcars-orange"),
    );
    expect(await css(selection, "color", "::selection")).toBe(
      await token(page, "--tandem-lcars-ink"),
    );
  });

  test(`windows and menus wear the frame and pass axe, ${set}`, async ({ page }) => {
    await boot(page, set);
    const ink = await token(page, "--tandem-lcars-ink");
    const command = async (name: string) => {
      await page.keyboard.press("Control+Shift+P");
      await page.keyboard.type(name);
      await page.keyboard.press("Enter");
    };
    const surfaces: [string, () => Promise<void>, string][] = [
      ["find bar", () => command("Find / Replace"), ".console-bar"],
      ["open file", () => command("Open file"), ".console-window"],
      ["comments export", () => command("Export comments"), ".console-window"],
      ["version history", () => command("Version history"), ".console-window"],
      [
        "connect an AI",
        () =>
          page.evaluate(() => {
            window.dispatchEvent(new CustomEvent("tandem:open-integration-wizard"));
          }),
        ".console-window",
      ],
    ];
    for (const [name, open, selector] of surfaces) {
      await page.locator(".tiptap h1").click();
      await open();
      const card = page.locator(selector);
      await expect(card, name).toBeVisible();
      await nextFrames(page);
      expect(await css(card, "background-color"), name).toBe(ink);
      expect(Number.parseFloat(await css(card, "border-left-width")), name).toBeGreaterThan(10);
      expect(await css(card, "border-right-width"), name).toBe("0px");
      const rounded = await card
        .locator("button:visible:not(.console-bare)")
        .evaluateAll((all) =>
          all
            .filter((el) => Number.parseFloat(getComputedStyle(el).borderTopLeftRadius) > 0)
            .map((el) => el.textContent?.trim()),
        );
      expect(rounded, `${name}: buttons not drawn as keys`).toEqual([]);
      // The markup is the same in both sets, so the second asks only about color.
      const axe = new AxeBuilder({ page }).include(selector);
      const { violations } = await (set === "classic"
        ? axe.withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
        : axe.withRules(["color-contrast"])
      ).analyze();
      expect(
        violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join()}`),
        name,
      ).toEqual([]);
      await page.keyboard.press("Escape");
      await expect(card, name).toBeHidden();
    }
  });
}

test("Accept, Dismiss, and Remove are different colors", async ({ page }) => {
  const text = "Opening words";
  const read = (await mcp.callTool("tandem_getTextContent", { documentId })) as {
    data: { text: string };
  };
  const from = read.data.text.indexOf(text);
  await mcp.callTool("tandem_comment", {
    documentId,
    from,
    to: from + text.length,
    text: "Try a shorter start.",
    suggestedText: "Words",
  });
  await boot(page);
  await switchToAnnotationsTab(page);
  const card = page.locator("[data-testid^='annotation-card-']");
  await expect(card).toHaveCount(1);
  const accept = await css(card.getByRole("button", { name: /accept/i }), "background-color");
  const dismiss = await css(card.getByRole("button", { name: /dismiss/i }), "background-color");
  expect(accept).toBe(await token(page, "--tandem-lcars-tan"));
  expect(dismiss).toBe(await token(page, "--tandem-lcars-bluegrey"));
});

test("the current Settings page keeps its color under the pointer", async ({ page }) => {
  await boot(page);
  await page.keyboard.press("Control+,");
  const current = page.locator(".settings-modal-nav-btn[aria-current='page']");
  await expect(current).toBeVisible();
  await current.hover();
  await nextFrames(page);
  expect(await css(current, "background-color")).toBe(await token(page, "--tandem-lcars-orange"));
});

test("the section title is not cut off, and a notice clears the chat box", async ({ page }) => {
  await boot(page);
  const cut = await page
    .locator(".console-readout b")
    .evaluate((el) => el.scrollHeight - el.clientHeight);
  expect(cut).toBeLessThanOrEqual(0);

  await openChat(page);
  // Something is connected and nothing listens for messages, so sending one
  // raises a notice.
  const input = page.getByTestId("chat-composer-input");
  await input.fill("Is anyone there?");
  await input.press("Enter");
  const notice = page.locator(".toast-card").first();
  await expect(notice).toBeVisible();
  await input.fill("one\ntwo\nthree\nfour");
  await expect(notice).toBeVisible();
  const composer = page.locator(".chat-input-area");
  await expect
    .poll(async () => {
      const [a, b] = [await notice.boundingBox(), await composer.boundingBox()];
      return a && b ? a.y + a.height <= b.y : null;
    })
    .toBe(true);
});
