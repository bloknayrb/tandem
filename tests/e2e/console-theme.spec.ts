import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  clearChat,
  createFixtureDir,
  McpTestClient,
  selectTextStable,
} from "./helpers";

/**
 * The Console theme easter egg, end to end: seven clicks on the brand mark
 * reveal the Console swatch, choosing it applies `data-theme="console"`, and
 * the choice survives a reload. Unit specs cover the counter's edges
 * (tests/client/console-unlock.svelte.test.ts); this is the only place the
 * real title bar, the brand menu's outside-click dismissal and the theme
 * effect run together.
 *
 * Every click from the second on closes the menu (mousedown outside the
 * popover) and reopens it, so the menu is open after any number of clicks.
 * Nothing here asserts an open/closed parity.
 */

test.describe.configure({ timeout: 90_000 });

const BRAND = "[data-testid='titlebar-brand-menu']";
const CONSOLE_SWATCH = "[data-testid='brand-menu-theme-console']";

async function boot(page: Page) {
  await page.goto("/");
  await page.locator(BRAND).waitFor({ state: "visible", timeout: 15_000 });
}

test("seven brand-mark clicks unlock Console, and choosing it applies the theme", async ({
  page,
}) => {
  await boot(page);
  await page.evaluate(() => {
    localStorage.removeItem("tandem:console-unlocked");
  });

  await page.locator(BRAND).click();
  await expect(page.locator(CONSOLE_SWATCH)).toHaveCount(0);
  await page.keyboard.press("Escape");

  for (let i = 0; i < 7; i++) await page.locator(BRAND).click();

  // The toast and its live-region announcement both carry the text.
  await expect(page.getByText("Console theme unlocked.", { exact: false }).first()).toBeVisible();
  await expect(page.locator(CONSOLE_SWATCH)).toBeVisible();
  await page.locator(CONSOLE_SWATCH).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "console");

  await page.reload();
  await page.locator(BRAND).waitFor({ state: "visible", timeout: 15_000 });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "console");
  await page.locator(BRAND).click();
  await expect(page.locator(CONSOLE_SWATCH)).toHaveAttribute("aria-checked", "true");
});

test("the Tandem menu offers Console's color sets while Console is on", async ({ page }) => {
  await boot(page);
  await page.evaluate(() => localStorage.setItem("tandem:console-unlocked", "1"));
  await page.reload();
  const slate = page.getByTestId("brand-menu-console-colors-slate");
  const classic = page.getByTestId("brand-menu-console-colors-classic");

  await page.locator(BRAND).click();
  await page.getByTestId("brand-menu-theme-dark").click();
  await page.locator(BRAND).click();
  await expect(page.locator(CONSOLE_SWATCH)).toBeVisible();
  await expect(slate).toHaveCount(0);
  await page.locator(CONSOLE_SWATCH).click();

  await page.locator(BRAND).click();
  await expect(classic).toHaveAttribute("aria-checked", "true");
  await slate.press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-console-colors", "slate");
  await expect(page.getByTestId("titlebar-brand-menu-popover")).toBeHidden();
  await expect(page.locator(BRAND)).toBeFocused();

  await page.reload();
  await page.locator(BRAND).click();
  await expect(slate).toHaveAttribute("aria-checked", "true");
  await expect(classic).toHaveAttribute("aria-checked", "false");
  await page.getByTestId("brand-menu-settings").click();
  await page.getByTestId("settings-modal-tab-appearance").click();
  await expect(page.getByTestId("console-colors-slate-btn")).toHaveAttribute(
    "aria-checked",
    "true",
  );
});

