/**
 * Bring a `.pmd`'s live layout onto its editable pages (plan step 4 §1):
 * fetch the live layout for the editor's state, its rebuilt faces and its
 * runs, and dispatch them to the page-editing plugin, only when every
 * condition for applying runs holds. Any other answer leaves the plugin
 * cleared, so the pages show as pictures and the text stays editable in the
 * Text view.
 *
 * The window's engine must be one the server offers (the pages reply's
 * `editOnPages`, rule 7): the client holds no build-time switch of its own
 * for this, so the test-only harness lights it from the server alone.
 */
import type { Editor } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import * as Y from "yjs";
import { Y_MAP_DOCUMENT_META, Y_MAP_EXTERNAL_CONFLICT } from "../../../shared/constants.js";
import type { PmdPagesEngine } from "../../../shared/pmd/edit-on-pages.js";
import {
  familyFor,
  heldFaceSet,
  holdsFaceSet,
  syncPmdFaces,
  windowEngine,
} from "../../utils/pmd-faces.js";
import { blockMap, fetchPmdPages, type PmdPages } from "../../utils/pmd-pages.js";
import { loadRuns, type RunsReply } from "../../utils/pmd-runs.js";
import { type AppliedLayout, collapsesAt, modelsFor, pairedModels } from "./layout-decorations.js";
import { leafAt, leafLayoutKeys, tooDeep } from "./leaves.js";
import {
  blockPages,
  joinWindows,
  PageImages,
  type PageTrouble,
  type PageWindow,
  pageWindow,
} from "./page-images.js";
import { type PageEditApply, type PageEditMeta, pmdPageEditKey, viewWindow } from "./plugin.js";
import { makeUnderlay, releaseUnderlay, strippedLists, type Underlay } from "./underlay.js";

/**
 * The most pages editing on the page is offered for: what the end-to-end
 * check proves (layout and per-keystroke cost on every engine, plan 4.4 §1).
 * The plan's floor: at 150 pages the live layout took 0.95 s on the build
 * machine (0.45 s of it the save's merge), at 75 pages 0.5 s.
 */
export const MAX_EDIT_PAGES = 75;
/** How long a dispatch waits for pages that came into view while it loaded. */
const LATE_PAGES_MS = 1000;
/**
 * How long a dispatch waits for its first window: past the page retries
 * (`RETRY_MS`, 10.5 s in all), so a busy server is waited out, and never
 * forever, so a request that never answers cannot hold the mode's layouts.
 */
const FIRST_WINDOW_MS = 15_000;
/** How often that wait checks the mode is still on. */
const ALIVE_CHECK_MS = 250;

export type ApplyResult =
  | { kind: "applied"; pages: PmdPages; runs: RunsReply }
  /** An input method was composing at the end: nothing applied, ask again later (plan §9). */
  | { kind: "busy" }
  /** The caret is in a block this layout would collapse (typed into a list): the Text view, at `pos`. */
  | { kind: "collapsed"; pos: number }
  | {
      kind: "refused";
      reason:
        | "not-offered"
        | "no-hits"
        | "not-live"
        | "conflict"
        | "behind"
        | "no-pages"
        | "faces"
        /** The server or this window turned the document's fonts down (not TrueType, too big). */
        | "faces-refused"
        | "runs"
        | "underlay"
        | "pages-busy"
        | "not-exact"
        | "too-long"
        | "too-many-words"
        /** Lists or quotes nested past the depth cap (plan L2b, Round 4): final. */
        | "too-deep"
        | "stale";
    };

/** The paired block's line-height, as a share of its font size (`blockCss`). */
const STRUT_LINE_HEIGHT = 0.5;

/**
 * The px a strut of `size` needs between the line before and its baseline at
 * the paired line-height: above its baseline, and below the line before's
 * (taken as the same face), each half the face's extent less the leading.
 */
export function strutReach(size: number, ascent: number, descent: number): number {
  const half = (STRUT_LINE_HEIGHT * size) / 2;
  return Math.max(0, (ascent - descent) / 2 + half) + Math.max(0, (descent - ascent) / 2 + half);
}

let metrics: CanvasRenderingContext2D | null | undefined;
const reachMemo = new Map<string, number>();
const SENTINEL_FONT = "1px serif";

/** Whether `font`'s face has loaded; false where the check can't say (it throws on a string it can't parse). */
function faceLoaded(font: string): boolean {
  try {
    return typeof document.fonts?.check !== "function" || document.fonts.check(font);
  } catch {
    return false;
  }
}

