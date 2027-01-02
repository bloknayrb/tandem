/**
 * 6b, the end-to-end check of editing a .pmd on its pages (ADR-063 rule 7),
 * on the shipped DOM, one engine per run (`PMD_EDIT_LEG`). Advisory until a
 * flip PR adds its engine to `REQUIRED_6B_LEGS`. Only this leg's tests are
 * defined, so none is skipped, and `scripts/ci/pmd-edit-6b-proof.mjs` refuses
 * a run in which any of them did not pass.
 *
 * Placement is read against the engine's record, through each page drawing's
 * own box (whose size and viewBox are checked), not the plugin's own figures:
 * it repeats the plugin's Range read, but its reference is the record and its
 * mapping is the drawing's box.
 */
import fs from "node:fs";
import path from "node:path";
import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";
import { ZOOM_STEPS } from "../../scripts/pmd-fidelity/constants";
import { PMD_EDIT_START_PT } from "../../src/shared/pmd/edit-scales";
import {
  caretChecks,
  closeAll,
  copySample,
  DRAWN_P,
  engineOf,
  enterMode,
  LEG,
  newMcp,
  openSample,
  placement,
  settle,
} from "./pmd-edit-helpers";

/** The fidelity sample's words, counted by the fidelity check independently of the pairing code. */
const GOLDEN_WORDS: number = JSON.parse(
  fs.readFileSync(
    new URL("../fixtures/pmd-fidelity/fidelity-golden.json", import.meta.url),
    "utf8",
  ),
).fidelity.words;

/** One scale no fidelity step checked: the mode must not be offered there. */
const OFF_LIST_SCALE = 1.05;
const VIEW = { width: 1400, height: 1000 };

let mcp: ReturnType<typeof newMcp>;
let dir = "";
let file = "";
let documentId = "";

test.beforeEach(async ({ context }) => {
  // A run by hand of the msedge leg on a local Chromium (PMD_EDIT_BROWSER, see
  // the config): its client hints say Chromium whatever the user agent, so they
  // are given Edge's brand too. CI never sets it.
  if (process.env.PMD_EDIT_BROWSER && LEG === "msedge")
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "userAgentData", {
        value: { brands: [{ brand: "Microsoft Edge", version: "159" }] },
      });
    });
  mcp = newMcp();
  await mcp.connect();
  ({ dir, file } = copySample());
  documentId = await openSample(mcp, file);
});
test.afterEach(async () => {
  await closeAll(mcp).catch(() => {});
  await mcp.close();
  // Windows can hold the directory briefly after the close (the file watcher).
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function expectPlaced(p: Awaited<ReturnType<typeof placement>>, words?: number): void {
  test.info().annotations.push({
    type: "placement",
    description: `${p.words} words in ${p.blocks} blocks; start ${p.worstStart.toFixed(4)} pt (${p.startMisses} over, worst ${p.worstStartAt}), baseline ${p.worstBaseline.toFixed(4)} pt, box ${p.worstBox.toFixed(4)} px`,
  });
  expect(p.issues, p.issues.join("; ")).toEqual([]);
  expect(p.on).toBe(true);
  if (words !== undefined) expect(p.words).toBe(words);
  expect(p.worstBox).toBeLessThanOrEqual(1 / 64);
  expect(
    p.worstStart,
    `${p.startMisses} words over; worst ${p.worstStartAt}; its line: ${p.worstLine}`,
  ).toBeLessThanOrEqual(PMD_EDIT_START_PT);
  expect(p.worstBaseline).toBeLessThanOrEqual(PMD_EDIT_START_PT);
}

function note(scale: number, p: Awaited<ReturnType<typeof placement>>): void {
  test.info().annotations.push({
    type: `zoom ${scale}`,
    description: `start ${p.worstStart.toFixed(4)} pt, baseline ${p.worstBaseline.toFixed(4)} pt, box ${p.worstBox.toFixed(4)} px`,
  });
}

/** Sets the device pixel ratio live, as a browser zoom does (the CSS viewport shrinks too). */
async function zoomLive(page: Page, s: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const before = await page.evaluate(() => (window as unknown as { __resizes: number }).__resizes);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: Math.round(VIEW.width / s),
    height: Math.round(VIEW.height / s),
    deviceScaleFactor: s,
    mobile: false,
  });
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __resizes: number }).__resizes))
    .toBeGreaterThan(before);
  expect(await page.evaluate(() => window.devicePixelRatio)).toBeCloseTo(s, 6);
}