test("Console moves existing controls and keeps the outline actions and selection operable", async ({
  page,
}) => {
  const dir = createFixtureDir("sample.md");
  const mcp = new McpTestClient();
  await mcp.connect();
  try {
    await mcp.callTool("tandem_open", { filePath: path.join(dir, "sample.md") });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(() => {
      const key = "tandem:settings";
      localStorage.setItem(
        key,
        JSON.stringify({
          ...JSON.parse(localStorage.getItem(key) ?? "{}"),
          theme: "console",
          formattingBarVisible: true,
          leftPanelVisible: false,
          rightPanelVisible: true,
          railHoverReveal: true,
        }),
      );
    });
    await boot(page);
    await expect(page.locator(".tiptap p").first()).toContainText("first paragraph");
    const readout = page.locator(".console-readout");
    await expect(readout).toContainText("Section 01");
    await expect(readout).toContainText("Test Document");
    await expect(readout).toContainText("37 words");
    // Safari and older Chromium measure `position: fixed` children, the link
    // editor among them, from a size container. This engine does not, so check
    // the cause: nothing around the editor may be one.
    expect(
      await page.locator(".tiptap").evaluate((el) => {
        const found: string[] = [];
        for (let up = el.parentElement; up; up = up.parentElement) {
          if (getComputedStyle(up).containerType !== "normal") found.push(up.className);
        }
        return found;
      }),
    ).toEqual([]);
    const footer = page.locator(".console-footer");
    await expect(footer).toBeVisible();
    await expect(page.getByTestId("mode-toggle")).toHaveCount(1);
    await expect(page.locator(".status-dock").getByTestId("mode-toggle")).toBeVisible();
    await expect(page.locator(".outline-item").first()).toHaveCSS("text-transform", "none");

    await expect(page.getByTestId("panel-edge-collapse-left")).toHaveCount(0);
    await page.keyboard.press("Alt+Shift+ArrowLeft");
    await expect(page.getByTestId("outline-panel")).toBeVisible();
    await expect(page.getByTestId("peek-strip-left")).toBeHidden();
    const outlineWidth = await page
      .getByTestId("left-outline-rail")
      .evaluate((el) => el.style.width);
    for (const selector of [".title-bar-spacer-fixed", ".console-elbow"]) {
      const width = await page
        .locator(selector)
        .evaluate((el) => getComputedStyle(el, "::before").borderLeftWidth);
      expect(width).toBe(outlineWidth);
    }

    // Compare painted bands, not just button boxes. A black bottom border
    // used to shorten the active heading and mute keys at Windows scaling.
    const frame = await page.evaluate(() => {
      const title = document.querySelector(".title-bar-spacer-fixed")!;
      const dock = document.querySelector(".status-dock")!;
      const upper = getComputedStyle(title, "::before");
      const lower = getComputedStyle(dock.querySelector(".console-elbow")!, "::before");
      const bounds = (selector: string) => {
        const { top, height } = document.querySelector(selector)!.getBoundingClientRect();
        return [top, height];
      };
      const bottomHeight = parseFloat(lower.borderBottomWidth);
      return {
        upper: [
          title.getBoundingClientRect().top + parseFloat(upper.top),
          parseFloat(upper.borderTopWidth),
        ],
        tab: bounds(".tab-pill"),
        add: bounds(".tab-add-pill"),
        menu: bounds(".brand-btn"),
        lower: [dock.getBoundingClientRect().bottom - bottomHeight, bottomHeight],
        mode: bounds(".mode-toggle"),
      };
    });
    expect(frame.tab).toEqual(frame.upper);
    expect(frame.add).toEqual(frame.upper);
    expect(frame.menu).toEqual(frame.upper);
    await expect(page.locator(BRAND)).toHaveText("Tandem menu");
    expect(frame.mode).toEqual(frame.lower);

    // The entire segmented strip is a single opener. Its display rules must
    // yield to the floating layer before the user pins the panel again.
    const strip = page.getByTestId("peek-strip-right");
    await page.mouse.move(700, 400);
    await page.keyboard.press("Alt+Shift+ArrowRight");
    await expect(strip).toBeVisible();
    await expect(strip.locator(".peek-label")).toHaveCSS("opacity", "1");
    await expect(strip.locator(".console-peek-chat")).toBeVisible();
    await strip.hover();
    await expect(page.getByTestId("rail-float-right")).toBeVisible();
    await expect(strip).toBeHidden();
    await page.mouse.move(700, 400);
    await page.locator(".tiptap").click();
    await expect(strip).toBeVisible();
    await strip.click();
    await expect(page.getByTestId("panel-edge-collapse-right")).toBeVisible();
    await expect(strip).toBeHidden();

    const region = (selector: string) =>
      page
        .locator(selector)
        .first()
        .evaluate((el) => {
          const r = el.getBoundingClientRect();
          const target = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
          return target
            ?.closest("[data-tauri-drag-region]")
            ?.getAttribute("data-tauri-drag-region");
        });
    await expect.poll(() => region(".title-bar-spacer-fixed")).toBe("");
    expect(await region(BRAND)).toBe("false");
    expect(await region(".tab-pill")).toBe("false");
    expect(await region(".tab-add-pill")).toBe("false");
    await page.locator(BRAND).click();
    const menu = page.getByTestId("titlebar-brand-menu-popover");
    await expect(menu).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("End");
    await expect(menu.getByTestId("brand-menu-shortcuts")).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(menu.getByTestId("brand-menu-settings")).toBeFocused();
    for (const colors of ["slate", "classic"]) {
      await page.keyboard.press("ArrowUp");
      await expect(menu.getByTestId(`brand-menu-console-colors-${colors}`)).toBeFocused();
    }
    await page.keyboard.press("ArrowUp");
    await expect(menu.locator(CONSOLE_SWATCH)).toBeFocused();
    await page.keyboard.press("Escape");

    for (const [action, modal] of [
      ["Commands", "command-palette"],
      ["Shortcuts", "help-modal"],
      ["Settings", "settings-modal-scrim"],
    ] as const) {
      const button = footer.getByRole("button", { name: new RegExp(action, "i") });
      await button.click();
      await expect(page.getByTestId(modal)).toBeVisible();
      if (action === "Settings") {
        // Its taller rows must still fit all twelve pages without scrolling.
        const list = page.locator(".settings-modal-sidebar-nav");
        expect(await list.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(
          0,
        );
        await page.getByTestId("settings-modal-tab-notifications").click();
        const sound = page.getByRole("checkbox", { name: "Console sounds" });
        const volume = page.getByRole("slider", { name: "Console sounds volume" });
        await expect(sound).toBeChecked();
        await expect(volume).toBeEnabled();
        await sound.uncheck();
        await expect(volume).toBeDisabled();
        await sound.check();
      }
      if (action === "Commands") {
        await expect(page.getByTestId(modal).getByText("Toggle left panel")).toHaveCount(0);
      }
      await page.keyboard.press("Escape");
      await expect(page.getByTestId(modal)).toBeHidden();
      if (action === "Settings") {
        await expect(button).toBeFocused();
        // Safari leaves focus on the body when a button is clicked.
        await button.evaluate((el: HTMLButtonElement) => {
          el.blur();
          el.click();
        });
        await expect(page.getByTestId(modal)).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(page.getByTestId(modal)).toBeHidden();
        await expect(button).toBeFocused();
      }
    }
    // The outline is pinned here, so its shortcut says why nothing moved.
    await page.keyboard.press("Alt+Shift+ArrowLeft");
    await expect(
      page.getByText("The outline stays open in the Console theme.").first(),
    ).toBeVisible();
    for (const name of ["Bold", "Italic", "Strikethrough", "Inline code"]) {
      await expect(page.getByRole("button", { name, exact: true }).first()).toBeAttached();
    }
    await page.locator(".outline-item").nth(1).click();
    await expect(readout).toContainText("Section 02");
    await expect(readout).toContainText("Section One");
    await page.locator(".outline-item").first().click();
    await expect(readout).toContainText("Section 01");
    await page.locator(".tiptap h1").first().click();
    // Too short for the column of keys (console-keys.spec.ts), so this is the row.
    await page.setViewportSize({ width: 1440, height: 700 });
    await expect(page.locator("html")).not.toHaveAttribute("data-console-keys");
    const keys = page.locator(".tandem-fmtbar-wrap .tandem-toolbar-ctl:visible");
    await expect(keys.first()).toBeVisible();
    const edges = await keys.evaluateAll((buttons) =>
      buttons.map((button) => {
        const { top, bottom } = button.getBoundingClientRect();
        return [top, bottom - parseFloat(getComputedStyle(button).borderBottomWidth)];
      }),
    );
    for (const edge of edges) expect(edge).toEqual(edges[0]);

    for (const width of [800, 1199, 1200, 1360, 1440]) {
      await page.setViewportSize({ width, height: 700 });
      const track = page.getByTestId("formatting-bar-track");
      await expect
        .poll(() => track.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeLessThanOrEqual(1);
      const link = track.getByRole("button", { name: "Link", exact: true });
      expect(await link.evaluate((el) => getComputedStyle(el, "::after").content)).toBe(
        width >= 1200 ? '"LINK"' : "none",
      );
      for (const group of ["history", "list"]) {
        const key = track.locator(`[data-console-group="${group}"]`).first();
        if (width < 1360) await expect(key.locator("svg")).toBeVisible();
        else
          expect(await key.evaluate((el) => getComputedStyle(el, "::after").content)).toMatch(
            /[A-Z]/,
          );
      }
      // Link and the color picker require a nonempty selection.
      await page.locator(".tiptap").click();
      await selectTextStable(page.locator(".tiptap p").first());
      await link.click({ trial: true, timeout: 4000 });
      const picker = page.getByTestId("toolbar-highlight-color-toggle");
      await expect(picker).toBeEnabled();
      // Preserve the PM selection through pointer-down (formatting-bar-popovers.spec.ts).
      await picker.dispatchEvent("mousedown");
      const swatches = page.locator(".highlight-picker-popover .highlight-picker-swatch");
      await swatches.first().click({ trial: true, timeout: 4000 });
      await swatches.last().click({ trial: true, timeout: 4000 });
      await page.getByTestId("color-picker-close").click({ timeout: 4000 });
    }
    await page.locator(".tiptap").click();
    await selectTextStable(page.locator(".tiptap p").first());
    await page
      .locator(".selection-popup")
      .getByRole("button", { name: "Note", exact: true })
      .click();
    await expect(page.getByTestId("popup-note-submit")).toHaveAttribute("aria-pressed", "true");
  } finally {
    await page.goto("about:blank");
    await cleanupAllOpenDocuments(mcp);
    await mcp.close();
    cleanupFixtureDir(dir);
  }
});

test("Console chat headers meet their rails even when the byline wraps", async ({ page }) => {
  const dir = createFixtureDir("sample.md");
  const mcp = new McpTestClient();
  await mcp.connect();
  try {
    await mcp.callTool("tandem_open", { filePath: path.join(dir, "sample.md") });
    await page.addInitScript(() => {
      const key = "tandem:settings";
      localStorage.setItem(
        key,
        JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? "{}"), theme: "console" }),
      );
    });
    await boot(page);
    await page.getByTestId("chat-tab").click();
    await page.locator(".chat-textarea").fill("Review this paragraph.");
    await page.locator(".chat-textarea").press("Enter");
    await mcp.callTool("tandem_reply", { text: "The introduction is clear." });
    for (const author of ["user", "claude"]) {
      const bubble = page.locator(`.chat-bubble.${author}`).last();
      await expect(bubble).toBeVisible();
      for (const [width, zoom] of [
        ["auto", "1"],
        ["140px", "1.25"],
        ["140px", "1.5"],
      ]) {
        const gap = await bubble.evaluate(
          (el, size) => {
            Object.assign((el as HTMLElement).style, size);
            const frame = el.getBoundingClientRect();
            const header = el.firstElementChild!.getBoundingClientRect();
            return Math.max(
              Math.abs(header.left - frame.left),
              Math.abs(header.right - frame.right),
            );
          },
          { width, zoom },
        );
        expect(gap).toBe(0);
        const byline = bubble.locator(".chat-byline");
        const lines = await byline.locator("span:first-child").evaluate((sender) => {
          const text = document.createRange();
          text.selectNodeContents(sender);
          return text.getClientRects().length;
        });
        expect(lines).toBe(1);
        await expect(
          bubble.getByRole("button", { name: "Insert into open document" }),
        ).toBeVisible();
      }
    }
  } finally {
    await page.goto("about:blank");
    await clearChat("console-theme");
    await cleanupAllOpenDocuments(mcp);
    await mcp.close();
    cleanupFixtureDir(dir);
  }
});

