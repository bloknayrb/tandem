import path from "node:path";
import { chromium, expect, type Page, test } from "@playwright/test";
import { TANDEM_SETTINGS_KEY } from "../../src/shared/constants";
import { rawContrastRatio } from "./axe-incomplete";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  createImportedNotesFixture,
  enableForcedColors,
  McpTestClient,
  nextFrames,
  openAnnotatePopup,
  selectTextStable,
  switchToAnnotationsTab,
} from "./helpers";

/** Console's frames: the selection popup, the comment cards, and the scrollbars. */

test.describe.configure({ timeout: 90_000 });

let mcp: McpTestClient;
let dir = "";

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
});
test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  if (dir) cleanupFixtureDir(dir);
  dir = "";
});

async function boot(page: Page, colors: string, settings = {}) {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.addInitScript(
    ([key, set, more]) => {
      localStorage.setItem("tandem:console-unlocked", "1");
      localStorage.setItem("tandem:console-colors", set);
      localStorage.setItem(
        key,
        JSON.stringify({
          ...JSON.parse(localStorage.getItem(key) ?? "{}"),
          theme: "console",
          ...more,
        }),
      );
    },
    [TANDEM_SETTINGS_KEY, colors, settings] as const,
  );
  await page.goto("/");
  await expect(page.locator(".tiptap p").first()).toBeVisible({ timeout: 15_000 });
}

async function openSample() {
  dir = createFixtureDir("sample.md");
  await mcp.callTool("tandem_open", { filePath: path.join(dir, "sample.md") });
}

/** `rgb(...)`, opaque, as the contrast helper takes it. */
const rgba = (color: string) => {
  const [r, g, b, a = 1] = (color.match(/[\d.]+/g) ?? []).map(Number);
  expect(a, color).toBe(1);
  return [r, g, b, a] as [number, number, number, number];
};

