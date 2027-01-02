/**
 * 6b on more than the fidelity sample (fault list of 2027-01-01): Bryan's
 * made-up documents and two of the repo's fixtures, each opened in the mode,
 * placed against its record, typed into, and laid out again. Before this,
 * four of them could not open in the mode at all (a picture's caption, a
 * strike-through, a two-column box) and nothing caught it, because 6b opened
 * only the fidelity sample and the long one.
 *
 * Edge leg only: the chromium leg offers no editing, and the WebKit leg has not
 * run these yet (owed by the WebKit flip PR). `scripts/ci/pmd-edit-6b-proof.mjs`
 * names each test on that leg.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { PMD_EDIT_START_PT } from "../../src/shared/pmd/edit-scales";
import {
  closeAll,
  DRAWN_P,
  enterMode,
  LEG,
  newMcp,
  openSample,
  placement,
  settle,
} from "./pmd-edit-helpers";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures");

/**
 * Each sample, and the fewest words the mode must place on it: what this
 * check's first run placed, less a tenth (a later layout change may move a
 * few words either way; a fault that refuses a whole kind of block moves many).
 */
const SAMPLES: readonly { file: string; words: number }[] = [
  { file: "pmd-samples/1-service-agreement.pmd", words: 378 },
  { file: "pmd-samples/2-garden-newsletter.pmd", words: 171 },
  { file: "pmd-samples/4-invoice.pmd", words: 56 },
  { file: "pmd-samples/5-signup-form.pmd", words: 36 },
  { file: "pmd-samples/7-everyday-plan.pmd", words: 160 },
  { file: "pmd/article.pmd", words: 679 },
  { file: "pmd/report.pmd", words: 43 },
];

/**
 * Where the block holding `marker` is drawn, in client px from the page's
 * left: its text's left and right, its text's top and the bottom of the text
 * of the nearest drawn block before it, and the body's left margin (the
 * smallest start of a paired block's text). Blocks are leaves: a list item's
 * paragraph, not the list. Run in the page.
 */
function typedPlace(marker: string) {
  const root = document.querySelector(".pmd-pe-on");
  if (!root) return null;
  const box = root.getBoundingClientRect();
  // The leaves: a list's, item's or quote's children stand in for it (L2b).
  const leavesOf = (el: Element): Element[] =>
    [...el.children].flatMap((c) =>
      /^(UL|OL|LI|BLOCKQUOTE)$/.test(c.tagName) ? leavesOf(c) : [c],
    );
  const kids = leavesOf(root);
  const textRects = (el: Element) => {
    const out: DOMRect[] = [];
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const r = document.createRange();
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      r.selectNodeContents(n);
      for (const x of r.getClientRects()) if (x.width > 0 && x.height > 0) out.push(x);
    }
    return out;
  };
  const at = kids.findIndex((k) => k.textContent?.includes(marker));
  if (at < 0) return null;
  const own = textRects(kids[at]);
  let prevBottom = Number.NEGATIVE_INFINITY;
  for (let i = at - 1; i >= 0 && prevBottom === Number.NEGATIVE_INFINITY; i--) {
    const rs = textRects(kids[i]);
    if (rs.length > 0) prevBottom = Math.max(...rs.map((x) => x.bottom));
  }
  const paired = kids.filter(
    (k) =>
      k.querySelector(":scope > .pmd-pe-brk") &&
      !k.classList.contains("pmd-pe-flow") &&
      !k.classList.contains("pmd-pe-free"),
  );
  // How far a face's text box stands past its line where the layout set the
  // pitch itself: the flowing blocks (`flowCss`), not the typed block (`-t`,
  // `textPitchCss`), so a wrong `-t` pitch cannot widen its own allowance
  // (PR 3025 review 4). A typed paragraph may meet the line above by that.
  let overhang = 0;
  for (const k of kids) {
    if (k === kids[at] || !k.classList.contains("pmd-pe-flow")) continue;
    const lh = Number.parseFloat(getComputedStyle(k).lineHeight);
    const hs = textRects(k).map((x) => x.height);
    if (Number.isFinite(lh) && hs.length > 0) overhang = Math.max(overhang, Math.max(...hs) - lh);
  }
  const bodyLeft = Math.min(...paired.flatMap((k) => textRects(k).map((x) => x.left - box.left)));
  return {
    left: Math.min(...own.map((x) => x.left)) - box.left,
    right: Math.max(...own.map((x) => x.right)) - box.left,
    top: Math.min(...own.map((x) => x.top)),
    prevBottom,
    overhang,
    bodyLeft,
    width: box.width,
    classes: kids[at].className,
  };
}

