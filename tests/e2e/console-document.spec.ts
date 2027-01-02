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
        "copy as .pmd",
        async () => {
          await command("Save a copy as Portable");
          await expect(page.getByTestId("pmd-copy-report")).toBeVisible({ timeout: 20_000 });
        },
        ".console-window",
      ],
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

for (const colors of COLOR_SETS) {
  test(`the chat's header names who answers, with its keys clear of the frame (${colors})`, async ({
    page,
  }) => {
    await page.route("**/api/models/chat-answerer", (route) =>
      route.fulfill({
        json: { answerer: "local", runGeneration: "x", localModelState: "usable", localSince: 1 },
      }),
    );
    await boot(page, colors);
    await openChat(page);
    const head = page.locator(".console-chat-head");
    await expect(head).toHaveText("Chat: Local model");
    await page.getByTestId("chat-composer-input").fill("Hello");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("clear-chat-btn")).toBeVisible();

    for (const width of [200, 288, 420]) {
      const bad = await page.getByTestId("chat-panel").evaluate((panel, w) => {
        panel.style.cssText += `;width:${w}px;height:600px;max-width:none;flex:none`;
        const row = panel.querySelector(".chat-head-row") as HTMLElement;
        // A long first key too, which makes the row wrap in a narrow panel.
        if (!row.querySelector(".long")) {
          const long = row.querySelector("button")?.cloneNode(true) as HTMLElement;
          long.classList.add("long");
          long.textContent = "Turn off Tandem's Claude";
          row.prepend(long);
        }
        const box = (el: Element) => el.getBoundingClientRect();
        const [name, ...bars] = [...panel.querySelectorAll(".console-chat-head > *")];
        const keys = [...row.querySelectorAll("button")];
        const stem = box(row).left + 12;
        const list = panel.querySelector(".chat-head-row ~ div:not(.chat-owner-line)");
        return [
          box(name).right > box(row).right + 0.5 && "name past the edge",
          box(name).bottom > box(bars[2]).top + 0.5 && "name on a bar",
          ...keys.flatMap((key) => [
            box(key).left < stem && "key on the stem",
            box(key).right > box(row).right + 0.5 && "key past the edge",
            box(key).top < box(bars[7]).bottom && "key on a bar",
            list && box(key).bottom > box(list).top && "key on the messages",
          ]),
        ].filter(Boolean);
      }, width);
      expect(bad, `${width}px`).toEqual([]);
    }

    for (const [height, shown] of [
      [360, true],
      [359, false],
    ] as const) {
      await page
        .getByTestId("chat-panel")
        .evaluate((panel, h) => void (panel.style.height = `${h}px`), height);
      await expect(head).toBeVisible({ visible: shown });
    }
  });
}

/** Slate's frame against what it runs beside, from the page's own boxes. */
const slateFrame = (page: Page) =>
  page.evaluate(() => {
    const box = (selector: string) => {
      const el = document.querySelector(selector);
      if (!el || el.getClientRects().length === 0) return null;
      const { left, right, top, bottom } = el.getBoundingClientRect();
      return { left, right, top, bottom };
    };
    return {
      line: box(".console-doc-line"),
      thumb: box(".console-doc-line > div"),
      wrapMargin: getComputedStyle(document.querySelector(".editor-column-wrap")!).marginLeft,
      rail: box(".rail-full-left")!,
      right: box(".rail-shell-right")!,
      readout: box(".console-readout"),
      heading: box(".tiptap h1")!,
      footer: box(".status-dock")!,
      tabs: document.querySelector("[data-testid='tab-scroll-container']")!.clientWidth,
    };
  });

test("Slate draws a line round the document that touches nothing", async ({ page }) => {
  fs.appendFileSync(path.join(dir, "station.md"), "\nMore.\n".repeat(60));
  await mcp.callTool("tandem_open", { filePath: path.join(dir, "station.md"), force: true });
  await boot(page, "slate");
  for (const [width, height] of [
    [1440, 900],
    [1920, 1080],
    [1100, 760],
  ]) {
    await page.setViewportSize({ width, height });
    await nextFrames(page);
    const at = `${width}x${height}`;
    const frame = await slateFrame(page);
    const { line, thumb } = frame;
    if (!line || !thumb || !frame.readout) throw new Error(`no line at ${at}`);
    expect(thumb.left, at).toBeGreaterThan(frame.rail.right);
    expect(thumb.right + 6, at).toBeLessThan(frame.heading.left);
    expect(line.top, at).toBeLessThan(frame.readout.top);
    expect(line.right, at).toBeLessThan(frame.right.left);
    expect(line.bottom, at).toBeLessThan(frame.footer.top);
    // It must not take a click meant for the arrow that folds a heading.
    await page.locator(".tiptap h1").hover();
    const arrow = page.locator(".tiptap h1 button, .tiptap h1 [role='button']").first();
    await arrow.click();
    await expect(page.locator(".tiptap h4")).toBeHidden();
    await arrow.click();
    await expect(page.locator(".tiptap h4")).toBeVisible();
  }

  // The thicker part goes down with the document, and stays on the line.
  const scroll = page.getByTestId("editor-scroll-container");
  await scroll.evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(page.locator(".console-progress > span")).toHaveText("0% read");
  const start = (await slateFrame(page)).thumb!;
  await scroll.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(page.locator(".console-progress > span")).toHaveText("100% read");
  const end = await slateFrame(page);
  expect(end.thumb!.top).toBeGreaterThan(start.top + 200);
  expect(end.thumb!.bottom).toBeLessThan(end.line!.bottom - 20);
});

test("Slate's frame stays out of narrow windows, the source, and Classic", async ({ page }) => {
  await boot(page, "slate");
  await expect(page.locator(".console-doc-line")).toBeVisible();
  await page.setViewportSize({ width: 900, height: 700 });
  await nextFrames(page);
  expect(await slateFrame(page)).toMatchObject({ line: null, wrapMargin: "0px" });

  await page.setViewportSize({ width: 1440, height: 900 });
  await nextFrames(page);
  const slate = await slateFrame(page);
  await page.getByRole("button", { name: "Source" }).first().click();
  await expect(page.locator(".console-doc-line")).toHaveCount(0);

  const classic = await page.context().newPage();
  await boot(classic);
  const other = await slateFrame(classic);
  expect(other).toMatchObject({ line: null, wrapMargin: "0px" });
  // The top bar's extra pieces take only what the tabs leave.
  await expect.poll(async () => (await slateFrame(classic)).tabs).toBe(slate.tabs);
  expect(await css(classic.locator(".title-bar-center > div").first(), "content", "::before")).toBe(
    "none",
  );
});

test("Slate's dark panels stay readable with no headings", async ({ page }) => {
  const headed = path.join(dir, "headed.md");
  fs.writeFileSync(headed, "# Station\n\n## Second\n\nText.\n");
  await mcp.callTool("tandem_open", { filePath: headed });
  await boot(page, "slate");
  const row = page.locator(".outline-item:not([aria-current])").first();
  expect(await css(row, "background-color")).toBe(await token(page, "--tandem-lcars-panel"));
  const filePath = path.join(dir, "plain.md");
  fs.writeFileSync(filePath, "Only a line.\n");
  await mcp.callTool("tandem_open", { filePath });
  await expect(page.getByText("No headings")).toBeVisible();
  const { violations } = await new AxeBuilder({ page })
    .include(".rail-full-left")
    .withRules(["color-contrast"])
    .analyze();
  expect(violations.flatMap((v) => v.nodes.map((n) => n.target.join()))).toEqual([]);
});
