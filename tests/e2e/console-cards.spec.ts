import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { TANDEM_SETTINGS_KEY } from "../../src/shared/constants";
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
  setRailVisible,
  submitAnnotation,
} from "./helpers";

/**
 * A margin card that is shortened for room keeps the Console look.
 *
 * Every Console card rule used to ask for `data-density="full"`, so a crowded
 * or narrow margin mixed the theme's cards with ordinary rounded ones. The
 * widths below reach each form through the layout, never by editing the card.
 */

test.describe.configure({ timeout: 90_000 });

const WIDTH = { compact: 1560, clamped: 1340, stub: 1100 } as const;

let mcp: McpTestClient;
let dir = "";

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
});
test.afterEach(async ({ page }) => {
  try {
    // The mode lives on the server, and Solo would dim the next spec's cards.
    const tandem = page.locator("[data-testid='mode-tandem-btn']");
    await tandem.click({ timeout: 5_000 });
    await expect(tandem).toHaveAttribute("aria-pressed", "true");
  } finally {
    await cleanupAllOpenDocuments(mcp);
    await mcp.close();
    if (dir) cleanupFixtureDir(dir);
    dir = "";
  }
});

async function boot(page: Page, width: number, colors = "classic") {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(
    ([key, set]) => {
      localStorage.setItem("tandem:console-unlocked", "1");
      localStorage.setItem("tandem:console-colors", set);
      localStorage.setItem(
        key,
        JSON.stringify({
          ...JSON.parse(localStorage.getItem(key) ?? "{}"),
          theme: "console",
          marginView: true,
          rightPanelVisible: false,
        }),
      );
    },
    [TANDEM_SETTINGS_KEY, colors] as const,
  );
  await page.goto("/");
  await expect(page.locator(".tiptap [data-annotation-id]").first()).toBeVisible({
    timeout: 15_000,
  });
  await setRailVisible(page, "right", false);
}

/** Two comments in the title line, so the one that isn't active is crowded. */
async function crowdedPair() {
  dir = createFixtureDir("sample.md");
  await mcp.callTool("tandem_open", { filePath: path.join(dir, "sample.md") });
  const add = async (from: number, to: number, textSnapshot: string, extra = {}) => {
    const r = (await mcp.callTool("tandem_comment", {
      from,
      to,
      textSnapshot,
      text: "Why:\n\n- first reason\n- second reason",
      ...extra,
    })) as { data: { annotationId: string } };
    return r.data.annotationId;
  };
  const active = await add(2, 6, "Test");
  const short = await add(7, 15, "Document", { suggestedText: "A much longer replacement title" });
  await mcp.callTool("tandem_annotationReply", { annotationId: short, text: "One more thing." });
  return { active, short };
}

const card = (page: Page, id: string) =>
  page.locator(`[data-testid='margin-bubble-${id}'] [data-testid='annotation-card-${id}']`);

/** What the card looks like, and where its pieces are. */
const look = (page: Page, id: string) =>
  card(page, id).evaluate((el) => {
    const css = (sel: string) => {
      const node = el.querySelector(sel);
      return node ? getComputedStyle(node) : null;
    };
    const header = el.querySelector(".ach-row") as HTMLElement;
    const box = header.getBoundingClientRect();
    const own = el.getBoundingClientRect();
    const pin = el.parentElement?.querySelector(".margin-pin-btn")?.getBoundingClientRect();
    const hits = (sel: string) =>
      !!pin &&
      [...el.querySelectorAll(sel)].some((n) => {
        const r = n.getBoundingClientRect();
        return (
          r.width > 0 &&
          r.left < pin.right &&
          r.right > pin.left &&
          r.top < pin.bottom &&
          r.bottom > pin.top
        );
      });
    const lines = css(".aca-body");
    return {
      band: css(".ach-type")?.backgroundColor,
      rail: css(".console-annotation-rail")?.display,
      radius: getComputedStyle(el).borderTopLeftRadius,
      border: getComputedStyle(el).borderTopWidth,
      headerWidth: Math.round(box.width - own.width),
      headerInside: [...header.querySelectorAll(".ach-author, .ach-type > :not([hidden])")].every(
        (n) => {
          const r = n.getBoundingClientRect();
          return r.left >= box.left && r.right <= box.right + 0.5 && r.bottom <= box.bottom + 0.5;
        },
      ),
      word: css(".ach-badge-word")?.position,
      row: css(".aca-row")?.display,
      underKeys: css(".aca-row")?.marginBottom,
      thread: css(".art-root")?.display,
      snippet: css('[data-testid^="annotation-snippet-"]')?.display,
      key: css(".aca-btn")?.borderTopLeftRadius,
      keyCase: css(".aca-btn")?.textTransform,
      keyBorder: css(".aca-btn")?.borderTopWidth,
      bodyHeight: el.querySelector(".aca-body")?.getBoundingClientRect().height ?? 0,
      lineHeight: Number.parseFloat(lines?.lineHeight ?? "0"),
      diffPadding: css('[data-testid^="suggestion-diff-"]')?.paddingBottom,
      pinHitsKey: hits(".aca-btn"),
      pinHitsText: hits(".aca-body"),
    };
  });

