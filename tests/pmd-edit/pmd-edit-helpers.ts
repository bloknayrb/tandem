/**
 * The page-editing suite's own helpers. It shares only `McpTestClient` with the
 * ordinary E2E suite, always built with this suite's URL; nothing here names
 * the ordinary harness's ports or app data (`tests/scripts/pmd-edit-6b-wiring.test.ts`).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { PMD_EDIT_MCP_PORT } from "../../scripts/test-ports";
import { McpTestClient } from "../e2e/helpers";

export const PMD_EDIT_MCP_URL = `http://127.0.0.1:${PMD_EDIT_MCP_PORT}/mcp`;

export const FIDELITY_SAMPLE = path.resolve(
  import.meta.dirname,
  "../fixtures/pmd-fidelity/fidelity.pmd",
);

/**
 * A paragraph the page draws: flowing, or paired (a paired block carries no
 * class of its own since PR 4.5: it is the block holding spacers).
 */
export const DRAWN_P =
  ".pmd-pe-on > p:is(.pmd-pe-flow, :has(.pmd-pe-brk)):not(.pmd-pe-free, .ProseMirror-widget)";

/** The leg this run is, from the config's `PMD_EDIT_LEG` (which throws when it is unset). */
export const LEG = process.env.PMD_EDIT_LEG as "chromium" | "msedge" | "webkit";

export function newMcp(): McpTestClient {
  return new McpTestClient(PMD_EDIT_MCP_URL);
}

/** A copy of the fidelity sample in a fresh directory. */
export function copySample(): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pmd-edit-"));
  const file = path.join(dir, "fidelity.pmd");
  fs.copyFileSync(FIDELITY_SAMPLE, file);
  return { dir, file };
}

export async function openSample(mcp: McpTestClient, file: string): Promise<string> {
  const res = (await mcp.callTool("tandem_open", { filePath: file })) as {
    data?: { documentId?: string };
  };
  const id = res.data?.documentId;
  if (!id) throw new Error(`tandem_open gave no documentId: ${JSON.stringify(res)}`);
  return id;
}

export async function closeAll(mcp: McpTestClient): Promise<void> {
  const status = (await mcp.callTool("tandem_status")) as {
    data?: { openDocuments?: { documentId: string }[] };
  };
  for (const d of status.data?.openDocuments ?? [])
    await mcp.callTool("tandem_close", { documentId: d.documentId });
}

/** The window's engine as the shipped client reads it (`windowEngine`). */
export async function engineOf(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    // biome-ignore lint/suspicious/noExplicitAny: a module Vite serves to the page
    const load = (u: string): Promise<any> => import(/* @vite-ignore */ u);
    return (await load("/src/client/utils/pmd-faces.ts")).windowEngine();
  });
}

/** The Text view loaded; then Pages, then "Edit on page", until the mode is on. */
export async function enterMode(page: Page): Promise<void> {
  const edit = page.getByTestId("pmd-view-switch-edit");
  const step = async (name: string, run: () => Promise<unknown>): Promise<void> => {
    try {
      await run();
    } catch (err) {
      const first = err instanceof Error ? err.message.split("\n")[0] : String(err);
      throw new Error(`${name}: ${first} | ${await whyNoMode(page)}`, { cause: err });
    }
  };
  await step("no editor text", () =>
    page.locator(".tiptap p").first().waitFor({ timeout: 20_000 }),
  );
  await step("no Pages switch", () =>
    page.getByTestId("pmd-view-switch-pages").click({ timeout: 30_000 }),
  );
  await step("no Edit button", () => edit.waitFor({ timeout: 30_000 }));
  await step("Edit button disabled", () => expect(edit).toBeEnabled({ timeout: 30_000 }));
  await step("Edit click", () => edit.click({ timeout: 30_000 }));
  await step("the mode did not come on", () =>
    page.locator(".pmd-pe-on").waitFor({ timeout: 30_000 }),
  );
  await settle(page);
}

/**
 * What the window shows when the mode does not come on: the tab, the view's
 * reason for offering no Edit button (`data-edit-why`), its note, and whether
 * pages are drawn. Each read is short and falls back to "?", so a stalled page
 * still gets a message.
 */