for (const colors of ["classic", "slate"]) {
  test(`the selection popup's keys sit in its frame and can be used (${colors})`, async ({
    page,
  }) => {
    await openSample();
    await boot(page, colors);
    await selectTextStable(page.locator(".tiptap p").first());
    const popup = page.getByRole("toolbar", { name: "Selection tools" });
    const frame = popup.locator(".popup-format-col");
    await expect(frame.locator(".is-annotate-row")).toBeVisible();
    await nextFrames(page, 6);

    const laidOut = await frame.evaluate((el) => {
      const own = el.getBoundingClientRect();
      const keys = [...el.querySelectorAll("button")].map((b) => b.getBoundingClientRect());
      return {
        outside: keys.filter(
          (r) =>
            r.left < own.left + 30 ||
            r.right > own.right + 0.5 ||
            r.top < own.top + 16 ||
            r.bottom > own.bottom - 10,
        ).length,
        touching: keys.filter((a, i) =>
          keys.some(
            (b, j) =>
              j > i &&
              a.left < b.right - 0.5 &&
              a.right > b.left + 0.5 &&
              a.top < b.bottom - 0.5 &&
              a.bottom > b.top + 0.5,
          ),
        ).length,
        keys: keys.length,
      };
    });
    expect(laidOut).toMatchObject({ outside: 0, touching: 0 });
    // The two keys in the frame's curves turn with them.
    const bend = frame.locator(".format-tools > button").first();
    await expect(bend).toHaveCSS("border-top-left-radius", "11px");
    await expect(frame.getByTestId("popup-annotate-btn")).toHaveCSS(
      "border-bottom-left-radius",
      "11px",
    );
    expect(laidOut.keys).toBeGreaterThan(12);
    const painted = await frame.locator("button:not(.popup-swatch)").evaluateAll((keys) =>
      keys.map((key) => {
        const css = getComputedStyle(key);
        return [css.color, css.backgroundColor];
      }),
    );
    for (const [words, ground] of painted)
      expect(rawContrastRatio(rgba(words), rgba(ground))).toBeGreaterThanOrEqual(4.5);

    // The menu beside the eye is a menu, not more keys.
    await frame.locator(".half-caret").click();
    const shown = page.locator('.split [role^="menuitem"][aria-checked="true"]').first();
    await expect(shown).toBeVisible();
    await expect(shown).toHaveCSS(
      "background-color",
      colors === "classic" ? "rgb(255, 153, 0)" : "rgb(55, 166, 209)",
    );
    await page.keyboard.press("Escape");

    // A color key says its color, under the mouse too.
    const swatch = frame.locator(".popup-swatch").first();
    const fill = await swatch.evaluate((el) => getComputedStyle(el).backgroundColor);
    await swatch.hover();
    await expect(swatch).toHaveCSS("filter", "brightness(1.15)");
    await expect(swatch).toHaveCSS("background-color", fill);

    // The heading menu opens over the second row, and its entries take the click.
    await frame.locator('button[data-console-group="heading"]').first().click();
    const items = page.locator('[role="menu"]:visible [role^="menuitem"]');
    await expect(items.first()).toBeVisible();
    const row = await frame.locator(".is-annotate-row").boundingBox();
    const over = (await items.all()).map(async (item) => {
      const box = await item.boundingBox();
      if (!box || !row || box.y > row.y + row.height || box.y + box.height < row.y) return null;
      return item.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      });
    });
    const hits = (await Promise.all(over)).filter((hit) => hit !== null);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits).not.toContain(false);
  });

  test(`a card's top bar is never one color (${colors})`, async ({ page }) => {
    await openSample();
    const add = async (from: number, to: number, textSnapshot: string, extra = {}) => {
      const r = (await mcp.callTool("tandem_comment", {
        from,
        to,
        textSnapshot,
        text: "Why this matters",
        ...extra,
      })) as { data: { annotationId: string } };
      return r.data.annotationId;
    };
    const ids = [
      await add(2, 6, "Test"),
      await add(7, 15, "Document", { suggestedText: "Something else" }),
    ];
    await boot(page, colors, { rightPanelVisible: true });
    await switchToAnnotationsTab(page);
    for (const id of ids) {
      const card = page.locator(`[data-testid='annotation-card-${id}']:visible`).first();
      await expect(card).toBeVisible();
      await nextFrames(page);
      const got = await card.evaluate((el) => {
        const css = (sel: string) => getComputedStyle(el.querySelector(sel) as Element);
        const at = (sel: string) => (el.querySelector(sel) as Element).getBoundingClientRect();
        const own = el.getBoundingClientRect();
        const rail = at(".console-annotation-rail");
        const foot = at(".console-annotation-foot");
        const keys = [...el.querySelectorAll(".aca-btn")].map((n) => n.getBoundingClientRect());
        return {
          fills: [".ach-type", ".ach-author", ".ach-time"].map((s) => css(s).backgroundColor),
          // The author and the time keep to the right, on the first line or the next.
          right: Math.round(own.right - at(".ach-author").right),
          spine: [Math.round(rail.left - own.left), Math.round(own.bottom - rail.bottom)],
          foot: [Math.round(own.right - foot.right), Math.round(own.bottom - foot.bottom)],
          joined: rail.top < at(".ach-type").bottom && foot.left < rail.right,
          keysOverFoot: keys.filter((k) => k.bottom > own.bottom - 10).length,
        };
      });
      expect(new Set(got.fills).size, got.fills.join()).toBe(3);
      expect(got.fills).not.toContain("rgba(0, 0, 0, 0)");
      expect(got).toMatchObject({
        right: 0,
        spine: [0, 0],
        foot: [0, 0],
        joined: true,
        keysOverFoot: 0,
      });
    }
  });
}