test("Console keeps scrolling text and the last line above the footer", async ({ page }) => {
  const dir = createFixtureDir();
  const filePath = path.join(dir, "scroll.md");
  writeFileSync(filePath, "A line of text.\n\n".repeat(80) + "Final line.\n", "utf8");
  const mcp = new McpTestClient();
  await mcp.connect();
  try {
    await mcp.callTool("tandem_open", { filePath });
    await page.addInitScript(() => {
      const key = "tandem:settings";
      localStorage.setItem(
        key,
        JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? "{}"), theme: "console" }),
      );
    });
    await boot(page);
    const last = page.locator(".tiptap p").filter({ hasText: "Final line." });
    await expect(last).toBeVisible();
    await expect(page.locator(".console-readout")).toContainText("Document");
    await expect(page.locator(".console-readout")).toContainText("322 words");
    await page.evaluate(() => document.fonts.ready.then(() => true));
    const viewport = page.getByTestId("editor-scroll-container");
    const readingProgress = page.getByRole("meter", { name: "Document scroll position" });
    await expect(readingProgress.locator(".console-progress-segments i")).toHaveCount(10);
    for (const width of [1440, 800]) {
      await page.setViewportSize({ width, height: 720 });
      await viewport.evaluate((el) => {
        el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
      });
      await expect(last).not.toBeInViewport();
      const footerTop = await page
        .locator(".status-dock")
        .evaluate((el) => el.getBoundingClientRect().top);
      expect(
        await viewport.evaluate((el) => el.getBoundingClientRect().bottom),
      ).toBeLessThanOrEqual(footerTop);
      // The trailing 70vh spacer lets outline navigation scroll past the last
      // line. Check the moment that line reaches the bottom of the viewport.
      await last.evaluate((el) => {
        el.scrollIntoView({ block: "end", behavior: "instant" });
        // Allow one pixel for fractional line heights at integer scroll offsets.
        el.closest(".editor-scroll")!.scrollTop += 1;
      });
      await expect(last).toBeInViewport({ ratio: 1 });
      expect(await last.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(
        footerTop,
      );
      await expect(readingProgress).toHaveAttribute("aria-valuenow", "100");
      await viewport.evaluate((el) => {
        el.scrollTop = 0;
      });
      await expect(readingProgress).toHaveAttribute("aria-valuenow", "0");
    }
  } finally {
    await page.goto("about:blank");
    await cleanupAllOpenDocuments(mcp);
    await mcp.close();
    cleanupFixtureDir(dir);
  }
});