async function whyNoMode(page: Page): Promise<string> {
  const read = page
    .evaluate(() => {
      const sw = document.querySelector(".pmd-view-switch");
      const text = (s: string) => document.querySelector(s)?.textContent?.trim() ?? "-";
      return [
        `title ${JSON.stringify(document.title)}`,
        `text ${JSON.stringify(text(".tiptap").slice(0, 60))}`,
        sw ? `switch why ${JSON.stringify(sw.getAttribute("data-edit-why"))}` : "no switch",
        // The note whole: it names the refusal.
        `note ${JSON.stringify(text('[data-testid="pmd-edit-note"]'))}`,
        `edit button ${document.querySelector('[data-testid="pmd-view-switch-edit"]') ? "shown" : "absent"}`,
        `page images ${document.querySelectorAll('img[data-testid="pmd-page"]').length}`,
      ].join(", ");
    })
    .catch((e: unknown) => `? (${String(e).slice(0, 80)})`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string>((r) => {
    timer = setTimeout(() => r("? (page did not answer in 2 s)"), 2000);
  });
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}

/** Longer than the view's slow re-layout pause (2 s) plus a layout. */
const LATE_ANSWER_MS = 4000;

/**
 * Until no block flows the browser's way (every edit laid out again and
 * paired) and the paired blocks have not changed for a second. Throws when
 * that does not happen in time: an edit that never pairs again is a failure.
 */
export async function settle(page: Page, timeoutMs = 20_000): Promise<void> {
  // The view lays out again on its own (slowly while editing on the page,
  // pmd-pages-session's SLOW_DEBOUNCE_MS of 2 s): a late answer can still end
  // the mode, so nothing counts as settled until that has had time to land.
  await page.waitForTimeout(LATE_ANSWER_MS);
  const end = Date.now() + timeoutMs;
  let last = "";
  let same = 0;
  while (Date.now() < end) {
    const now = await page.evaluate(() => {
      const on = document.querySelector(".pmd-pe-on");
      if (!on) return "off";
      if (on.querySelector(".pmd-pe-flow")) return `flowing ${Date.now()}`;
      // Each paired block's first run class names its pairing: a re-layout changes them.
      return [...on.children].map((e) => e.querySelector(".pmd-pe-run")?.className ?? "").join("|");
    });
    if (now === "off") return;
    same = now === last ? same + 1 : 0;
    if (same >= 4) return;
    last = now;
    await page.waitForTimeout(250);
  }
  throw new Error(`the mode did not settle in ${timeoutMs} ms: ${last.slice(0, 200)}`);
}

/** What the placement check reads, in pt. */
export interface Placement {
  on: boolean;
  blocks: number;
  words: number;
  worstStart: number;
  /** Where the worst start is (block, line, word, its text), and how many words miss the bound. */
  worstStartAt: string;
  startMisses: number;
  /** The worst word's line, word by word: measured/record start (pt), and the
   *  gap character before it: its drawn width (pt) and its letter-spacing. */
  worstLine: string;
  worstBaseline: number;
  /** Every page box's size against the page's, and each page SVG's viewBox: the worst miss, CSS px. */
  worstBox: number;
  /** The pages whose drawing is shown. */
  drawn: number[];
  /** Lines judged on a page whose drawing is not shown. */
  undrawnLines: number;
  issues: string[];
}

/**
 * Every paired block's word starts and line baselines against the engine's
 * record (`GET /api/pmd/runs`, fetched by the window, which the route admits).
 * Record coordinates go to the screen through each page drawing's own box,
 * whose size is checked against the page's and whose SVG's viewBox against the
 * page's size, so the drawing maps 1:1 onto it. Word starts are read with a
 * Range on the text; baselines from each line's zero-size mark.
 */
export async function placement(
  page: Page,
  documentId: string,
  pages?: number[],
): Promise<Placement> {
  return page.evaluate(
    async ([docId, only]) => {
      const out = {
        on: !!document.querySelector(".pmd-pe-on"),
        blocks: 0,
        words: 0,
        worstStart: 0,
        worstStartAt: "",
        startMisses: 0,
        worstLine: "",
        worstBaseline: 0,
        worstBox: 0,
        drawn: [] as number[],
        undrawnLines: 0,
        issues: [] as string[],
      };
      if (!out.on) {
        const note = document.querySelector("[data-testid=pmd-edit-note]")?.textContent?.trim();
        out.issues.push(`the mode is off${note ? `: ${note}` : ""}`);
        return out;
      }
      // biome-ignore lint/suspicious/noExplicitAny: modules Vite serves to the page
      const load = (u: string): Promise<any> => import(/* @vite-ignore */ u);
      const plugin = await load("/src/client/editor/pmd-page-edit/plugin.ts");
      const decos = await load("/src/client/editor/pmd-page-edit/layout-decorations.ts");
      const runsMod = await load("/src/client/utils/pmd-runs.ts");
      const pagesMod = await load("/src/client/utils/pmd-pages.ts");
      const dom = document.querySelector(".ProseMirror") as unknown as {
        // biome-ignore lint/suspicious/noExplicitAny: the Tiptap editor on its own element
        editor?: any;
      } | null;
      const ed = dom?.editor;
      const st = ed && plugin.pmdPageEditKey.getState(ed.state);
      if (!st?.layout) {
        out.issues.push("no layout applied");
        return out;
      }
      const key: string = st.layout.applied.key;
      const saved = await pagesMod.fetchPmdPages(docId);
      if (!saved.ok || !("pages" in saved)) {
        out.issues.push("no pages answer");
        return out;
      }
      const pageW: number = saved.pages.width;
      const pageH: number = saved.pages.height;
      // One box per page (the layer's own page boxes, `data-pmd-page`); a page's
      // drawing, once loaded, fills its box exactly.
      const boxes = [...document.querySelectorAll<HTMLElement>(".pmd-pe-under > [data-pmd-page]")];
      // Each box: the page's size in pt at 96/72 px per pt, times the window's
      // CSS-px-to-rect scale (a 960 px box, as the plugin's own probe reads it).
      const probe = document.createElement("div");
      probe.style.cssText =
        "position:absolute;left:0;top:0;width:960px;height:1px;visibility:hidden";
      document.body.append(probe);
      const scale = probe.getBoundingClientRect().width / 960;
      probe.remove();
      for (const box of boxes) {
        const n = Number(box.dataset.pmdPage);
        const r = box.getBoundingClientRect();
        out.worstBox = Math.max(
          out.worstBox,
          Math.abs(r.width - pageW * (96 / 72) * scale),
          Math.abs(r.height - pageH * (96 / 72) * scale),
        );
        const img = box.querySelector("img");
        if (!img) continue;
        out.drawn.push(n);
        const ir = img.getBoundingClientRect();
        out.worstBox = Math.max(
          out.worstBox,
          Math.abs(ir.width - r.width),
          Math.abs(ir.height - r.height),
        );
        if (img.dataset.pmdInstance !== String(st.layout.underlay?.images.instance))
          out.issues.push(`page ${n}: drawing of instance ${img.dataset.pmdInstance}`);
        const svg = await (await fetch(img.src)).text();
        const vb = /viewBox="([^"]+)"/.exec(svg)?.[1]?.split(/[ ,]+/).map(Number);
        if (!vb || Math.abs(vb[2] - pageW) > 1e-3 || Math.abs(vb[3] - pageH) > 1e-3)
          out.issues.push(`page ${n}: viewBox ${vb?.join(" ")} is not ${pageW} ${pageH}`);
      }
      // The runs, in the route's spans.
      type Line = { page: number; baseline: number; words: number[][] };
      const blocks = new Map<number, { ordinal: number; runs: Line[] }>();
      // Sized from the pages answer, not the drawings shown.
      const pageCount: number = saved.pages.pages;
      if (boxes.length !== pageCount)
        out.issues.push(`${boxes.length} page boxes for ${pageCount} pages`);
      for (let from = 0; from < pageCount; from += 16) {
        const r = await runsMod.loadRuns(
          docId,
          key,
          from,
          Math.min(16, pageCount - from),
          fetch,
          true,
        );
        if (!r) {
          out.issues.push(`runs for pages ${from}+ refused`);
          return out;
        }
        // The route sends a block whole in every span it has a run on; checked
        // rather than assumed, as the plugin keeps the first copy.
        for (const b of r.blocks) {
          const had = blocks.get(b.ordinal);
          if (!had) blocks.set(b.ordinal, b);
          else if (JSON.stringify(had) !== JSON.stringify(b))
            out.issues.push(`block ${b.ordinal}: spans disagree on its runs`);
        }
      }
      const ptOf = (px: number, box: HTMLElement) =>
        (px * pageW) / box.getBoundingClientRect().width;
      for (const pb of decos.pairedBlocks(ed.state.doc, st.layout.applied)) {
        const rb = blocks.get(pb.ordinal);
        const el = ed.view.nodeDOM(pb.pos) as HTMLElement | null;
        if (!rb || !el) {
          out.issues.push(`block ${pb.ordinal}: no record or no element`);
          continue;
        }
        out.blocks++;
        // The block's text as the DOM holds it: widgets and ProseMirror's own
        // separator and trailing break left out, any other <br> or <img> (an
        // inline leaf) one character.
        const at: [Text, number][] = [];
        let len = 0;
        const walk = (node: Node) => {
          if (
            node instanceof HTMLElement &&
            (node.classList.contains("ProseMirror-widget") ||
              node.classList.contains("ProseMirror-separator") ||
              node.classList.contains("ProseMirror-trailingBreak"))
          )
            return;
          if (node.nodeType === Node.TEXT_NODE) {
            at.push([node as Text, len]);
            len += (node as Text).length;
          } else if (node.nodeName === "BR" || node.nodeName === "IMG") len += 1;
          for (const c of node.childNodes) walk(c);
        };
        walk(el);
        const want = runsMod.textOfNode(ed.state.doc.nodeAt(pb.pos))?.text.length;
        if (want !== len) {
          out.issues.push(`block ${pb.ordinal}: DOM text ${len} chars, model ${want}`);
          continue;
        }
        const pointAt = (offset: number, end: boolean): [Text, number] | null => {
          for (let i = at.length - 1; i >= 0; i--) {
            const [t, s] = at[i];
            if (end ? offset > s && offset <= s + t.length : offset >= s && offset < s + t.length)
              return [t, offset - s];
          }
          return null;
        };
        // The box of characters `from` to `to`. A word is measured whole, never
        // by its first character: WebKit snaps the rect of part of a text box
        // to whole pixels (up to 0.75 pt here), and in this DOM each word is a
        // text box of its own between gap spans.
        const rangeAt = (from: number, to = from + 1): DOMRect | null => {
          const a = pointAt(from, false);
          const b = pointAt(to, true);
          if (!a || !b) return null;
          const r = document.createRange();
          r.setStart(a[0], a[1]);
          r.setEnd(b[0], b[1]);
          return r.getClientRects()[0] ?? null;
        };
        const textAt = (offset: number): Element | null => {
          for (let i = at.length - 1; i >= 0; i--) {
            const [t, s] = at[i];
            if (offset >= s && offset < s + t.length) return t.parentElement;
          }
          return null;
        };
        // The record's runs as lines (by page and baseline, as the model groups
        // them), in the order of their first word: one mark each, in that order.
        const lines = new Map<string, { page: number; baseline: number; words: number[][] }>();
        for (const run of rb.runs) {
          const k = `${run.page}:${run.baseline}`;
          const l = lines.get(k) ?? { page: run.page, baseline: run.baseline, words: [] };
          l.words.push(...run.words);
          lines.set(k, l);
        }
        const ordered = [...lines.values()].sort(
          (a, b) => Math.min(...a.words.map((w) => w[0])) - Math.min(...b.words.map((w) => w[0])),
        );
        const marks = [...el.querySelectorAll<HTMLElement>(".pmd-pe-mark")];
        if (marks.length !== ordered.length)
          out.issues.push(`block ${pb.ordinal}: ${marks.length} marks, ${ordered.length} lines`);
        ordered.forEach((line, li) => {
          const img = boxes[line.page];
          if (!img || Number(img.dataset.pmdPage) !== line.page) {
            out.issues.push(`block ${pb.ordinal}: no box for page ${line.page}`);
            return;
          }
          if (only && !only.includes(line.page)) return;
          if (!img.querySelector("img")) out.undrawnLines++;
          const box = img.getBoundingClientRect();
          const mark = marks[li];
          if (mark) {
            const y = ptOf(mark.getBoundingClientRect().top - box.top, img);
            out.worstBaseline = Math.max(out.worstBaseline, Math.abs(y - line.baseline / 1000));
          }
          line.words.forEach((w, wi) => {
            const r = rangeAt(w[0], w[0] + Math.max(1, w[1]));
            if (!r) {
              out.issues.push(`block ${pb.ordinal}: word at ${w[0]} has no box`);
              return;
            }
            out.words++;
            const x = ptOf(r.left - box.left, img);
            const miss = Math.abs(x - w[2] / 1000);
            if (miss > 0.1) out.startMisses++;
            if (miss > out.worstStart) {
              out.worstStart = miss;
              const word = (el.textContent ?? "").slice(w[0], w[0] + w[1]);
              out.worstStartAt = `block ${pb.ordinal} (${el.tagName.toLowerCase()}) line ${li} word ${wi} ${JSON.stringify(word)}: at ${x.toFixed(3)} pt, record ${(w[2] / 1000).toFixed(3)} pt`;
              out.worstLine = line.words
                .map((v) => {
                  const vr = rangeAt(v[0], v[0] + Math.max(1, v[1]));
                  const vx = vr ? ptOf(vr.left - box.left, img).toFixed(2) : "?";
                  const gr = rangeAt(v[0] - 1);
                  const gw = gr ? ptOf(gr.width, img).toFixed(2) : "?";
                  const gn = textAt(v[0] - 1);
                  const ls = gn ? getComputedStyle(gn).letterSpacing : "?";
                  return `${vx}/${(v[2] / 1000).toFixed(2)} gap ${gw} ls ${ls}`;
                })
                .join(" | ");
            }
          });
        });
      }
      return out;
    },
    [documentId, pages ?? null] as const,
  );
}