for (const colors of ["classic", "slate"]) {
  test(`a crowded and a narrow card look like a full one (${colors})`, async ({ page }) => {
    const { active, short } = await crowdedPair();
    await boot(page, WIDTH.compact, colors);
    await card(page, active).click();
    await expect(card(page, short)).toHaveAttribute("data-density", "compact");
    await nextFrames(page);
    const compact = await look(page, short);

    await page.setViewportSize({ width: WIDTH.clamped, height: 900 });
    await expect(card(page, short)).toHaveAttribute("data-density", "clamped");
    await nextFrames(page);
    const clamped = await look(page, short);

    await card(page, short).click({ position: { x: 60, y: 10 } });
    await expect(card(page, short)).toHaveAttribute("data-density", "full");
    await nextFrames(page);
    const full = await look(page, short);

    for (const [form, got] of Object.entries({ compact, clamped })) {
      expect(got, form).toMatchObject({
        band: full.band,
        radius: full.radius,
        rail: "block",
        border: "0px",
        headerWidth: 0,
        headerInside: true,
        // Still the short form: no thread, no quoted text, one line of body.
        thread: "none",
        snippet: "none",
        word: "absolute",
        diffPadding: "0px",
        pinHitsKey: false,
        pinHitsText: false,
      });
      expect(got.bodyHeight, form).toBeLessThan(got.lineHeight * 1.5);
    }
    expect(full.band).not.toBe("rgba(0, 0, 0, 0)");
    expect(compact).toMatchObject({ row: "flex", key: full.key, keyCase: "uppercase" });
    // Reply's place, which only the full card shows.
    expect([full.underKeys, compact.underKeys]).toEqual(["30px", "0px"]);
    expect(clamped.row).toBe("none");

    // The other card is short now, and its text is a list run together on one line.
    await expect(card(page, active)).toHaveAttribute("data-density", "clamped");
    const oval = await card(page, active)
      .locator("li")
      .first()
      .evaluate((li) => getComputedStyle(li, "::before").display);
    expect(oval).toBe("none");

    // A dot is no card.
    await page.setViewportSize({ width: WIDTH.stub, height: 900 });
    await expect(card(page, short)).toHaveAttribute("data-density", "stub");
    await expect(card(page, short).locator(".console-annotation-rail")).toBeHidden();
  });
}

/** Every shadow with a blur, as `rgb(...) 0px 0px 8px 2px` has. */
const glow = (page: Page, id: string) =>
  card(page, id).evaluate((el) =>
    getComputedStyle(el)
      .boxShadow.split(/,(?![^(]*\))/)
      .filter((shadow) => Number.parseFloat(shadow.match(/-?[\d.]+px/g)?.[2] ?? "0") > 0),
  );

for (const colors of ["classic", "slate"]) {
  test(`a card doesn't glow under the mouse or when selected (${colors})`, async ({ page }) => {
    const { active, short } = await crowdedPair();
    await boot(page, WIDTH.compact, colors);
    const el = card(page, short);
    const band = el.locator(".ach-type");
    await page.mouse.move(2, 2);
    await expect(band).toHaveCSS("filter", "none");
    await el.hover({ position: { x: 60, y: 10 } });
    await expect(band).toHaveCSS("filter", "brightness(1.15)");
    await expect.poll(() => glow(page, short)).toEqual([]);
    // Its expand arrow lies over the card's corner, but isn't part of it.
    await page.getByTestId(`margin-pin-btn-${short}`).hover();
    await nextFrames(page, 12);
    expect(await glow(page, short)).toEqual([]);

    // Selected, the card has its ring, and the mouse doesn't take it away.
    const chosen = card(page, active);
    await chosen.click({ position: { x: 60, y: 10 } });
    await chosen.hover({ position: { x: 60, y: 10 } });
    await expect(chosen).toHaveCSS("box-shadow", /0px 0px 0px 4px$/);
  });
}