test("the Console new-tab menu opens above the keys to its right", async ({ page }) => {
  const dir = createFixtureDir();
  const filePath = path.join(dir, "menu.md");
  writeFileSync(filePath, "A line of text.\n", "utf8");
  const mcp = new McpTestClient();
  await mcp.connect();
  try {
    await mcp.callTool("tandem_open", { filePath });
    await page.addInitScript(() => {
      const key = "tandem:settings";
      localStorage.setItem(
        key,
        JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? "{}"), theme: "console" }),
      );
    });
    // Narrow enough that the open menu reaches the TANDEM MENU key.
    await page.setViewportSize({ width: 1024, height: 768 });
    await boot(page);
    await page.locator("[data-testid='open-file-btn']").click();
    const hint = page.locator(".ntl-esc");
    await expect(hint).toBeVisible();
    // Only meaningful while the two overlap, so say so if the layout moves.
    await expect
      .poll(async () => {
        const [menu, key] = await Promise.all([
          page.locator(".nt-morph").boundingBox(),
          page.locator(BRAND).boundingBox(),
        ]);
        return !!menu && !!key && menu.x + menu.width > key.x;
      })
      .toBe(true);
    await expect
      .poll(() =>
        hint.evaluate((el) => {
          const box = el.getBoundingClientRect();
          const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return top === el;
        }),
      )
      .toBe(true);
    // The red bar lets clicks through, so make it hittable to see what's on top.
    await page.addStyleTag({
      content: ".title-bar-center > div::after { pointer-events: auto !important; }",
    });
    expect(
      await page.locator(".nt-morph").evaluate((el) => {
        const row = el.querySelector(".ntl-search")!.getBoundingClientRect();
        const y = row.top + row.height / 2;
        return [0.1, 0.3, 0.5, 0.7, 0.9].every((at) =>
          el.contains(document.elementFromPoint(row.left + row.width * at, y)),
        );
      }),
    ).toBe(true);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1440, height: 800 });
    const bold = page.locator(".tandem-fmtbar-wrap").getByRole("button", { name: "Bold" });
    await bold.hover();
    await expect(bold).toHaveCSS("color", "rgb(0, 0, 0)");
  } finally {
    await cleanupAllOpenDocuments(mcp);
    await mcp.close();
    cleanupFixtureDir(dir);
  }
});

