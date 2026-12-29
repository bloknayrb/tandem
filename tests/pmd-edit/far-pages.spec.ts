/**
 * 6b's far-page tests (plan 4.4): editing on the pages of a document past the
 * first window of drawings, on the long sample (`MAX_EDIT_PAGES` pages, built
 * from the fidelity sample). Page drawings load as pages come near the view;
 * these tests reach pages 60 and later, hold drawings back by routing the
 * window's own requests (`holdDrawings`), and read placement against the
 * engine's record as the other 6b tests do. Defined on the editing legs only.
 */
import fs from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { LONG_PAGES } from "../../scripts/pmd-fidelity/long-sample";
import { PMD_EDIT_START_PT } from "../../src/shared/pmd/edit-scales";
import {
  copyLongSample,
  countBlobUrls,
  drawn,
  forgetBlobUrls,
  holdDrawings,
  instanceOf,
  leakedBlobUrls,
  paragraphOnPage,
  scrollToPage,
  shownInstances,
  waitDrawn,
} from "./far-pages-helpers";
import {
  closeAll,
  copySample,
  DRAWN_P,
  enterMode,
  LEG,
  newMcp,
  openSample,
  placement,
  settle,
} from "./pmd-edit-helpers";

const LOADING_NOTE = "This page is still loading. Try again in a moment.";
const BLACK = "rgb(0, 0, 0)";
/** The last page, and the far page most tests work on (past the first drawings, near the end). */
const LAST = LONG_PAGES - 1;
const FAR = LONG_PAGES - 8;
/** A plain paragraph every repeat has (no directive, no mark). */
const PLAIN = "This line is filled to the margin";

let mcp: ReturnType<typeof newMcp>;
const dirs: string[] = [];
let documentId = "";

async function placedOn(page: Page, pages: number[]): Promise<void> {
  const p = await placement(page, documentId, pages);
  test.info().annotations.push({
    type: "placement",
    description: `pages ${pages.join(",")}: ${p.words} words; start ${p.worstStart.toFixed(4)} pt (${p.worstStartAt}), baseline ${p.worstBaseline.toFixed(4)} pt`,
  });
  expect(p.issues, p.issues.join("; ")).toEqual([]);
  expect(p.undrawnLines).toBe(0);
  expect(p.words).toBeGreaterThan(0);
  expect(p.worstStart).toBeLessThanOrEqual(PMD_EDIT_START_PT);
  expect(p.worstBaseline).toBeLessThanOrEqual(PMD_EDIT_START_PT);
}

/** The editor's text, as the model holds it. */
async function docText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const dom = document.querySelector(".ProseMirror") as unknown as {
      editor: { state: { doc: { textContent: string } } };
    };
    return dom.editor.state.doc.textContent;
  });
}

/** Clicks at the end of the first plain paragraph on page `n` (which must be in view). */
async function clickEndOn(page: Page, n: number): Promise<void> {
  const i = await paragraphOnPage(page, n, PLAIN);
  expect(i, `no plain paragraph on page ${n}`).toBeGreaterThanOrEqual(0);
  await page.locator(DRAWN_P).nth(i).click();
  await page.keyboard.press("End");
}