test("High Contrast keeps the short card's edges and its type in words", async ({ page }) => {
  const { active, short } = await crowdedPair();
  await enableForcedColors(page);
  await boot(page, WIDTH.compact);
  await card(page, active).click();
  await expect(card(page, short)).toHaveAttribute("data-density", "compact");
  expect(await page.evaluate(() => matchMedia("(forced-colors: active)").matches)).toBe(true);
  expect(await look(page, short)).toMatchObject({
    border: "1px",
    keyBorder: "1px",
    word: "static",
    headerInside: true,
  });
});

test("a short note, a held comment and an imported one keep their labels in the header", async ({
  page,
}) => {
  const imported = createImportedNotesFixture();
  dir = imported.dir;
  await mcp.callTool("tandem_open", { filePath: imported.filePath });
  await boot(page, WIDTH.compact);
  await page.locator("[data-testid='mode-solo-btn']").click();
  for (const audience of ["note", "comment"] as const) {
    await page.locator(".tiptap").click();
    await selectTextStable(page.locator(".tiptap p").first());
    await openAnnotatePopup(page);
    await page.locator("[data-testid='popup-annotation-input']").fill(`My ${audience}`);
    await submitAnnotation(page, audience);
    await expect(page.locator(".margin-bubble", { hasText: `My ${audience}` })).toBeVisible();
  }
  await page.keyboard.press("Escape");

  // Both margins hold cards now, so the narrow form takes over at a wider window.
  for (const [form, width] of [
    ["compact", WIDTH.compact],
    ["clamped", 1380],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.locator(`.console-card[data-density="${form}"]`).first()).toBeVisible();
    await nextFrames(page, 6);
    const ids = await page
      .locator(".margin-bubble .console-card")
      .evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.annotationId ?? ""));
    expect(ids).toHaveLength(4);
    for (const id of ids) {
      expect(await look(page, id), `${id} at ${width}`).toMatchObject({
        headerWidth: 0,
        headerInside: true,
        pinHitsKey: false,
      });
    }
  }
});

for (const colors of ["classic", "slate"]) {
  test(`tabs on a card's side leave its words alone (${colors})`, async ({ page }) => {
    const { active, short } = await crowdedPair();
    for (const text of ["First.", "Second."]) {
      await mcp.callTool("tandem_annotationReply", { annotationId: active, text });
    }
    await mcp.callTool("tandem_editAnnotation", {
      id: active,
      content: "Words that were changed.",
    });
    await boot(page, WIDTH.compact, colors);
    await card(page, active).click();
    await expect(card(page, short)).toHaveAttribute("data-density", "compact");

    const open = card(page, active);
    await expect(open.locator(".console-card-tab")).toHaveText(["Edited"]);
    await expect(open.locator(".art-toggle")).toContainText("2 replies");
    await expect(card(page, short).locator(".console-card-tab")).toHaveText(["1 reply"]);

    for (const width of [400, 320, 300, 240, 221]) {
      for (const id of [active, short]) {
        const hits = await card(page, id).evaluate((el, w) => {
          el.style.cssText += `;width:${w}px;box-sizing:border-box;transition:none`;
          const box = (n: Element) => n.getBoundingClientRect();
          const shown = (sel: string) =>
            [...el.querySelectorAll(sel)].filter((n) => box(n).width > 1);
          const tabs = shown(".console-card-tab, .art-toggle");
          const words = shown(".aca-body, .aca-row, .aca-standalone");
          const inner = box(el);
          const cut = (a: DOMRect, b: DOMRect) =>
            a.left < b.right - 0.5 &&
            b.left < a.right - 0.5 &&
            a.top < b.bottom - 0.5 &&
            b.top < a.bottom - 0.5;
          const all = [...tabs, ...words];
          return {
            tabs: tabs.length,
            words: words.length > 1,
            bad: all.flatMap((a, i) =>
              all
                .slice(i + 1)
                .filter((b) => cut(box(a), box(b)))
                .map((b) => `${a.className} / ${b.className}`),
            ),
            out: all.filter((n) => box(n).bottom > inner.bottom + 0.5).length,
          };
        }, width);
        expect(hits, `${id === active ? "open" : "short"} at ${width}`).toEqual({
          tabs: id === active ? 2 : 1,
          words: true,
          bad: [],
          out: 0,
        });
      }
    }

    // Too narrow for tabs: the header's own mark is back.
    await open.evaluate((el) => {
      el.style.width = "180px";
    });
    await expect(open.locator(".console-card-tabs")).toBeHidden();
    await expect(open.locator(".ach-edited")).toBeVisible();
  });
}