/** Typed text stays inside the page's margins, and below the block before it (faults 1 and 2). */
async function expectInPlace(page: import("@playwright/test").Page, marker: string) {
  const p = await page.evaluate(typedPlace, marker);
  expect(p, `a block holding ${marker}`).not.toBeNull();
  const where = JSON.stringify(p);
  expect(p!.left, where).toBeGreaterThanOrEqual(p!.bodyLeft - 2);
  expect(p!.right, where).toBeLessThanOrEqual(p!.width - p!.bodyLeft + 2);
  // A block with the page's face and pitch (`-t`) comes no nearer than the
  // flowing blocks' text stands past their lines; any other within 2 px.
  const paged = /(^| )pmd-pe-x\d+-t( |$)/.test(p!.classes);
  expect(p!.top, where).toBeGreaterThanOrEqual(
    p!.prevBottom - (paged ? Math.max(2, p!.overhang + 0.5) : 2),
  );
  return p!;
}

/** Whether the caret is inside a node of kind `kind`. */
function caretIn(page: import("@playwright/test").Page, kind: string): Promise<boolean> {
  return page.evaluate((k) => {
    // biome-ignore lint/suspicious/noExplicitAny: the Tiptap editor on its own element
    const ed = (document.querySelector(".ProseMirror") as any)?.editor;
    const $head = ed.state.selection.$head;
    for (let d = $head.depth; d > 0; d--) if ($head.node(d).type.name === k) return true;
    return false;
  }, kind);
}

/**
 * Deletes the text `marker` with the editor's own command (an empty item or
 * paragraph it leaves is deleted too), as the person's Backspaces would.
 */
async function removeText(page: import("@playwright/test").Page, marker: string): Promise<void> {
  await page.evaluate((m) => {
    // biome-ignore lint/suspicious/noExplicitAny: the Tiptap editor on its own element
    const ed = (document.querySelector(".ProseMirror") as any)?.editor;
    let at = -1;
    let whole: { from: number; to: number } | null = null;
    ed.state.doc.descendants((n: any, p: number) => {
      if (at >= 0 || !n.isTextblock) return;
      const i = n.textContent.indexOf(m);
      if (i < 0) return;
      at = p + 1 + i;
      if (n.textContent === m) whole = { from: p, to: p + n.nodeSize };
    });
    if (at < 0) return;
    if (whole) {
      // An item holding only the marker: lifted out and removed, as Backspace twice.
      const w = whole as { from: number; to: number };
      const $ = ed.state.doc.resolve(w.from);
      const li = $.depth > 0 && $.parent.type.name === "listItem" ? $.before() : null;
      const from = li ?? w.from;
      const to = li === null ? w.to : from + ed.state.doc.nodeAt(from).nodeSize;
      ed.commands.deleteRange({ from, to });
    } else ed.commands.deleteRange({ from: at, to: at + m.length });
  }, marker);
}

let mcp: ReturnType<typeof newMcp>;
let dir = "";