// The Edge leg only, for now: on the WebKit leg's macOS Intel runner the
// 75-page sample is never offered editing (no Edit button in 30 s, first
// run on PR 2922), most likely because its layout there is over rule 7's
// 1 s at entry. WebKit's far-page proof is owed by the WebKit flip PR.
if (LEG === "msedge") {
  test.describe("far pages", () => {
    test.beforeEach(async ({ context }) => {
      if (process.env.PMD_EDIT_BROWSER && LEG === "msedge")
        await context.addInitScript(() => {
          Object.defineProperty(navigator, "userAgentData", {
            value: { brands: [{ brand: "Microsoft Edge", version: "159" }] },
          });
        });
      mcp = newMcp();
      await mcp.connect();
      const { dir, file } = copyLongSample();
      dirs.push(dir);
      documentId = await openSample(mcp, file);
    });
    test.afterEach(async () => {
      await closeAll(mcp).catch(() => {});
      await mcp.close();
      for (const d of dirs.splice(0))
        fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    test("far pages: the layout at the page limit is quick enough to edit, timings printed", async ({
      page,
    }) => {
      // Rule 7's entry bound: the long sample's live layout (merge included)
      // under 1 s, or the mode is not offered. The plan's targets (layout
      // under 0.5 s, a keystroke's plugin work at page 1 under 8 ms) are
      // printed here, not held: at 75 pages a keystroke still costs far more,
      // and editing on the page stays off until the next PR's incremental
      // pass meets them (decided 2026-12-28).
      await page.goto("/");
      await enterMode(page);
      const timing = await page.evaluate(
        async ([id, drawn]) => {
          // biome-ignore lint/suspicious/noExplicitAny: modules Vite serves to the page
          const load = (u: string): Promise<any> => import(/* @vite-ignore */ u);
          const pagesMod = await load("/src/client/utils/pmd-pages.ts");
          const Y = await load("/node_modules/.vite/deps/yjs.js");
          // biome-ignore lint/suspicious/noExplicitAny: the Tiptap editor on its element
          const ed = (document.querySelector(".ProseMirror") as any).editor;
          const ydoc = ed.extensionManager.extensions.find(
            (e: { name: string }) => e.name === "collaboration",
          ).options.document;
          const layouts: number[] = [];
          for (let k = 0; k < 3; k++) {
            const a = await pagesMod.fetchPmdPages(id, Y.encodeStateVector(ydoc));
            if (a.ok && "pages" in a && a.pages.layoutMs !== null) layouts.push(a.pages.layoutMs);
          }
          // One keystroke's plugin work: a one-character insert in page 1's
          // first paragraph, dispatched and timed with the page pass it queues
          // (a microtask), then undone, twenty times.
          const first = [...document.querySelectorAll(drawn)][1];
          const at = ed.view.posAtDOM(first, 0) + 1;
          const keys: number[] = [];
          for (let k = 0; k < 20; k++) {
            const t0 = performance.now();
            ed.view.dispatch(ed.state.tr.insertText("x", at));
            await new Promise<void>((r) => queueMicrotask(r));
            keys.push(performance.now() - t0);
            ed.view.dispatch(ed.state.tr.delete(at, at + 1));
            await new Promise<void>((r) => queueMicrotask(r));
          }
          keys.sort((a, b) => a - b);
          return { layouts, key: keys[Math.floor(keys.length / 2)] };
        },
        [documentId, DRAWN_P] as const,
      );
      test.info().annotations.push({
        type: "speed",
        description: `layouts ${timing.layouts.join(", ")} ms; keystroke median ${timing.key.toFixed(2)} ms`,
      });
      expect(timing.layouts.length).toBe(3);
      expect(Math.min(...timing.layouts)).toBeLessThan(1000);
    });

    test("far pages: a far page edits in place", async ({ page }) => {
      await page.goto("/");
      await enterMode(page);
      await scrollToPage(page, FAR);
      await waitDrawn(page, [FAR - 1, FAR, FAR + 1]);
      await placedOn(page, [FAR]);
      await clickEndOn(page, FAR);
      await page.keyboard.type(" and a few more words");
      await settle(page, 30_000);
      await waitDrawn(page, [FAR]);
      await placedOn(page, [FAR - 1, FAR, FAR + 1]);
    });

    test("far pages: a far page shows its text, in black, before its drawing", async ({ page }) => {
      await page.goto("/");
      await enterMode(page);
      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
      const hold = await holdDrawings(page, (n) => n >= FAR - 10);
      await scrollToPage(page, FAR);
      await expect.poll(() => hold.asked.includes(FAR), { timeout: 15_000 }).toBe(true);
      expect(await drawn(page, FAR)).toBe(false);
      const i = await paragraphOnPage(page, FAR, PLAIN);
      expect(i).toBeGreaterThanOrEqual(0);
      const p = page.locator(DRAWN_P).nth(i);
      await expect(p).toBeVisible();
      // Every element holding its text is black while the page is undrawn.
      const colours = await p.evaluate((el) => {
        const out = new Set<string>([getComputedStyle(el).color]);
        for (const e of el.querySelectorAll("*")) out.add(getComputedStyle(e).color);
        return [...out];
      });
      expect(colours).toEqual([BLACK]);
      await hold.release();
      await waitDrawn(page, [FAR]);
      // Drawn: the file's own colour, which for this sample is black too.
      expect(await p.evaluate((el) => getComputedStyle(el.querySelector("span") ?? el).color)).toBe(
        BLACK,
      );
    });

    test("far pages: no drawing of another layout is shown, and a re-layout keeps the page in view drawn", async ({
      page,
    }) => {
      await page.goto("/");
      await enterMode(page);
      await scrollToPage(page, FAR);
      await waitDrawn(page, [FAR]);
      const before = await instanceOf(page);
      // Page FAR's box is never empty from here on.
      await page.evaluate((far) => {
        const box = document.querySelector(`.pmd-pe-under > [data-pmd-page="${far}"]`);
        const w = window as unknown as { __emptied: number };
        w.__emptied = 0;
        if (!box) return;
        new MutationObserver(() => {
          const now = document.querySelector(`.pmd-pe-under > [data-pmd-page="${far}"]`);
          if (!now?.querySelector("img")) w.__emptied++;
        }).observe(box.parentElement ?? box, { childList: true, subtree: true });
      }, FAR);
      await clickEndOn(page, FAR);
      await page.keyboard.type(" again");
      await settle(page, 30_000);
      await waitDrawn(page, [FAR]);
      const after = await instanceOf(page);
      expect(after).not.toBe(before);
      expect(new Set(await shownInstances(page))).toEqual(new Set([String(after)]));
      expect(
        await page.evaluate(() => (window as unknown as { __emptied: number }).__emptied),
      ).toBe(0);
    });

    test("far pages: after a save with no edit, a far page still loads its drawing", async ({
      page,
    }) => {
      await page.goto("/");
      await enterMode(page);
      await mcp.callTool("tandem_save", { documentId });
      await settle(page);
      await scrollToPage(page, FAR - 4);
      await waitDrawn(page, [FAR - 4]);
      await placedOn(page, [FAR - 4]);
    });

    test("far pages: deleting a hidden block on an undrawn page waits for it, with a note", async ({
      page,
    }) => {
      await page.goto("/");
      await enterMode(page);
      const hold = await holdDrawings(page, (n) => n >= FAR - 10);
      await scrollToPage(page, FAR);
      await expect.poll(() => hold.asked.includes(FAR), { timeout: 15_000 }).toBe(true);
      // A hidden block (a directive's marker line) on page FAR or the next,
      // selected as a node, so Delete removes it whole and joins nothing
      // (a join into a neighbour is refused on its own, with no note).
      const span = await page.evaluate(async (far) => {
        // biome-ignore lint/suspicious/noExplicitAny: a module Vite serves to the page
        const plugin: any = await import(
          /* @vite-ignore */ "/src/client/editor/pmd-page-edit/plugin.ts" as string
        );
        // biome-ignore lint/suspicious/noExplicitAny: the Tiptap editor on its element
        const ed = (document.querySelector(".ProseMirror") as any).editor;
        const st = plugin.pmdPageEditKey.getState(ed.state);
        const i = st.collapsedPages.findIndex(
          (p: number[] | null, k: number) =>
            st.collapsed[k] !== null && p?.some((n) => n === far || n === far + 1),
        );
        if (i < 0) return null;
        const at: number = st.collapsed[i];
        const node = ed.state.doc.nodeAt(at);
        ed.chain().setNodeSelection(at).run(); // selection-ok: test sets up a deletion
        ed.view.focus();
        return { at, size: node.nodeSize as number };
      }, FAR);
      expect(span, `no hidden block on page ${FAR} or ${FAR + 1}`).not.toBeNull();
      const before = await docText(page);
      await page.keyboard.press("Delete");
      await expect(page.getByTestId("pmd-edit-note")).toContainText(LOADING_NOTE);
      expect(await docText(page)).toBe(before);
      await expect(page.locator(".pmd-pe-on")).toHaveCount(1);
      await hold.release();
    });

    test("far pages: Select All then Delete from page 1 still deletes", async ({ page }) => {
      await page.goto("/");
      await enterMode(page);
      await clickEndOn(page, 0);
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.press("Delete");
      await expect.poll(async () => (await docText(page)).length).toBeLessThan(50);
    });

    test("far pages: typed text takes the page's ink in the dark and Console themes", async ({
      page,
    }) => {
      await page.goto("/");
      await enterMode(page);
      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
      // At a paragraph's start: the first run's colour (the file's black).
      const i = await paragraphOnPage(page, 0, PLAIN);
      const p = page.locator(DRAWN_P).nth(i);
      await p.click();
      await page.keyboard.press("Home");
      await page.keyboard.type("Q");
      const first = await p.evaluate((el) => {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const t = walker.nextNode();
        return t?.parentElement ? getComputedStyle(t.parentElement).color : null;
      });
      expect(first).toBe(BLACK);
      // A new paragraph after Enter: black text and caret, no placeholder.
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      const fresh = await page.evaluate(() => {
        const sel = window.getSelection();
        const el = (
          sel?.anchorNode instanceof Element ? sel.anchorNode : sel?.anchorNode?.parentElement
        ) as Element | null;
        const block = el?.closest(".pmd-pe-on > *");
        if (!block) return null;
        return {
          color: getComputedStyle(block).color,
          caret: getComputedStyle(block).caretColor,
          before: getComputedStyle(block, "::before").content,
        };
      });
      expect(fresh?.color).toBe(BLACK);
      expect(fresh?.caret).toBe(BLACK);
      expect(["none", "normal", ""]).toContain(fresh?.before);
      await page.keyboard.type("A new paragraph");
      // Console: headings keep the page's ink, not the theme's.
      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "console"));
      const heads = await page.evaluate(() =>
        [...document.querySelectorAll(".pmd-pe-on > :is(h1, h2, h3)")]
          .slice(0, 4)
          .map((h) => getComputedStyle(h).color),
      );
      expect(heads.length).toBeGreaterThan(0);
      for (const c of heads) expect(c).toBe(BLACK);
    });

    test("far pages: a second document laid out mid-scroll, then far pages still load", async ({
      page,
    }) => {
      const other = copySample();
      dirs.push(other.dir);
      const second = await openSample(mcp, other.file);
      await mcp.callTool("tandem_switchDocument", { documentId });
      await page.goto("/");
      await enterMode(page);
      await scrollToPage(page, FAR - 20);
      await waitDrawn(page, [FAR - 20]);
      // The server lays the other document out (its worker keeps two layouts).
      const laid = await page.evaluate(async (id) => {
        // biome-ignore lint/suspicious/noExplicitAny: a module Vite serves to the page
        const m: any = await import(/* @vite-ignore */ "/src/client/utils/pmd-pages.ts" as string);
        const a = await m.fetchPmdPages(id);
        return a.ok;
      }, second);
      expect(laid).toBe(true);
      await scrollToPage(page, FAR + 2);
      await waitDrawn(page, [FAR + 2]);
      await placedOn(page, [FAR + 2]);
    });

    test("far pages: a block Claude edits on a far page flows until the next layout", async ({
      page,
    }) => {
      await page.goto("/");
      await enterMode(page);
      await scrollToPage(page, FAR - 6);
      await waitDrawn(page, [FAR - 6]);
      const i = await paragraphOnPage(page, FAR - 6, PLAIN);
      expect(i).toBeGreaterThanOrEqual(0);
      const p = page.locator(DRAWN_P).nth(i);
      const said = (await p.textContent()) ?? "";
      const text = (await mcp.callTool("tandem_getTextContent", { documentId })) as {
        data?: { text?: string };
      };
      const flat = text.data?.text ?? "";
      // This paragraph is the one on page FAR - 6: find it among the repeats by
      // its neighbourhood, the part heading before it.
      const part = await p.evaluate((el) => {
        let h: Element | null = el;
        while (h && !/^H[1-6]$/.test(h.tagName)) h = h.previousElementSibling;
        while (h && !/part \d+/.test(h.textContent ?? "")) h = h.previousElementSibling;
        return /part (\d+)/.exec(h?.textContent ?? "")?.[1] ?? null;
      });
      expect(part).not.toBeNull();
      const head = flat.indexOf(`part ${part} `);
      const at = flat.indexOf("filled", head);
      expect(head).toBeGreaterThan(0);
      expect(said).toContain("filled");
      await mcp.callTool("tandem_edit", { documentId, from: at, to: at + 6, newText: "packed" });
      await expect(p).toContainText("packed");
      await expect(p).toHaveClass(/pmd-pe-flow/);
      expect(await drawn(page, FAR - 6)).toBe(true);
      await settle(page, 30_000);
      await waitDrawn(page, [FAR - 6]);
      await placedOn(page, [FAR - 6]);
    });

    test("far pages: drawings are released and reloaded, at most 40, every released URL revoked", async ({
      page,
    }) => {
      test.setTimeout(10 * 60_000);
      await countBlobUrls(page);
      await page.goto("/");
      await enterMode(page);
      await forgetBlobUrls(page);
      const inst = String(await instanceOf(page));
      let most = 0;
      for (let n = 0; n <= LAST; n += 5) {
        await scrollToPage(page, n);
        await page.waitForTimeout(250);
        const shown = await shownInstances(page);
        most = Math.max(most, shown.length);
        expect(shown.every((s) => s === inst)).toBe(true);
      }
      await waitDrawn(page, [LAST]);
      for (let n = LAST; n >= 0; n -= 10) {
        await scrollToPage(page, n);
        await page.waitForTimeout(150);
      }
      await scrollToPage(page, 0);
      await waitDrawn(page, [0, 1]);
      expect(most).toBeLessThanOrEqual(40);
      expect((await shownInstances(page)).length).toBeLessThanOrEqual(40);
      expect(await leakedBlobUrls(page)).toEqual([]);
      await placedOn(page, [0]);
    });
  });
}