test("Console dims a reply key that cannot be used yet", async ({ page }) => {
  const dir = createFixtureDir();
  const filePath = path.join(dir, "reply.md");
  writeFileSync(filePath, "A line of text.\n", "utf8");
  const mcp = new McpTestClient();
  await mcp.connect();
  try {
    await mcp.callTool("tandem_open", { filePath });
    await mcp.callTool("tandem_comment", { from: 0, to: 6, text: "A comment." });
    await page.addInitScript(() => {
      const key = "tandem:settings";
      localStorage.setItem(
        key,
        JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? "{}"), theme: "console" }),
      );
    });
    await boot(page);
    await page.locator("[data-testid='annotations-tab']").click();
    await page.locator("[data-testid^='reply-btn-']").first().click();
    const box = page.locator(".art-root textarea");
    const send = page.locator(".art-root button", { hasText: "Send" });
    const fill = () => send.evaluate((el) => getComputedStyle(el).backgroundColor);
    await expect(send).toBeDisabled();
    const dimmed = await fill();
    await box.fill("Yes.");
    await expect(send).toBeEnabled();
    expect(await fill()).not.toBe(dimmed);
  } finally {
    await cleanupAllOpenDocuments(mcp);
    await mcp.close();
    cleanupFixtureDir(dir);
  }
});