test("a card keeps its author and date in the bar, and its keys at the right, at any width", async ({
  page,
}) => {
  await openSample();
  const made = (await mcp.callTool("tandem_comment", {
    from: 7,
    to: 15,
    textSnapshot: "Document",
    text: "Why this matters, in a sentence long enough to take more than one line.",
    suggestedText: "Something else",
  })) as { data: { annotationId: string } };
  await boot(page, "classic", { rightPanelVisible: true });
  await switchToAnnotationsTab(page);
  const card = page
    .locator(`[data-testid='annotation-card-${made.data.annotationId}']:visible`)
    .first();
  await expect(card).toBeVisible();
  for (const width of [400, 300, 240, 160]) {
    const got = await card.evaluate(async (el, px) => {
      (el as HTMLElement).style.width = `${px}px`;
      (el.querySelector(".ach-time") as HTMLElement).textContent = "12/29/2026";
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const at = (sel: string) => (el.querySelector(sel) as Element).getBoundingClientRect();
      const own = el.getBoundingClientRect();
      const keys = [...el.querySelectorAll(".aca-row button, .art-reply button")].map((n) =>
        n.getBoundingClientRect(),
      );
      const words = at(".aca-body");
      const badge = el.querySelector(".annotation-type-badge") as HTMLElement;
      return {
        bar: [".ach-type", ".ach-author"].map((s) => Math.round(at(s).top - own.top)),
        dateCut: at(".ach-time").right > own.right + 0.5,
        // Too narrow a card may cut a long name, never down to nothing.
        name: at(".ach-name").width > 12,
        keys: keys.map((k) => [Math.round(own.right - k.right), Math.round(k.width)]),
        stacked: keys.every((k, i) => i === 0 || k.top >= keys[i - 1].bottom),
        overWords: keys.some((k) => k.left < words.right && k.top < words.bottom),
        beside: keys[0].top < words.bottom,
        label: [...badge.querySelectorAll("span")]
          .filter((n) => n.getBoundingClientRect().width > 2)
          .map((n) => n.textContent)
          .join(),
      };
    }, width);
    const key = [0, 88];
    expect(got, `${width}px`).toEqual({
      bar: [0, 0],
      dateCut: false,
      name: true,
      keys: [key, key, key],
      stacked: true,
      overWords: false,
      beside: width >= 270,
      label: width >= 400 ? "Suggested replacement" : width >= 220 ? "Suggestion" : "",
    });
  }
  await expect(card.getByRole("img", { name: "Suggested replacement" })).toBeVisible();
});

const PICKS = {
  "an imported note's": '[data-testid^="annotation-select-checkbox-"]',
  "the Select mode's": ".tandem-annotation-pick",
};
for (const [whose, sel] of Object.entries(PICKS)) {
  test(`${whose} checkbox sits in the card's bar, clear of the words`, async ({ page }) => {
    if (sel === ".tandem-annotation-pick") {
      await openSample();
      await mcp.callTool("tandem_comment", { from: 2, to: 6, textSnapshot: "Test", text: "Why?" });
      await mcp.callTool("tandem_comment", {
        from: 7,
        to: 15,
        textSnapshot: "Document",
        text: "?",
      });
    } else {
      const imported = createImportedNotesFixture();
      dir = imported.dir;
      await mcp.callTool("tandem_open", { filePath: imported.filePath });
    }
    await boot(page, "classic", { rightPanelVisible: true });
    await switchToAnnotationsTab(page);
    if (sel === ".tandem-annotation-pick") await page.getByTestId("bulk-select-btn").click();
    const pick = page.locator(`.console-card ${sel}`).first();
    await expect(pick).toBeVisible();
    const got = await pick.evaluate((el) => {
      const card = el.closest(".console-card") as Element;
      const r = (s: string) => (card.querySelector(s) as Element).getBoundingClientRect();
      const own = el.getBoundingClientRect();
      const type = r(".ach-type");
      return {
        inBar: own.top >= type.top && own.bottom <= type.bottom,
        clear: own.right <= r(".ach-type > *").left,
        atEdge: Math.round(type.left - card.getBoundingClientRect().left),
      };
    });
    expect(got).toEqual({ inBar: true, clear: true, atEdge: 0 });
  });
}

test("with forced colors, Self and Claude keep the dots whose shape tells them apart", async ({
  page,
}) => {
  await openSample();
  await enableForcedColors(page);
  await boot(page, "classic");
  await selectTextStable(page.locator(".tiptap p").first());
  await openAnnotatePopup(page);
  await expect(page.locator(".selection-popup .audience-seg .composer-dest")).toHaveCount(2);
  for (const dot of await page.locator(".selection-popup .audience-seg .composer-dest").all()) {
    await expect(dot).toBeVisible();
  }
});

/** The most the box may take up is the room selection-toolbar.ts keeps for it
    (held in toolbar-redesign.spec.ts); this is that it's drawn whole. */