/**
 * With real key presses on the first paired paragraph's first line: from just
 * before each gap's last character, ArrowRight lands the caret at the next
 * word's start; Home reaches the line's first word; ArrowDown leaves the line.
 * The caret is the browser's (the selection's own box), not ProseMirror's.
 */
export async function caretChecks(
  page: Page,
): Promise<{ gaps: number; worstGapPx: number; issues: string[] }> {
  const out = { gaps: 0, worstGapPx: 0, issues: [] as string[] };
  const line = await page.evaluate((drawn) => {
    const block = document.querySelector<HTMLElement>(drawn);
    if (!block) return null;
    const w = window as unknown as { __caretTexts: Text[] };
    w.__caretTexts = [];
    const walk = (n: Node) => {
      if (n instanceof HTMLElement && n.classList.contains("ProseMirror-widget")) return;
      if (n.nodeType === Node.TEXT_NODE) w.__caretTexts.push(n as Text);
      for (const c of n.childNodes) walk(c);
    };
    walk(block);
    const starts: { t: number; i: number; left: number; top: number }[] = [];
    let prevSpace = true;
    w.__caretTexts.forEach((t, ti) => {
      for (let i = 0; i < t.length; i++) {
        const sp = /\s/.test(t.data[i]);
        if (!sp && prevSpace) {
          const r = document.createRange();
          r.setStart(t, i);
          r.setEnd(t, i + 1);
          const box = r.getClientRects()[0];
          if (box) starts.push({ t: ti, i, left: box.left, top: box.top });
        }
        prevSpace = sp;
      }
    });
    return starts.filter((s) => Math.abs(s.top - starts[0].top) < 1);
  }, DRAWN_P);
  if (!line) return { ...out, issues: ["no paired paragraph"] };
  if (line.length < 4) return { ...out, issues: [`first line has ${line.length} words`] };
  const caret = () =>
    page.evaluate(() => {
      const sel = window.getSelection();
      if (!sel?.rangeCount) return null;
      const r = sel.getRangeAt(0);
      const box = r.getClientRects()[0] ?? r.getBoundingClientRect();
      return box.width === 0 && box.height === 0 && box.left === 0 ? null : box.left;
    });
  /** Puts the caret before the character `back` before the word at `t`, `i` (its gap). */
  const placeBefore = (t: number, i: number) =>
    page.evaluate(
      ([ti, at]) => {
        const texts = (window as unknown as { __caretTexts: Text[] }).__caretTexts;
        // The gap's last character: in this text node, or the end of the one before.
        let node = texts[ti];
        let off = at - 1;
        if (off < 0) {
          node = texts[ti - 1];
          off = node.length - 1;
        }
        const r = document.createRange();
        r.setStart(node, off);
        r.collapse(true);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(r);
      },
      [t, i] as const,
    );
  for (let w = 0; w + 1 < line.length; w++) {
    const next = line[w + 1];
    await placeBefore(next.t, next.i);
    await page.waitForTimeout(30);
    await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(30);
    const x = await caret();
    if (x === null) {
      out.issues.push(`no caret after gap ${w}`);
      continue;
    }
    out.gaps++;
    out.worstGapPx = Math.max(out.worstGapPx, Math.abs(x - next.left));
  }
  await page.keyboard.press("Home");
  await page.waitForTimeout(30);
  const home = await caret();
  if (home === null || Math.abs(home - line[0].left) > 1)
    out.issues.push(`Home at ${home}, line starts at ${line[0].left}`);
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(30);
  const down = await page.evaluate(() => {
    const sel = window.getSelection();
    return sel?.rangeCount ? (sel.getRangeAt(0).getClientRects()[0]?.top ?? null) : null;
  });
  if (down === null || down <= line[0].top) out.issues.push("ArrowDown stayed on the line");
  return out;
}