test("a narrow Console window keeps the open tab and the new-tab menu in view", async ({
  page,
}) => {
  const dir = createFixtureDir();
  const mcp = new McpTestClient();
  await mcp.connect();
  const inWindow = (selector: string) =>
    page.locator(selector).evaluate((el) => {
      const { left, right } = el.getBoundingClientRect();
      return left >= 0 && right <= window.innerWidth;
    });
  try {
    const open = async (name: string) => {
      const filePath = path.join(dir, name);
      writeFileSync(filePath, "A line of text.\n", "utf8");
      await mcp.callTool("tandem_open", { filePath });
    };
    await open("one.md");
    await page.addInitScript(() => {
      const key = "tandem:settings";
      localStorage.setItem(
        key,
        JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? "{}"), theme: "console" }),
      );
    });
    await page.setViewportSize({ width: 800, height: 600 });
    await boot(page);
    // The frame slims beside the toolbar but still joins the outline's title.
    const frame = await page.locator(".title-bar-spacer-fixed").evaluate((el) => {
      const style = getComputedStyle(el, "::before");
      const top = el.getBoundingClientRect().top + parseFloat(style.top);
      const title = document.querySelector(".outline-header-label")!.getBoundingClientRect();
      const key = document.querySelector(".tandem-fmtbar-wrap .toolbar-btn")!;
      return {
        gap: title.top - (top + parseFloat(style.height)),
        overlap: title.left + parseFloat(style.borderLeftWidth) - key.getBoundingClientRect().left,
      };
    });
    // It reaches under the title, so no zoom leaves a line between them.
    expect(Math.abs(frame.gap + 8)).toBeLessThanOrEqual(1);
    expect(frame.overlap).toBeLessThan(0);
    for (const width of [800, 850]) {
      await page.setViewportSize({ width, height: 600 });
      await page.locator("[data-testid='open-file-btn']").click();
      // Wait out the unroll, then the whole shell has to sit inside the window.
      await expect
        .poll(async () => (await page.locator(".nt-morph").boundingBox())?.width ?? 0)
        .toBeGreaterThan(455);
      await expect.poll(() => inWindow(".nt-morph")).toBe(true);
      await page.keyboard.press("Escape");
      await expect(page.locator(".new-tab-menu")).toHaveCount(0);
    }

    await page.setViewportSize({ width: 1440, height: 800 });
    await open("two.md");
    await open("three.md");
    const active = page.locator(".tab-pill[data-active='true']");
    await expect(active).toContainText("three.md");
    // Let the opening tab finish growing: narrowing is what's under test.
    await expect.poll(async () => (await active.boundingBox())?.width ?? 0).toBeGreaterThan(140);
    await page.setViewportSize({ width: 800, height: 600 });
    await expect
      .poll(() =>
        active.evaluate((el) => {
          const strip = el.closest(".tab-scroll-mask")?.getBoundingClientRect();
          const tab = el.getBoundingClientRect();
          return !!strip && tab.left >= strip.left - 1 && tab.right <= strip.right + 1;
        }),
      )
      .toBe(true);

    // A strip scrolled away from the open tab by hand stays put on a resize.
    await open("four.md");
    await open("five.md");
    await expect(active).toContainText("five.md");
    await expect.poll(async () => (await active.boundingBox())?.width ?? 0).toBeGreaterThan(90);
    await page.waitForTimeout(500);
    const strip = page.locator(".tab-scroll-mask");
    await strip.evaluate((el) => {
      el.scrollLeft = 0;
    });
    const wide = await strip.evaluate((el) => el.clientWidth);
    await page.setViewportSize({ width: 770, height: 600 });
    await expect.poll(() => strip.evaluate((el) => el.clientWidth)).toBeLessThan(wide);
    await page.waitForTimeout(300);
    expect(await strip.evaluate((el) => el.scrollLeft)).toBe(0);
  } finally {
    await cleanupAllOpenDocuments(mcp);
    await mcp.close();
    cleanupFixtureDir(dir);
  }
});