test("the box a comment is written in has the frame too", async ({ page }) => {
  await openSample();
  await boot(page, "slate");
  await selectTextStable(page.locator(".tiptap p").first());
  await openAnnotatePopup(page);
  const got = await page.locator(".composer-card").evaluate((el) => {
    const own = el.getBoundingClientRect();
    const inside = [...el.querySelectorAll("button, textarea")].map((n) =>
      n.getBoundingClientRect(),
    );
    return {
      shown: [...el.querySelectorAll(".composer-dest, .composer-kbd")].filter(
        (n) => n.getClientRects().length > 0,
      ).length,
      ends: [...el.querySelectorAll(".audience-seg")].map((n) => {
        const css = getComputedStyle(n);
        return [css.borderTopLeftRadius, css.borderTopRightRadius];
      }),
      chosen: el.querySelectorAll('.audience-seg[aria-pressed="true"]').length,
      layers: getComputedStyle(el).backgroundImage.match(/gradient\(/g)?.length,
      label: getComputedStyle(el, "::after").content,
      outside: inside.filter(
        (r) =>
          r.left < own.left + 30 ||
          r.right > own.right ||
          r.top < own.top + 16 ||
          r.bottom > own.bottom - 10,
      ).length,
    };
  });
  expect(got.layers).toBe(5);
  expect(got.label).toContain("Annotate");
  expect(got.outside).toBe(0);
  // No dots and no shortcut on the keys; Self and Claude make one rounded pair.
  expect(got).toMatchObject({
    shown: 0,
    chosen: 1,
    ends: [
      ["14px", "0px"],
      ["0px", "14px"],
    ],
  });
});

/**
 * Painted, not computed: Chromium drops `:hover` and `:horizontal` from a
 * scrollbar rule whose selector holds `:where()` or `:is()`, and says nothing.
 * The usual test browser hides scrollbars, so this one is started without that.
 */
test("the scrollbars are drawn in pieces, both ways and under the mouse", async ({
  baseURL,
  browserName,
  launchOptions,
}) => {
  test.skip(browserName !== "chromium", "Only Chromium's test browser can show its scrollbars");
  await openSample();
  const browser = await chromium.launch({
    ...launchOptions,
    ignoreDefaultArgs: ["--hide-scrollbars"],
  });
  try {
    const page = await (await browser.newContext({ baseURL })).newPage();
    await boot(page, "classic");
    await page.evaluate(() => {
      const list = (id: string, left: number, className = "") => {
        const el = document.createElement("div");
        el.id = id;
        el.className = className;
        el.style.cssText = `position:fixed;left:${left}px;top:100px;width:200px;height:200px;overflow:scroll;z-index:99999`;
        el.innerHTML = '<div style="width:400px;height:400px"></div>';
        document.body.append(el);
      };
      list("bars", 100);
      list("hidden-bars", 400, "tandem-scroll-fade-y");
    });
    const colorAt = async (x: number, y: number) => {
      const png = (await page.screenshot({ clip: { x, y, width: 1, height: 1 } })).toString(
        "base64",
      );
      return page.evaluate(async (src) => {
        const img = new Image();
        img.src = `data:image/png;base64,${src}`;
        await img.decode();
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
        ctx.drawImage(img, 0, 0);
        return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)].join();
      }, png);
    };
    const [TAN, GREY, LIT] = ["255,204,153", "153,153,204", "153,153,255"];
    await page.mouse.move(700, 600);
    expect(await colorAt(292, 103), "top end piece").toBe(TAN);
    expect(await colorAt(292, 140), "upright bar").toBe(GREY);
    expect(await colorAt(103, 292), "left end piece").toBe(TAN);
    expect(await colorAt(140, 292), "level bar").toBe(GREY);
    await page.mouse.move(295, 140);
    await expect.poll(() => colorAt(292, 145)).toBe(LIT);

    const room = (id: string) =>
      page.locator(`#${id}`).evaluate((el) => (el as HTMLElement).offsetWidth - el.clientWidth);
    expect(await room("bars")).toBe(10);
    expect(await room("hidden-bars")).toBe(0);

    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    expect(await colorAt(292, 103), "another theme keeps its own").not.toBe(TAN);
  } finally {
    await browser.close();
  }
});