if (LEG === "msedge") {
  test.describe("samples", () => {
    test.beforeEach(async ({ context }) => {
      // As edit-on-page.spec.ts: a local Chromium run by hand reads as Edge.
      if (process.env.PMD_EDIT_BROWSER)
        await context.addInitScript(() => {
          Object.defineProperty(navigator, "userAgentData", {
            value: { brands: [{ brand: "Microsoft Edge", version: "159" }] },
          });
        });
      mcp = newMcp();
      await mcp.connect();
      await closeAll(mcp);
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pmd-samples-"));
    });
    test.afterEach(async () => {
      await closeAll(mcp).catch(() => {});
      await mcp.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    for (const { file, words } of SAMPLES)
      test(`samples: ${path.basename(file)} opens in the mode, places its words, and keeps typing in its block`, async ({
        page,
      }) => {
        // About 13 s each locally: a tight limit keeps the seven inside the leg's budget.
        test.setTimeout(90_000);
        const copy = path.join(dir, path.basename(file));
        fs.copyFileSync(path.join(FIXTURES, file), copy);
        const documentId = await openSample(mcp, copy);
        await page.goto("/");
        await enterMode(page);
        const placed = async () => {
          const p = await placement(page, documentId);
          test.info().annotations.push({
            type: "placement",
            description: `${p.words} words in ${p.blocks} blocks; start ${p.worstStart.toFixed(4)} pt, baseline ${p.worstBaseline.toFixed(4)} pt`,
          });
          expect(p.issues, p.issues.join("; ")).toEqual([]);
          expect(p.on).toBe(true);
          expect(p.words).toBeGreaterThanOrEqual(words);
          expect(p.worstStart, p.worstStartAt).toBeLessThanOrEqual(PMD_EDIT_START_PT);
          expect(p.worstBaseline).toBeLessThanOrEqual(PMD_EDIT_START_PT);
        };
        await placed();
        // Typing at the end of the first paired paragraph lands in that paragraph.
        const target = page.locator(DRAWN_P).first();
        const before = (await target.textContent()) ?? "";
        await target.click();
        await page.keyboard.press("End");
        await page.keyboard.type(" zqx");
        await expect(page.locator(".pmd-pe-on")).toHaveCount(1);
        const blocks = await page.evaluate(() =>
          [...(document.querySelector(".pmd-pe-on")?.children ?? [])]
            .map((e) => e.textContent ?? "")
            .filter((t) => t.includes("zqx")),
        );
        expect(blocks).toHaveLength(1);
        // Wherever End put the caret (a wrapped line's end), the rest is the block's own text.
        expect(blocks[0].replace(" zqx", "")).toBe(before);
        await expectInPlace(page, "zqx");
        // A paragraph made by Enter takes the column of the one before it (R18).
        await page.keyboard.press("End");
        await page.keyboard.press("Enter");
        await page.keyboard.type("nqv");
        await expectInPlace(page, "nqv");
        // Taken back out, so the layout after is the one the typing alone makes.
        for (let i = 0; i < 4; i++) await page.keyboard.press("Backspace");
        await settle(page, 30_000);
        await placed();
      });

    test("samples: undo of Enter keeps the joined paragraph in place, and Enter's paragraph in the page's face", async ({
      page,
    }) => {
      // Windows faults 1 and 2 (2027-01-01): the undo, a y-sync replace, left
      // the joined paragraph free (it went up onto the table above it), and
      // the new paragraph showed in Tandem's own font.
      test.setTimeout(90_000);
      const copy = path.join(dir, "report.pmd");
      fs.copyFileSync(path.join(FIXTURES, "pmd/report.pmd"), copy);
      await openSample(mcp, copy);
      await page.goto("/");
      await enterMode(page);
      await settle(page, 30_000);
      const holding = (marker: string) =>
        page.evaluate((marker) => {
          const el = [...(document.querySelector(".pmd-pe-on")?.children ?? [])].find((e) =>
            (e.textContent ?? "").includes(marker),
          );
          if (!el) return null;
          return {
            top: el.getBoundingClientRect().top,
            classes: el.className,
            face: getComputedStyle(el).fontFamily,
          };
        }, marker);
      await page.locator(DRAWN_P).first().click();
      await page.keyboard.press("End");
      await page.keyboard.type(" zqx");
      // Right there, in the middle of the paragraph: the undo joins its two halves again.
      await page.keyboard.press("Enter");
      await page.keyboard.type("nqv");
      const made = await holding("nqv");
      expect(made?.classes).toContain("pmd-pe-free");
      expect(made?.face, JSON.stringify(made)).toMatch(/^"?pmd-/);
      await settle(page, 30_000);
      const laid = await holding("zqx");
      expect(laid).not.toBeNull();
      // One undo step takes out " zqx", Enter and "nqv" together.
      await page.keyboard.press("Control+z");
      await expect.poll(async () => (await holding("nqv")) === null).toBe(true);
      const undone = await holding("Revenue grew");
      expect(undone?.classes, JSON.stringify(undone)).toContain("pmd-pe-flow");
      expect(
        Math.abs((undone?.top ?? 0) - (laid?.top ?? 0)),
        JSON.stringify({ laid, undone }),
      ).toBeLessThanOrEqual(8);
    });

    test("samples: a typed caption stays centred, and a first-column paragraph in its column", async ({
      page,
    }) => {
      test.setTimeout(90_000);
      const copy = path.join(dir, "2-garden-newsletter.pmd");
      fs.copyFileSync(path.join(FIXTURES, "pmd-samples/2-garden-newsletter.pmd"), copy);
      const documentId = await openSample(mcp, copy);
      await page.goto("/");
      await enterMode(page);
      await settle(page, 30_000);
      const typeAtEnd = async (starts: string, marker: string) => {
        const block = page.locator(DRAWN_P).filter({ hasText: starts }).first();
        await block.scrollIntoViewIfNeeded();
        await block.click();
        // The block's very end, not its line's: the editor's own command.
        await page.evaluate(() => {
          // biome-ignore lint/suspicious/noExplicitAny: the Tiptap editor on its own element
          const ed = (document.querySelector(".ProseMirror") as any)?.editor;
          const $h = ed.state.selection.$head;
          ed.commands.setTextSelection($h.end()); // selection-ok: the test's caret at its block's end
        });
        await page.keyboard.type(marker);
        await expect(page.locator(".pmd-pe-on")).toHaveCount(1);
        return expectInPlace(page, marker.trim());
      };
      const caption = await typeAtEnd("What we picked in 2026", " zqc");
      expect(caption.classes).toContain("pmd-pe-flow");
      expect(Math.abs((caption.left + caption.right) / 2 - caption.width / 2)).toBeLessThanOrEqual(
        3,
      );
      const column = await typeAtEnd("The spring was wet", " zqs");
      expect(column.right, JSON.stringify(column)).toBeLessThanOrEqual(column.width / 2 + 2);
      // A new zoom before the next layout keeps both in place (PR 3010 review):
      // the pass measures only paired blocks again.
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: Math.round(1400 / 1.25),
        height: Math.round(1000 / 1.25),
        deviceScaleFactor: 1.25,
        mobile: false,
      });
      await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBeCloseTo(1.25, 6);
      await page.waitForTimeout(300);
      await expect(page.locator(".pmd-pe-on")).toHaveCount(1);
      const zoomed = await expectInPlace(page, "zqs");
      expect(zoomed.right, JSON.stringify(zoomed)).toBeLessThanOrEqual(zoomed.width / 2 + 2);
      await expectInPlace(page, "zqc");
      // And the blocks still paired were measured again at the new scale (review 3):
      // their words start on the record, as at the first. (Not their baselines: the
      // typed blocks grew, and only the next layout moves what is below them.)
      await expect(page.locator(".pmd-pe-on")).toHaveCount(1);
      const p = await placement(page, documentId);
      expect(p.worstStart, p.worstStartAt).toBeLessThanOrEqual(PMD_EDIT_START_PT);
    });

    test("samples: a click on a table opens the Text view with the caret in that table", async ({
      page,
    }) => {
      test.setTimeout(90_000);
      const file = "pmd-samples/7-everyday-plan.pmd";
      const copy = path.join(dir, path.basename(file));
      fs.copyFileSync(path.join(FIXTURES, file), copy);
      await openSample(mcp, copy);
      await page.goto("/");
      await enterMode(page);
      await settle(page, 30_000);
      // A point on a list's drawing, from the page's own click map.
      const at = await page.evaluate(async () => {
        // biome-ignore lint/suspicious/noExplicitAny: modules Vite serves to the page
        const load = (u: string): Promise<any> => import(/* @vite-ignore */ u);
        const plugin = await load("/src/client/editor/pmd-page-edit/plugin.ts");
        const probes = await load("/src/client/editor/pmd-page-edit/probes.ts");
        // biome-ignore lint/suspicious/noExplicitAny: the Tiptap editor on its own element
        const ed = (document.querySelector(".ProseMirror") as any)?.editor;
        const st = plugin.pmdPageEditKey.getState(ed.state);
        const u = st.layout.underlay;
        const scale: number = probes.probeScale();
        const milli = (72 / 96) * 1000;
        for (let k = 0; k < st.collapsed.length; k++) {
          const pos = st.collapsed[k];
          const id = st.collapsedIds[k];
          if (pos === null || id === null) continue;
          const node = ed.state.doc.nodeAt(pos);
          if (!node || node.type.name !== "table") continue;
          for (let n = 0; n < u.images.count; n++) {
            const hits = u.images.hits(n);
            // A collapsed leaf's id is its layout path's key ("3" for the fourth block).
            const row = hits?.rows.find(
              (r: number[]) => r[3] >= 0 && String(hits.paths[r[3]][0]) === id,
            );
            if (!row) continue;
            const top = n * (u.height + u.gap);
            const pageY = () =>
              ed.view.dom.getBoundingClientRect().top + (top + (row[0] - 3000) / milli) * scale;
            const scroller = document.querySelector(".editor-scroll");
            if (scroller) scroller.scrollTop += pageY() - window.innerHeight / 2;
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            return {
              x: ed.view.dom.getBoundingClientRect().left + ((row[1] + 2000) / milli) * scale,
              y: pageY(),
            };
          }
        }
        return null;
      });
      expect(at, "a table drawn on a page whose click map came").not.toBeNull();
      await page.mouse.click(at!.x, at!.y);
      await expect(page.locator(".pmd-pe-on")).toHaveCount(0);
      await expect(page.getByTestId("pmd-edit-note")).toContainText(
        "can't be edited on the page yet",
      );
      const inTable = await page.evaluate(() => {
        // biome-ignore lint/suspicious/noExplicitAny: the Tiptap editor on its own element
        const ed = (document.querySelector(".ProseMirror") as any)?.editor;
        const $head = ed.state.selection.$head;
        for (let d = $head.depth; d > 0; d--) if ($head.node(d).type.name === "table") return true;
        return false;
      });
      expect(inTable).toBe(true);
    });

    test("samples: a paragraph turned into a list stays on the page and lays out again", async ({
      page,
    }) => {
      test.setTimeout(90_000);
      const copy = path.join(dir, "report.pmd");
      fs.copyFileSync(path.join(FIXTURES, "pmd/report.pmd"), copy);
      const documentId = await openSample(mcp, copy);
      await page.goto("/");
      await enterMode(page);
      await settle(page, 30_000);
      await page.locator(DRAWN_P).first().click();
      await page.keyboard.press("End");
      await page.keyboard.type(" zqb");
      const lists = await page.locator(".pmd-pe-on ul").count();
      await page.keyboard.press("Control+Shift+8");
      await expect(page.locator(".pmd-pe-on ul")).toHaveCount(lists + 1);
      // A structural edit lays out soon: the list is drawn and its words placed.
      await settle(page, 30_000);
      await expect(page.locator(".pmd-pe-on")).toHaveCount(1);
      expect(await caretIn(page, "bulletList")).toBe(true);
      const p = await placement(page, documentId);
      expect(p.issues, p.issues.join("; ")).toEqual([]);
      expect(p.worstStart, p.worstStartAt).toBeLessThanOrEqual(PMD_EDIT_START_PT);
    });

    test("samples: lists and quotes are edited on the page, item by item", async ({ page }) => {
      test.setTimeout(120_000);
      const file = "pmd-samples/7-everyday-plan.pmd";
      const copy = path.join(dir, path.basename(file));
      fs.copyFileSync(path.join(FIXTURES, file), copy);
      const documentId = await openSample(mcp, copy);
      await page.goto("/");
      await enterMode(page);
      await settle(page, 30_000);
      const item = (text: string) =>
        page.locator(".pmd-pe-on li > p").filter({ hasText: text }).first();
      // A click on item 2 then typing lands in item 2 (fault 3 for lists).
      const two = item("A way to pay");
      await two.scrollIntoViewIfNeeded();
      await two.click();
      await page.keyboard.press("End");
      await page.keyboard.type(" zqi");
      await expect(item("zqi")).toHaveText(/^A way to pay.* zqi$/);
      await expectInPlace(page, "zqi");
      // ArrowDown goes to item 3, not out of the list.
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("End");
      await page.keyboard.type(" zqd");
      await expect(item("zqd")).toHaveText(/^A list the bakers.* zqd$/);
      // Enter at an item's end makes an item, in the item's column, and the page catches up.
      await page.keyboard.press("Enter");
      await page.keyboard.type("zqn");
      await expect(page.locator(".pmd-pe-on ol > li").filter({ hasText: "zqn" })).toHaveCount(1);
      await expectInPlace(page, "zqn");
      // Tab makes it a level deeper; Shift+Tab brings it back.
      await page.keyboard.press("Tab");
      await expect(page.locator(".pmd-pe-on li li").filter({ hasText: "zqn" })).toHaveCount(1);
      await page.keyboard.press("Shift+Tab");
      await expect(page.locator(".pmd-pe-on li li").filter({ hasText: "zqn" })).toHaveCount(0);
      // Typing in a quote, then ArrowDown out of it.
      const quote = page.locator(".pmd-pe-on blockquote p").first();
      await quote.scrollIntoViewIfNeeded();
      await quote.click();
      await page.keyboard.press("End");
      await page.keyboard.type(" zqq");
      expect(await caretIn(page, "blockquote")).toBe(true);
      await expectInPlace(page, "zqq");
      await expect(page.locator(".pmd-pe-on")).toHaveCount(1);
      // Taken back out: the layout after places every word again.
      for (const m of [" zqq", "zqn", " zqd", " zqi"]) await removeText(page, m);
      await settle(page, 30_000);
      await expect(page.locator(".pmd-pe-on")).toHaveCount(1);
      const p = await placement(page, documentId);
      expect(p.issues, p.issues.join("; ")).toEqual([]);
      expect(p.worstStart, p.worstStartAt).toBeLessThanOrEqual(PMD_EDIT_START_PT);
    });

    // Windows retry of PR 3027 (2027-01-02): a block shown only in the
    // drawing (the report's note box, the newsletter's struck item) cannot
    // move before the next layout, and the items Enter moved down were drawn
    // over it. Until then its drawing is papered over.
    // The table below a heading: a table is drawn only, and its grid's rules
    // cross its text (the server takes them as the table's own).
    const REACHED: Record<string, { file: string; after: string; sel: string }> = {
      "report.pmd": { file: "pmd/report.pmd", after: "The Atlas launch in Europe.", sel: "li > p" },
      "2-garden-newsletter.pmd": {
        file: "pmd-samples/2-garden-newsletter.pmd",
        after: "Sharpen the shears",
        sel: "li > p",
      },
      "2-garden-newsletter.pmd's table": {
        file: "pmd-samples/2-garden-newsletter.pmd",
        after: "Dates",
        sel: "h2",
      },
    };
    for (const name of [
      "report.pmd",
      "2-garden-newsletter.pmd",
      "2-garden-newsletter.pmd's table",
    ]) {
      test(`samples: in ${name}, a drawn-only block the new items reach is papered over until the layout`, async ({
        page,
      }) => {
        test.setTimeout(90_000);
        const { file, after, sel } = REACHED[name];
        const copy = path.join(dir, path.basename(file));
        fs.copyFileSync(path.join(FIXTURES, file), copy);
        const documentId = await openSample(mcp, copy);
        await page.goto("/");
        await enterMode(page);
        await settle(page, 30_000);
        // Read before the edit: the layout it judges against is gone once the server lays out the edit.
        const drawn = await drawnNow(page, documentId);
        expect(drawn.length, "the runs answer sends drawn boxes").toBeGreaterThan(0);
        // The next layout is held back while it is judged: it would take the covers away.
        let hold = true;
        await page.route("**/api/pmd/runs?*", async (route) => {
          while (hold) await new Promise((r) => setTimeout(r, 100));
          await route.continue().catch(() => {}); // the page may have closed meanwhile
        });
        // A failed check must not leave held requests polling after the test.
        page.on("close", () => {
          hold = false;
        });
        const item = page.locator(`.pmd-pe-on ${sel}`).filter({ hasText: after }).first();
        await item.click();
        await page.keyboard.press("End");
        // A letter at the line's end moves nothing: nothing is papered over,
        // not a table whose cells' unseen text lies on its drawing, nor a
        // block the line above brushes (PR 3053 review, findings 1 and 4).
        await page.keyboard.type("q");
        await page.waitForTimeout(200);
        await expect(page.locator(".pmd-pe-cover")).toHaveCount(0);
        // Taken out, and laid out again, so Enter meets the block as the file has it.
        hold = false;
        await page.keyboard.press("Backspace");
        await settle(page, 30_000);
        hold = true;
        await item.click();
        await page.keyboard.press("End");
        await page.keyboard.press("Enter");
        await page.keyboard.type("zqa");
        await page.keyboard.press("Enter");
        await page.keyboard.type("zqb");
        await expect(page.locator(".pmd-pe-on p").filter({ hasText: "zqb" })).toHaveCount(1);
        await page.waitForTimeout(200); // a frame or two for the covers
        const judged = await coverCheck(page, drawn);
        hold = false;
        expect(judged.issues, judged.issues.join("; ")).toEqual([]);
        // The case is real: the new items do reach a drawn-only block.
        expect(judged.reached, JSON.stringify(judged)).toBeGreaterThan(0);
        expect(judged.uncovered, JSON.stringify(judged)).toEqual([]);
        // The next layout's drawings come without the covers.
        await settle(page, 30_000);
        await expect(page.locator(".pmd-pe-cover")).toHaveCount(0);
      });
    }
  });
}

/** The applied layout's drawn boxes for its first pages, as the window was sent them. */
async function drawnNow(page: import("@playwright/test").Page, documentId: string) {
  return page.evaluate(async (docId) => {
    // biome-ignore lint/suspicious/noExplicitAny: modules Vite serves to the page
    const load = (u: string): Promise<any> => import(/* @vite-ignore */ u);
    const plugin = await load("/src/client/editor/pmd-page-edit/plugin.ts");
    const runsMod = await load("/src/client/utils/pmd-runs.ts");
    // biome-ignore lint/suspicious/noExplicitAny: the Tiptap editor on its own element
    const ed = (document.querySelector(".ProseMirror") as any)?.editor;
    const st = ed && plugin.pmdPageEditKey.getState(ed.state);
    const count = document.querySelectorAll(".pmd-pe-under > [data-pmd-page]").length;
    if (!st?.layout || count < 1) return [];
    const runs = await runsMod.loadRuns(
      docId,
      st.layout.applied.key,
      0,
      Math.min(16, count),
      fetch,
      true,
    );
    return (runs?.drawn ?? []) as [string, number[][]][];
  }, documentId);
}

/**
 * The collapsed blocks whose drawing the editor's text overlaps, and which of
 * them no cover spans whole (in viewport px, a pixel's slack).
 */
async function coverCheck(page: import("@playwright/test").Page, sent: [string, number[][]][]) {
  return page.evaluate(async (sent) => {
    const out = { issues: [] as string[], reached: 0, uncovered: [] as string[] };
    // biome-ignore lint/suspicious/noExplicitAny: modules Vite serves to the page
    const load = (u: string): Promise<any> => import(/* @vite-ignore */ u);
    const plugin = await load("/src/client/editor/pmd-page-edit/plugin.ts");
    // biome-ignore lint/suspicious/noExplicitAny: the Tiptap editor on its own element
    const ed = (document.querySelector(".ProseMirror") as any)?.editor;
    const st = ed && plugin.pmdPageEditKey.getState(ed.state);
    if (!st?.layout) {
      out.issues.push("no layout applied");
      return out;
    }
    const boxes = [...document.querySelectorAll<HTMLElement>(".pmd-pe-under > [data-pmd-page]")];
    const drawn = new Map<string, number[][]>(sent);
    const text: DOMRect[] = [];
    const hidden = (st.collapsed as (number | null)[]).map((at) =>
      at === null ? null : (ed.view.nodeDOM(at) as Node | null),
    );
    for (const p of document.querySelectorAll(".pmd-pe-on li > p, .pmd-pe-on > p")) {
      // Not a collapsed leaf's own text, unseen over its own drawing.
      if (hidden.some((h) => h?.contains(p))) continue;
      const walk = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      const r = document.createRange();
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        if (n.parentElement?.closest(".ProseMirror-widget")) continue;
        r.selectNodeContents(n);
        for (const x of r.getClientRects()) if (x.height > 0 && x.width > 0) text.push(x);
      }
    }
    const PX = 96 / 72 / 1000;
    for (const id of st.collapsedIds as (string | null)[]) {
      for (const b of (id && drawn.get(id)) || []) {
        const box = boxes[b[0]];
        if (!box) continue;
        const pr = box.getBoundingClientRect();
        const k = (PX * pr.width) / box.offsetWidth;
        const on = {
          l: pr.left + b[1] * k,
          r: pr.left + b[2] * k,
          t: pr.top + b[3] * k,
          b: pr.top + b[4] * k,
        };
        const hit = text.some(
          (x) =>
            Math.min(x.right, on.r) - Math.max(x.left, on.l) > 1 &&
            Math.min(x.bottom, on.b) - Math.max(x.top, on.t) > 1,
        );
        if (!hit) continue;
        out.reached++;
        const spans = [...box.querySelectorAll<HTMLElement>(".pmd-pe-cover")].some((c) => {
          const cr = c.getBoundingClientRect();
          return (
            cr.left <= on.l + 1 &&
            cr.right >= on.r - 1 &&
            cr.top <= on.t + 1 &&
            cr.bottom >= on.b - 1
          );
        });
        if (!spans) out.uncovered.push(`${id} on page ${b[0]}`);
      }
    }
    return out;
  }, sent);
}