/**
 * A block's own strut reach, read from its computed face; a common face's
 * (ascent 0.93, descent 0.24 of the size) where no metrics are read, never
 * the whole size, which refuses tight leading (PR 3006 review 4). Kept only
 * when read from the face itself, once it has loaded: a reading of a fallback
 * face is not kept for the session.
 */
function ownStrutReach(editor: Editor, pos: number): number {
  const el = editor.view.nodeDOM(pos);
  if (!(el instanceof HTMLElement)) return Number.NaN;
  const cs = getComputedStyle(el);
  const size = Number.parseFloat(cs.fontSize);
  if (!(size > 0)) return Number.NaN;
  const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  const known = reachMemo.get(font);
  if (known !== undefined) return known;
  if (metrics === undefined) metrics = document.createElement("canvas").getContext("2d");
  const common = strutReach(size, 0.93 * size, 0.24 * size);
  if (!metrics) return common;
  // A font string the canvas can't parse is ignored, leaving the last one set:
  // a sentinel first shows it (PR 3006 review 5), and nothing is kept then.
  metrics.font = SENTINEL_FONT;
  metrics.font = font;
  if (metrics.font === SENTINEL_FONT) return common;
  const m = metrics.measureText("x");
  if (!(m.fontBoundingBoxAscent > 0 && Number.isFinite(m.fontBoundingBoxDescent))) return common;
  const reach = strutReach(size, m.fontBoundingBoxAscent, m.fontBoundingBoxDescent);
  if (!faceLoaded(font)) return reach;
  if (reachMemo.size > 64) reachMemo.clear();
  reachMemo.set(font, reach);
  return reach;
}

/** Whether the server offers editing on pages to `engine`. */
export function offeredTo(pages: PmdPages, engine: PmdPagesEngine | null): boolean {
  return engine !== null && pages.editOnPages.includes(engine);
}

const BEHIND_TRIES = 40;
const BEHIND_WAIT_MS = 250;

type Reason = Extract<ApplyResult, { kind: "refused" }>["reason"];

/** The external-conflict flag on the client's copy of the document's meta. */
function conflicted(ydoc: Y.Doc): boolean {
  return !!ydoc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_EXTERNAL_CONFLICT);
}

/** The live pages for the editor's state, waiting out `behind`; a reason on any refusal. */
async function livePages(
  documentId: string,
  ydoc: Y.Doc,
  alive: () => boolean,
  engine: PmdPagesEngine | null,
): Promise<PmdPages | Reason> {
  let answer = await fetchPmdPages(documentId, Y.encodeStateVector(ydoc));
  for (let i = 0; i < BEHIND_TRIES && answer.ok && "behind" in answer && alive(); i++) {
    await new Promise((r) => setTimeout(r, BEHIND_WAIT_MS));
    answer = await fetchPmdPages(documentId, Y.encodeStateVector(ydoc));
  }
  if (!alive()) return "stale";
  if (!answer.ok) return "no-pages";
  if ("behind" in answer) return "behind";
  const pages = answer.pages;
  if (!offeredTo(pages, engine)) return "not-offered";
  // Rule 1: only a layout of the editor's own text, merged and with no conflict.
  // Unmerged is the saved file's layout (a conflict, or a vector too long to
  // merge): never waited out, so it ends the mode at once (PR 3005 review 5).
  if (pages.unmerged) return "conflict";
  if (!pages.live) return "not-live";
  // No hit data: nothing to pair words against, for this layout.
  // Under an external conflict the server answers live with no hits
  // (mergeLive). The flag names it only then: the server's hits outrank a
  // flag whose removal hasn't synced yet (PR 3005 reviews 6 and 7).
  if (!pages.hits) return conflicted(ydoc) ? "conflict" : "no-hits";
  return pages;
}

/** Each answer block's run families, by ordinal; a block with a face not loaded is left out (it flows). */
function familiesOf(documentId: string, runs: RunsReply): Map<number, string[]> {
  const families = new Map<number, string[]>();
  for (const b of runs.blocks) {
    const list = b.runs.map((r) => familyFor(documentId, runs.faces[r.face] ?? ""));
    if (list.some((f) => f === null)) continue;
    families.set(b.ordinal, list as string[]);
  }
  return families;
}

/** What stops a layout before anything is fetched, or null. */
function beforeFetch(editor: Editor): ApplyResult | null {
  // Nothing fetched or decoded while an input method composes: asked again later.
  if (editor.view.composing) return { kind: "busy" };
  // Past the depth cap a container would stand as one leaf, which a remote
  // edit inside it could unmark over its drawing: the mode refuses the file.
  if (tooDeep(editor.state.doc)) return { kind: "refused", reason: "too-deep" };
  return null;
}