async function countResizes(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __resizes: number };
    w.__resizes = 0;
    window.addEventListener("resize", () => {
      w.__resizes++;
    });
  });
}

/** A fresh window at device scale `s`, the document open (WebKit cannot change it live). */
async function windowAt(browser: Browser, s: number): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport: VIEW, deviceScaleFactor: s });
  const page = await ctx.newPage();
  await page.goto("/");
  return { ctx, page };
}

test("the window is this leg's engine, and the server lit it", async ({ page }) => {
  await page.goto("/");
  await page.locator(".tiptap p").first().waitFor({ timeout: 20_000 });
  expect(await engineOf(page)).toBe(LEG);
  const lit = await page.evaluate(async (id) => {
    const m = await import(/* @vite-ignore */ "/src/client/utils/pmd-pages.ts" as string);
    const a = await m.fetchPmdPages(id);
    return a.ok && "pages" in a ? a.pages.editOnPages : null;
  }, documentId);
  expect(lit).toEqual([LEG]);
});

if (LEG === "chromium") {
  test("chromium: no editing is offered, and the probe says why", async ({ page }) => {
    await page.goto("/");
    await page.locator(".tiptap p").first().waitFor({ timeout: 20_000 });
    await page.getByTestId("pmd-view-switch-pages").click();
    await page.locator("[data-testid=pmd-pages-view] img").first().waitFor({ timeout: 30_000 });
    await expect(page.getByTestId("pmd-view-switch-edit")).toHaveCount(0);
    // Faces in, by the shipped loader (the mode's own path), then the probe the
    // page pass runs, on a generated face.
    const result = await page.evaluate(async (id) => {
      // biome-ignore lint/suspicious/noExplicitAny: modules Vite serves to the page
      const load = (u: string): Promise<any> => import(/* @vite-ignore */ u);
      const apply = await load("/src/client/editor/pmd-page-edit/apply-layout.ts");
      const probes = await load("/src/client/editor/pmd-page-edit/probes.ts");
      const edit = await load("/src/shared/pmd/edit-on-pages.ts");
      const dom = document.querySelector(".ProseMirror") as unknown as {
        // biome-ignore lint/suspicious/noExplicitAny: the Tiptap editor on its element
        editor: any;
      };
      const ed = dom.editor;
      const ydoc = ed.extensionManager.extensions.find(
        (e: { name: string }) => e.name === "collaboration",
      ).options.document;
      const applied = await apply.applyPageLayout(ed, id, ydoc, () => true, "chromium");
      await document.fonts.ready;
      const families = new Set<string>();
      for (const f of document.fonts) {
        const fam = f.family.replace(/^["']|["']$/g, "");
        if (edit.PMD_FACE_FAMILY.test(fam) && f.status === "loaded") families.add(fam);
      }
      const fam = [...families][0];
      return {
        applied: JSON.stringify(applied),
        probe: fam ? { family: fam, whole: probes.probeWholePixel(fam, "n") } : null,
      };
    }, documentId);
    const probe = result.probe;
    expect(probe, `no generated face loaded (layout: ${result.applied})`).not.toBeNull();
    // PMD_EDIT_SCALES.chromium is empty because this runner draws whole-pixel
    // advances (rule 6). A probe that reports subpixel advances means the list
    // is stale: #2864 can be measured, and this leg says so by failing.
    expect(probe?.whole, `${probe?.family} drew subpixel advances: measure #2864`).toBe(true);
  });
} else {
  test("places every word on its record at zoom 1", async ({ page }) => {
    await page.goto("/");
    await enterMode(page);
    expectPlaced(await placement(page, documentId), GOLDEN_WORDS);
  });

  test("places every word at every checked zoom step", async ({ page, browser }) => {
    // Well under the CI step's limit, so Playwright reports before the job dies.
    test.setTimeout(20 * 60_000);
    const misses: string[] = [];
    if (LEG === "msedge") {
      await countResizes(page);
      await page.goto("/");
      await enterMode(page);
      for (const s of ZOOM_STEPS) {
        const p = await (async () => {
          await zoomLive(page, s);
          await settle(page);
          return placement(page, documentId);
        })().catch((err: unknown) => {
          throw new Error(`zoom ${s}: ${err instanceof Error ? err.message : err}`, { cause: err });
        });
        if (!p.on || p.issues.length || p.words !== GOLDEN_WORDS)
          misses.push(`${s}: on ${p.on}, words ${p.words}, ${p.issues.join("; ")}`);
        else if (p.worstStart > PMD_EDIT_START_PT || p.worstBaseline > PMD_EDIT_START_PT)
          misses.push(
            `${s}: start ${p.worstStart} pt (${p.startMisses} over, worst ${p.worstStartAt}), baseline ${p.worstBaseline} pt`,
          );
        note(s, p);
      }
    } else {
      for (const s of ZOOM_STEPS) {
        const { ctx, page: p0 } = await windowAt(browser, s);
        try {
          expect(await p0.evaluate(() => window.devicePixelRatio)).toBeCloseTo(s, 6);
          await enterMode(p0);
          const p = await placement(p0, documentId);
          if (!p.on || p.issues.length || p.words !== GOLDEN_WORDS)
            misses.push(`${s}: on ${p.on}, words ${p.words}, ${p.issues.join("; ")}`);
          else if (p.worstStart > PMD_EDIT_START_PT || p.worstBaseline > PMD_EDIT_START_PT)
            misses.push(
              `${s}: start ${p.worstStart} pt (${p.startMisses} over, worst ${p.worstStartAt}), baseline ${p.worstBaseline} pt`,
            );
          note(s, p);
        } catch (err) {
          throw new Error(`zoom ${s}: ${err instanceof Error ? err.message : err}`, { cause: err });
        } finally {
          await ctx.close();
        }
      }
    }
    expect(misses).toEqual([]);
  });

  test("an unchecked zoom offers no editing", async ({ page, browser }) => {
    if (LEG === "msedge") {
      await countResizes(page);
      await page.goto("/");
      await enterMode(page);
      await zoomLive(page, OFF_LIST_SCALE);
      await expect(page.locator(".pmd-pe-on")).toHaveCount(0, { timeout: 10_000 });
      await expect(page.getByTestId("pmd-edit-note")).toContainText("at this zoom");
      await expect(page.getByTestId("pmd-view-switch-edit")).toHaveCount(0);
    } else {
      const { ctx, page: p0 } = await windowAt(browser, OFF_LIST_SCALE);
      try {
        await p0.locator(".tiptap p").first().waitFor({ timeout: 20_000 });
        await p0.getByTestId("pmd-view-switch-pages").click();
        await p0.locator("[data-testid=pmd-pages-view] img").first().waitFor({ timeout: 30_000 });
        await expect(p0.getByTestId("pmd-view-switch-edit")).toHaveCount(0);
      } finally {
        await ctx.close();
      }
    }
  });

  test("the caret crosses gaps and follows the engine's lines", async ({ page }) => {
    await page.goto("/");
    await enterMode(page);
    const miss = await caretChecks(page);
    expect(miss.issues, miss.issues.join("; ")).toEqual([]);
    expect(miss.gaps).toBeGreaterThan(5);
    expect(miss.worstGapPx).toBeLessThanOrEqual(1);
  });

  test("at a paired block's start, below its first spacer, the caret and typing stay on the text", async ({
    page,
  }) => {
    // PR 4.5's `s0`: a paired block not at its page's top starts with a spacer
    // of some height, and nothing of the block's text comes before it. Each
    // way of reaching the block's start must leave the caret on the first
    // character's line (not on the spacer, whose box overlaps that line), and
    // what it types on that line, beside the text that follows.
    const ways = ["ArrowLeft", "click", ...(LEG === "msedge" ? ["ime"] : [])] as const;
    for (const how of ways) {
      await page.goto("/");
      await enterMode(page);
      const at = await page.evaluate((drawn) => {
        const blocks = [...document.querySelectorAll<HTMLElement>(drawn)];
        const i = blocks.findIndex((b) => {
          const s0 = b.querySelector<HTMLElement>(".pmd-pe-brk");
          return s0 && s0.getBoundingClientRect().height > 2 && (b.textContent ?? "").length > 8;
        });
        if (i < 0) return null;
        const t = document.createTreeWalker(blocks[i], NodeFilter.SHOW_TEXT).nextNode() as Text;
        const r = document.createRange();
        r.setStart(t, 0);
        r.setEnd(t, 1);
        const box = r.getBoundingClientRect();
        return { i, top: box.top, left: box.left, text: blocks[i].textContent ?? "" };
      }, DRAWN_P);
      expect(at, "a paired block with a first spacer above 0").not.toBeNull();
      const target = `target #${at!.i} of the drawn blocks at top ${at!.top}, ${JSON.stringify(at!.text.slice(0, 16))}`;
      const block = page.locator(DRAWN_P).nth(at!.i);
      if (how === "click") {
        const box = (await block.boundingBox())!;
        await page.mouse.click(Math.max(box.x + 1, at!.left - 4), at!.top + 4);
      } else {
        // The caret after the first character, then ArrowLeft onto the start.
        // Not a click and Home: Home goes to the start of the engine line the
        // click landed on, which in a long block need not be its first.
        await page.evaluate(
          ([drawn, i]) => {
            const b = [...document.querySelectorAll<HTMLElement>(drawn)][i];
            const t = document.createTreeWalker(b, NodeFilter.SHOW_TEXT).nextNode() as Text;
            // biome-ignore lint/suspicious/noExplicitAny: the Tiptap editor on its element
            const ed = (document.querySelector(".ProseMirror") as any).editor;
            const pos: number = ed.view.posAtDOM(t, 1);
            ed.chain().setTextSelection(pos).run(); // selection-ok: test puts the caret after the first character
            ed.view.focus();
          },
          [DRAWN_P, at!.i] as const,
        );
        // The key only once the DOM caret is after that first character: in
        // WebKit the selection can reach the DOM a frame later, and ArrowLeft
        // pressed before it moves nothing (a CI run typed "TQhis").
        await page.waitForFunction(
          ([drawn, i]) => {
            const s = window.getSelection();
            const b = [...document.querySelectorAll<HTMLElement>(drawn)][i];
            const t = document.createTreeWalker(b, NodeFilter.SHOW_TEXT).nextNode();
            return !!s && s.isCollapsed && s.focusNode === t && s.focusOffset === 1;
          },
          [DRAWN_P, at!.i] as const,
        );
        await page.keyboard.press("ArrowLeft");
      }
      const caret = await page.evaluate(() => {
        const s = window.getSelection();
        const r = s?.rangeCount ? s.getRangeAt(0) : null;
        const n = s?.focusNode;
        const el = n?.nodeType === 1 ? (n as Element) : n?.parentElement;
        // Where the caret is, for the message when it is off the line.
        const box = el?.getBoundingClientRect();
        const block = el?.closest(".pmd-pe-on > *");
        const blocks = [...document.querySelectorAll(".pmd-pe-on > *")];
        const where = `${n?.nodeName}.${el?.className ?? ""}@${s?.focusOffset} text ${JSON.stringify(n?.textContent?.slice(0, 8))} box top ${box?.top} h ${box?.height}, block #${block ? blocks.indexOf(block) : -1} ${JSON.stringify(block?.textContent?.slice(0, 16))}`;
        return r ? { top: (r.getClientRects()[0] ?? r.getBoundingClientRect()).top, where } : null;
      });
      expect(caret, `${how}: a caret`).not.toBeNull();
      expect(
        Math.abs(caret!.top - at!.top),
        `${how}: caret on the first line (caret in ${caret!.where}; ${target})`,
      ).toBeLessThanOrEqual(1);
      if (how === "ime") {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Input.imeSetComposition", {
          text: "ク",
          selectionStart: 1,
          selectionEnd: 1,
        });
        // The composition reaches the document a task later: commit only once it shows.
        await expect.poll(() => block.textContent()).toMatch(/^ク/);
        await cdp.send("Input.insertText", { text: "ク" });
      } else await page.keyboard.type("Q");
      const typed = how === "ime" ? "ク" : "Q";
      await expect
        .poll(() => block.textContent(), { message: `${how}: typed at the block's start` })
        .toBe(typed + at!.text);
      const first = await page.evaluate(
        ([drawn, i, ch]) => {
          const b = [...document.querySelectorAll<HTMLElement>(drawn)][i];
          if (!b || !(b.textContent ?? "").startsWith(ch)) return null;
          // The typed text, and the character after it, on one line.
          const walker = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
          const tops: number[] = [];
          for (let t = walker.nextNode() as Text | null; t && tops.length < ch.length + 1; ) {
            for (let k = 0; k < t.length && tops.length < ch.length + 1; k++) {
              const r = document.createRange();
              r.setStart(t, k);
              r.setEnd(t, k + 1);
              tops.push(r.getBoundingClientRect().top);
            }
            t = walker.nextNode() as Text | null;
          }
          return tops.length > ch.length ? Math.abs(tops[0] - tops[ch.length]) : null;
        },
        [DRAWN_P, at!.i, typed] as const,
      );
      expect(first, `${how}: typed text starts the block`).not.toBeNull();
      expect(first!, `${how}: typed text on the line it starts`).toBeLessThanOrEqual(1);
      await page.keyboard.press("Backspace");
      expect(await block.textContent(), `${how}: Backspace takes the typed text`).toBe(at!.text);
    }
  });

  test("typing settles and the block pairs again", async ({ page }) => {
    await page.goto("/");
    await enterMode(page);
    // A plain paragraph (a directive's marker lines are raw text: typing on one
    // changes the file's structure, and a layout of that has no click data).
    const target = page.locator(DRAWN_P, { hasText: "a no-break space keeps" });
    await target.click();
    await page.keyboard.press("End");
    await page.keyboard.type(
      " and it grows by enough words that it wraps onto at least one more line of the page",
    );
    await settle(page, 30_000);
    expectPlaced(await placement(page, documentId));
    await page.keyboard.press("Enter");
    await page.keyboard.type("A new paragraph.");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("ControlOrMeta+z");
    await settle(page, 30_000);
    expectPlaced(await placement(page, documentId));
  });

  // The fidelity sample has no soft line end: this copy adds one, typed as a
  // person would (Windows hand test of PR 3027, 2027-01-02: Enter there, then
  // "Always", gave "lwaysA", and the mode ended).
  for (const at of ["end", "start"] as const) {
    test(`Enter at a soft line end's ${at}, then typing, keeps the letters in order`, async ({
      page,
    }) => {
      const soft = path.join(dir, "soft.pmd");
      const body = fs.readFileSync(file, "utf8");
      const heading = "## Headings with ids {#headings}";
      fs.writeFileSync(
        soft,
        body.replace(
          heading,
          `First soft line ends here.\nSecond soft line follows it.\n\n${heading}`,
        ),
      );
      documentId = await openSample(mcp, soft);
      await page.goto("/");
      await enterMode(page);
      const para = page.locator(DRAWN_P, { hasText: "First soft line" });
      // Where a person clicks: the right edge of "here." or the left of "Second".
      const word = para.locator("span.pmd-pe-run", {
        hasText: at === "end" ? /^here\.$/ : /^Second$/,
      });
      const box = await word.first().boundingBox();
      if (!box) throw new Error("the soft line's word is not drawn");
      await page.mouse.click(
        at === "end" ? box.x + box.width - 1 : box.x + 1,
        box.y + box.height / 2,
      );
      await page.keyboard.press("Enter");
      await page.keyboard.type("Always ");
      await expect(page.locator(".tiptap")).toContainText("Always Second soft line follows it.");
      await settle(page, 30_000);
      expectPlaced(await placement(page, documentId));
      expect(await page.locator(".tiptap").innerText()).toContain("First soft line ends here.");
    });
  }

  // Windows hand test of PR 3027, 2027-01-02: a new item drew 10 px high,
  // over the item above, until the next layout.
  test("Enter at a list item's end: the new item is drawn where the layout then puts it", async ({
    page,
  }) => {
    const list = path.join(dir, "list.pmd");
    const heading = "## Headings with ids {#headings}";
    const items = "1. Alpha item ends here.\n2. Beta item follows it.\n\n";
    fs.writeFileSync(list, fs.readFileSync(file, "utf8").replace(heading, items + heading));
    documentId = await openSample(mcp, list);
    await page.goto("/");
    await enterMode(page);
    const top = (text: string) =>
      page.evaluate((t) => {
        const p = [...document.querySelectorAll(".pmd-pe-on li > p")].find((e) =>
          e.textContent?.includes(t),
        );
        if (!p) return null;
        // Its text's boxes only, never a spacer widget's.
        const rects: DOMRect[] = [];
        const walk = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
        const r = document.createRange();
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          r.selectNodeContents(n);
          for (const x of r.getClientRects()) if (x.height > 0) rects.push(x);
        }
        if (!rects.length) return null;
        return {
          top: Math.min(...rects.map((x) => x.top)),
          bottom: Math.max(...rects.map((x) => x.bottom)),
        };
      }, text);
    const word = page.locator(".pmd-pe-on li > p", { hasText: "Alpha item" });
    const here = await word
      .locator("span.pmd-pe-run", { hasText: /^here\.$/ })
      .first()
      .boundingBox();
    if (!here) throw new Error("the item's last word is not drawn");
    await page.mouse.click(here.x + here.width - 1, here.y + here.height / 2);
    await page.keyboard.press("Enter");
    await page.keyboard.type("Gamma");
    // A second one, after the typed one (review 22: its line boxes are a whole pitch high).
    await page.keyboard.press("Enter");
    await page.keyboard.type("Delta");
    const alpha = await top("Alpha item");
    const typed = await top("Gamma");
    const next = await top("Delta");
    // The item below them moves down with them (the Windows retry: 14 px, not 24).
    const below = await top("Beta item");
    expect(alpha && typed && next && below, "the items drawn").toBeTruthy();
    expect(below!.top).toBeGreaterThanOrEqual(next!.bottom - 1);
    // Never over the item above (within a glyph's overhang of a pixel).
    expect(typed!.top).toBeGreaterThanOrEqual(alpha!.bottom - 1);
    expect(next!.top).toBeGreaterThanOrEqual(typed!.bottom - 1);
    await settle(page, 30_000);
    expectPlaced(await placement(page, documentId));
    const laid = await top("Gamma");
    const laidNext = await top("Delta");
    // Within 2 px of where the layout puts them.
    expect(Math.abs(typed!.top - laid!.top)).toBeLessThanOrEqual(2);
    expect(Math.abs(next!.top - laidNext!.top)).toBeLessThanOrEqual(2);
    const laidBelow = await top("Beta item");
    // Within a glyph's overhang more: it sits below two typed items.
    expect(Math.abs(below!.top - laidBelow!.top)).toBeLessThanOrEqual(3);
  });

  test("a comment from Claude, then an edit elsewhere: the re-layout places every word", async ({
    page,
  }) => {
    // PR 4.7: a new layout keeps the lengths of blocks whose DOM is the same.
    // Claude's comment redraws its block (a decoration splits the text), so
    // that block is measured afresh and the rest are kept; every word must
    // still be on its record after the re-layout.
    await page.goto("/");
    await enterMode(page);
    const text = (await mcp.callTool("tandem_getTextContent", { documentId })) as {
      data?: { text?: string };
    };
    const flat = text.data?.text ?? "";
    const at = flat.indexOf("the");
    expect(at).toBeGreaterThan(0);
    await mcp.callTool("tandem_comment", {
      documentId,
      from: at,
      to: at + 3,
      text: "A note from the 6b check.",
    });
    // Drawn in the page text (a decoration that splits its block's DOM).
    await expect(page.locator(".pmd-pe-on [data-annotation-id]").first()).toBeVisible({
      timeout: 15_000,
    });
    await page.locator(".tiptap p", { hasText: "This line is filled" }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" and more");
    await settle(page, 30_000);
    expectPlaced(await placement(page, documentId));
  });

  test("edits from Claude and from another window pair again", async ({ page, browser }) => {
    await page.goto("/");
    await enterMode(page);
    const text = (await mcp.callTool("tandem_getTextContent", { documentId })) as {
      data?: { text?: string };
    };
    const flat = text.data?.text ?? "";
    const at = flat.indexOf("the");
    expect(at).toBeGreaterThan(0);
    await mcp.callTool("tandem_edit", { documentId, from: at, to: at + 3, newText: "this" });
    await settle(page, 30_000);
    expectPlaced(await placement(page, documentId));
    const other = await browser.newContext({ viewport: VIEW });
    try {
      const p2 = await other.newPage();
      await p2.goto("/");
      await p2.locator(".tiptap p", { hasText: "This line is filled" }).click();
      await p2.keyboard.press("End");
      await p2.keyboard.type(" edited elsewhere");
      await settle(page, 30_000);
      expectPlaced(await placement(page, documentId));
    } finally {
      await other.close();
    }
  });
}