// Both bars are cut out of one block by a mask. Drawn as a top and a bottom
// half, they showed a dark line where the halves met whenever the display scale
// put that edge between two pixels, as this one does.
test.describe("at a display scale that splits a pixel", () => {
  test.use({ deviceScaleFactor: 1.28 });

  test("the Console bars have no line through them", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("tandem:settings", JSON.stringify({ theme: "console" }));
    });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await boot(page);
    // Leave only the two bars, on black, so nothing else can colour the sample.
    await page.addStyleTag({
      content: `body * { visibility: hidden !important; }
        .title-bar-center > div::after, .status-dock::after { visibility: visible !important; }`,
    });
    const shot = (await page.screenshot()).toString("base64");
    const bars = await page.evaluate(async (png) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      const half = Math.floor(image.height / 2);
      return [0, half].map((top) => {
        // Inside the long piece of either bar.
        const x = Math.round(image.width * 0.7);
        const { data } = ctx.getImageData(x, top, 1, half);
        const rows = Array.from({ length: half }, (_, y) =>
          [...data.slice(y * 4, y * 4 + 3)].join(),
        );
        const lit = rows.flatMap((colour, y) => (colour === "0,0,0" ? [] : [y]));
        // Two rows at each end may be blended with the black around the bar.
        const inside = rows.slice(lit[0] + 2, lit[lit.length - 1] - 1);
        return { height: inside.length, colours: [...new Set(inside)] };
      });
    }, shot);
    for (const bar of bars) {
      expect(bar.height).toBeGreaterThan(30);
      expect(bar.colours).toHaveLength(1);
    }
  });
});

test("Slate is chosen in Settings and is there after a reload", async ({ page }) => {
  await page.addInitScript(() => {
    const key = "tandem:settings";
    const saved = JSON.parse(localStorage.getItem(key) ?? "{}");
    localStorage.setItem(key, JSON.stringify({ ...saved, theme: "console" }));
  });
  await boot(page);
  const frame = () =>
    page
      .locator(".title-bar-spacer-fixed")
      .evaluate((el) => getComputedStyle(el, "::before").borderTopColor);
  expect(await frame()).toBe("rgb(242, 172, 102)");
  await page.locator(BRAND).click();
  await page.getByTestId("brand-menu-settings").click();
  await page.getByTestId("settings-modal-tab-appearance").click();
  await page.getByTestId("console-colors-slate-btn").click();
  await expect.poll(frame).toBe("rgb(109, 116, 140)");
  await page.reload();
  await page.locator(BRAND).waitFor({ state: "visible", timeout: 15_000 });
  await expect.poll(frame).toBe("rgb(109, 116, 140)");
});