export async function applyPageLayout(
  editor: Editor,
  documentId: string,
  ydoc: Y.Doc,
  alive: () => boolean = () => true,
  engine: PmdPagesEngine | null = windowEngine(),
): Promise<ApplyResult> {
  // A refusal changes nothing on screen: a layout already applied stays
  // (still exact for every block it pairs), and the caller decides whether to
  // ask again or end the mode, which takes the plugin down with everything.
  const refuse = (reason: Reason): ApplyResult => ({ kind: "refused", reason });
  const stop = beforeFetch(editor);
  if (stop) return stop;
  // The layout is of the text as it is now: a block edited before dispatch
  // would be unpaired and collapsed, hiding what was just typed.
  const fetchedDoc = editor.state.doc;
  const pages = await livePages(documentId, ydoc, alive, engine);
  if (typeof pages === "string") return refuse(pages);
  const flagged = conflicted(ydoc);
  const sized = pageCountReason(pages);
  if (sized) return refuse(sized);
  const faceSet = await loadFaces(documentId, pages.key, alive);
  if (faceSet.kind !== "loaded") return faceSet;
  const runs = await loadAllRuns(documentId, pages.key, pages.pages);
  if (!runsFor(runs, pages.key)) return refuse(runs === "too-many-words" ? runs : "runs");
  if (!alive() || editor.isDestroyed) return refuse("stale");
  const families = familiesOf(documentId, runs);
  const blocks = runs.blocks.filter((b) => families.has(b.ordinal));
  const applied = {
    key: pages.key,
    blocks,
    models: modelsFor(editor.state.doc, blocks, (pos) => ownStrutReach(editor, pos)),
  };
  // Each page without exactly the blocks paired on it now (plan §1).
  // By ordinal only: prefixes are given to the state's own copy of the
  // layout (`withIds`), and working them out here would be thrown away.
  const before = pairedModels(editor.state.doc, applied);
  // Nothing to place (runs withheld past the word cap, or no face loaded):
  // applied, it would hide every block and leave nothing editable.
  if (before.length === 0) return refuse("runs");
  const images = new PageImages(documentId, pages.key, strippedLists(before, pages.pages));
  const located = blockPages(fetchedDoc, pages);
  const loaded = await watchedWindow(editor, images, located, alive);
  if (loaded) {
    images.destroy();
    return refuse(loaded);
  }
  // Nothing awaited from here to the dispatch: a block typed during the
  // wait has refused the layout as stale.
  const reason = stillGood(
    editor,
    documentId,
    ydoc,
    fetchedDoc,
    applied,
    before,
    faceSet.set,
    alive,
    flagged,
  );
  if (reason) {
    images.destroy();
    return refuse(reason);
  }
  const underlay = makeUnderlay(pages, images);
  return (
    dispatchLayout(editor, {
      applied,
      families,
      underlay,
      blockPages: located,
      leafPaths: leafPathsOf(fetchedDoc, pages),
    }) ?? {
      kind: "applied",
      pages,
      runs,
    }
  );
}

/** Each leaf's laid-out path key, where the layout has a click map. */
function leafPathsOf(doc: PmNode, pages: PmdPages): readonly (string | null)[] | null {
  if (!pages.hits) return null;
  return leafLayoutKeys(doc, blockMap(doc, pages.kinds), pages.inner ?? new Map());
}

/**
 * The drawings of the load window, decoded before dispatch: the caret's
 * page and those around it, joined with the pages in view once a layout is
 * on screen (so the page being read keeps its drawing). Pages that came into
 * view meanwhile are waited for, at most `LATE_PAGES_MS`; one still loading
 * then shows undrawn (rule 4) and loads after.
 */
/** `loadWindow`, stopped as soon as the mode ends: its fetches end then, not at the wait's end. */
async function watchedWindow(
  editor: Editor,
  images: PageImages,
  located: ReadonlyMap<number, readonly number[]> | null,
  alive: () => boolean,
): Promise<Reason | null> {
  const watch = setInterval(() => {
    if (!alive()) images.destroy();
  }, ALIVE_CHECK_MS);
  const loaded = await loadWindow(editor, images, located).finally(() => clearInterval(watch));
  return alive() ? loaded : "stale";
}

async function loadWindow(
  editor: Editor,
  images: PageImages,
  located: ReadonlyMap<number, readonly number[]> | null,
): Promise<Reason | null> {
  const count = images.count;
  // The top-level block the caret is in, by its index: `blockPages` keys by
  // the top-level index, as `state.ts` reads it with `leaves[i].top`
  // (PR 3027 review 1, finding 1).
  const top = editor.state.selection.$head.index(0);
  const caretPage = located?.get(top)?.[0] ?? 0;
  const caret = pageWindow(caretPage, caretPage, count, 0);
  const inView = (): PageWindow | null => {
    const w = viewWindow(editor.view);
    // Clamped to the new layout: a re-layout with fewer pages still
    // preloads the pages in view that it keeps.
    if (!w) return null;
    const want = w.want.filter((n) => n < count);
    return want.length
      ? { want, keepFrom: Math.min(w.keepFrom, count - 1), keepTo: Math.min(w.keepTo, count - 1) }
      : null;
  };
  const first = inView();
  const w = first ? joinWindows(caret, first) : caret;
  images.setWindow(w);
  const trouble = troubleReason(await images.settled(w.want, FIRST_WINDOW_MS, true));
  if (trouble) return trouble;
  const later = inView();
  if (!later) return null;
  const seen = new Set(w.want);
  images.setWindow(joinWindows(w, later));
  const late = await images.settled(
    later.want.filter((n) => !seen.has(n)),
    LATE_PAGES_MS,
  );
  // A late page still loading shows undrawn; one that failed refuses the
  // layout like the first window's, rather than ending the mode after dispatch.
  return late === "timeout" || late === "transient" ? null : troubleReason(late);
}

/** The refusal for a window's trouble, or null for none. */
function troubleReason(trouble: PageTrouble | "timeout" | null): Reason | null {
  // Its own reason, never asked again: rule 1 holds no layout under a conflict.
  if (trouble === "conflict") return "conflict";
  if (trouble === "stale") return "stale";
  // A busy server (a 503, a dropped request) is asked again by the mode,
  // and ends it as "pages aren't available" rather than "couldn't be drawn".
  if (trouble === "transient" || trouble === "timeout") return "pages-busy";
  // Not exact (rule 4's picture case): laying the same text out again gives
  // the same page, so the mode does not ask again.
  return trouble === "refused" ? "not-exact" : null;
}

/** Dispatches the layout to the plugin; any answer but null means it was not taken (its images released). */
function dispatchLayout(
  editor: Editor,
  apply: PageEditApply & { underlay: Underlay },
): ApplyResult | null {
  const { underlay } = apply;
  const meta: PageEditMeta = { apply };
  // Never rebuilt mid-composition: decorations rebuilt from offsets read
  // before the composed text would land in the wrong places.
  if (editor.view.composing) {
    releaseUnderlay(underlay);
    return { kind: "busy" };
  }
  const caret = caretCollapsing(editor, apply.applied);
  if (caret !== null) {
    releaseUnderlay(underlay);
    return { kind: "collapsed", pos: caret };
  }
  editor.view.dispatch(editor.state.tr.setMeta(pmdPageEditKey, meta));
  // A plugin's filterTransaction can drop the meta: its page images are then
  // nobody's, and are released here.
  if (pmdPageEditKey.getState(editor.state)?.layout?.underlay === underlay) return null;
  releaseUnderlay(underlay);
  return { kind: "refused", reason: "stale" };
}

/**
 * The caret, when a re-layout would collapse the block it is in and that
 * block was not collapsed before: paired, flowing or new (a paragraph turned
 * into a list, or a new paragraph the layout can't place). The mode then
 * opens the Text view there rather than hide what the person is typing in.
 * Only a text caret's head, only with focus, never on the first layout.
 */
function caretCollapsing(editor: Editor, applied: AppliedLayout): number | null {
  const st = pmdPageEditKey.getState(editor.state);
  const { selection, doc } = editor.state;
  if (!st?.layout || !editor.view.hasFocus() || !(selection instanceof TextSelection)) return null;
  const start = leafAt(selection.$head)?.pos;
  if (start === undefined) return null;
  if (st.collapsed.includes(start)) return null;
  return collapsesAt(doc, applied, start) ? selection.head : null;
}

type RunsAnswer = Awaited<ReturnType<typeof loadAllRuns>>;

/** Whether the runs answer is the runs of layout `key`. */
function runsFor(
  runs: RunsAnswer,
  key: string,
): runs is Exclude<RunsAnswer, "too-many-words" | null> {
  return runs !== null && runs !== "too-many-words" && runs.key === key;
}

/** Before anything is sized by the page count, which the reply carries. */
function pageCountReason(pages: PmdPages): Reason | null {
  if (pages.pages < 1) return "no-pages";
  return pages.pages > MAX_EDIT_PAGES ? "too-long" : null;
}

/** Most pages one runs request may cover (the route's `MAX_RUN_PAGES`; a test pins the two). */
export const RUN_PAGES_PER_ASK = 16;
/** Runs requests in flight at once. */
const RUN_ASKS_AT_ONCE = 4;

/**
 * Every page's runs, asked in spans the route accepts, at most four at once.
 * Each block comes whole in every span it has a run on, so blocks are kept
 * once by ordinal. Null if any span fails or names another key;
 * "too-many-words" when the server withheld runs past its word cap.
 */
async function loadAllRuns(
  documentId: string,
  key: string,
  pageCount: number,
): Promise<RunsReply | "too-many-words" | null> {
  if (pageCount < 1) return null;
  const froms: number[] = [];
  for (let from = 0; from < pageCount; from += RUN_PAGES_PER_ASK) froms.push(from);
  const answers: (RunsReply | null)[] = new Array(froms.length).fill(null);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < froms.length) {
      const i = next++;
      const from = froms[i];
      const count = Math.min(RUN_PAGES_PER_ASK, pageCount - from);
      const r = await loadRuns(documentId, key, from, count, fetch, true);
      if (!r || r.key !== key) failed = true;
      else answers[i] = r;
    }
  };
  await Promise.all(Array.from({ length: RUN_ASKS_AT_ONCE }, worker));
  if (failed) return null;
  if (answers.some((r) => r?.cause === "words")) return "too-many-words";
  const first = answers[0];
  if (!first) return null;
  const blocks = new Map<number, RunsReply["blocks"][number]>();
  for (const r of answers) {
    // Every span answers from one record: different (or emptied) faces mean
    // the record changed between them (a conflict now, the word cap).
    if (!r || JSON.stringify(r.faces) !== JSON.stringify(first.faces)) return null;
    for (const b of r.blocks) if (!blocks.has(b.ordinal)) blocks.set(b.ordinal, b);
  }
  return {
    ...first,
    blocks: [...blocks.values()].sort((a, b) => a.ordinal - b.ordinal),
    // Each span's boxes are its own pages'.
    drawn: answers.flatMap((r) => r?.drawn ?? []),
  };
}

/** The document's faces loaded for `key`, and the set the families are read from. */
async function loadFaces(
  documentId: string,
  key: string,
  alive: () => boolean,
): Promise<
  { kind: "loaded"; set: string } | { kind: "refused"; reason: Reason } | { kind: "busy" }
> {
  const faces = await syncPmdFaces(documentId, key, alive);
  // Overtaken by another sync of the same document's faces (the pages
  // session's, on its own new layout): asked again, not counted as a refusal.
  if (faces === "stale") return alive() ? { kind: "busy" } : { kind: "refused", reason: "stale" };
  if (faces === "refused") return { kind: "refused", reason: "faces-refused" };
  if (faces !== "loaded") return { kind: "refused", reason: "faces" };
  // A swap before dispatch is caught against this.
  const set = heldFaceSet(documentId);
  return set === null ? { kind: "refused", reason: "faces" } : { kind: "loaded", set };
}

/** After the drawings loaded: null when the layout may still be applied, else why not. */
function stillGood(
  editor: Editor,
  documentId: string,
  ydoc: Y.Doc,
  fetchedDoc: PmNode,
  applied: AppliedLayout,
  before: readonly { ordinal: number }[],
  faceSet: string,
  alive: () => boolean,
  /** The flag as it stood when the server's answer was taken. */
  flagged: boolean,
): Reason | null {
  if (!alive() || editor.isDestroyed || !editor.state.doc.eq(fetchedDoc)) return "stale";
  // A conflict flagged while the drawings loaded: no layout under it (rule 1).
  // Asked again, the server's answer then says no hits, and the mode ends.
  // A flag already set when the server answered with hits is its removal not
  // yet synced: the hits outrank it, as in `livePages` (PR 3005 review 8).
  if (conflicted(ydoc) && !flagged) return "stale";
  // The drawings were stripped of exactly the blocks paired before they
  // loaded. An edit meanwhile that pairs another (still drawn) or unpairs one
  // (drawn by neither layer, and collapsed at dispatch) makes them wrong.
  const asked = [...new Set(before.map((b) => b.ordinal))].sort((a, b) => a - b);
  const now = [...new Set(pairedModels(editor.state.doc, applied).map((b) => b.ordinal))].sort(
    (a, b) => a - b,
  );
  if (asked.length !== now.length || asked.some((o, i) => o !== now[i])) return "stale";
  // The same face set, still held: a swap meanwhile drops the families named.
  if (heldFaceSet(documentId) !== faceSet || !holdsFaceSet(documentId, faceSet)) return "faces";
  return null;
}
