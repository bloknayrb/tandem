/**
 * The "Edit on page" mode's controller (plan step 4 §7): registers the
 * page-editing plugin on the editor, applies the live layout, lays it out
 * again once edits pause, and takes it all down when the mode ends or any
 * step refuses. A refusal ends the mode: the window goes back to the Text
 * view with the reason, never to a page it cannot draw exactly.
 */
import type { Editor } from "@tiptap/core";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import type * as Y from "yjs";
import { Y_MAP_DOCUMENT_META, Y_MAP_EXTERNAL_CONFLICT } from "../../../shared/constants.js";
import type { PmdPagesEngine } from "../../../shared/pmd/edit-on-pages.js";
import { editScaleChecked } from "../../../shared/pmd/edit-scales.js";
import type { PmdPages } from "../../utils/pmd-pages.js";
import { type ApplyResult, applyPageLayout, MAX_EDIT_PAGES, offeredTo } from "./apply-layout.js";
import { DrawnCovers } from "./drawn-covers.js";
import { coverMovedMarkers } from "./moved-markers.js";
import type { PageTrouble } from "./page-images.js";
import { pmdPageEditKey, pmdPageEditPlugin } from "./plugin.js";
import { WholePixelAdvances } from "./probes.js";
import { isStructural } from "./structural.js";

/** Quiet time after an edit before the page is laid out again. */
export const RELAYOUT_AFTER_MS = 1500;

/** Refused runs in a row (each asked again) before the mode gives up. */
const MAX_STALE = 5;
/** Busy answers in a row (composition, overtaken face syncs) before giving up: about 30 s. */
const MAX_BUSY = 20;

/** The transient refusals waited out only while a layout of the run is on screen. */
const ONCE_SHOWN: ReadonlySet<Extract<ApplyResult, { kind: "refused" }>["reason"]> = new Set([
  "not-live",
  "no-hits",
]);

/**
 * Refusals that say nothing about whether the page can be drawn, asked again
 * up to `MAX_STALE` times. It holds the refusal of every reason `waitClears`
 * names (no-pages for "pages 0"), so the Pages view's kept answer and the mode
 * agree; the mode test pins it. Not-live and no-hits are waited out only once
 * a layout of the run is on screen (`ONCE_SHOWN`).
 */
const TRANSIENT: ReadonlySet<Extract<ApplyResult, { kind: "refused" }>["reason"]> = new Set([
  "stale",
  "not-live",
  "no-hits",
  "behind",
  "no-pages",
  "faces",
  "runs",
  "underlay",
  "pages-busy",
]);

/** Whether the mode may be offered for this answer's page count (`MAX_EDIT_PAGES`). */
export function pageCountOffered(pages: PmdPages): boolean {
  return pages.pages > 0 && pages.pages <= MAX_EDIT_PAGES;
}

/** ADR-063 rule 7: editing on the page is offered for a layout that took under 1 s. */
export const MAX_LAYOUT_MS = 1000;

/** Whether the last layout was fast enough to offer the mode (unknown is not). */
export function layoutTimeOffered(pages: PmdPages): boolean {
  return pages.layoutMs !== null && pages.layoutMs < MAX_LAYOUT_MS;
}

/** How long an end waits for an input method's composition to finish. */
const COMPOSITION_WAIT_MS = 2000;
/** After compositionend, longer than the plugin's own settle (40 ms), before an end. */
const COMPOSITION_FLUSH_MS = 60;

/** The root's CSS zoom, the scale the pass snaps lengths to (1/64 px of it). */
export function cssZoom(): number {
  const z = Number.parseFloat(getComputedStyle(document.documentElement).zoom || "1");
  return Number.isFinite(z) && z > 0 ? z : 1;
}

/**
 * Whether this browser reads `:has(…)`: the mode's base sheet finds a paired
 * block by the spacers it holds, and without the selector no block would be
 * drawn as paired (PR 4.5).
 */
function readsHas(): boolean {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function"
    ? CSS.supports("selector(:has(a))")
    : false;
}

/** Every reason `editWhyNot` gives; `editWhyNote` (why-note.ts) has a note for each. */
export type EditWhy =
  | "no-layout"
  | "no-engine"
  | "not-offered"
  | "not-live"
  | "unmerged"
  | "no-hits"
  | `pages ${number}`
  | `slow ${number | "unknown"} ms`
  | `scale ${number}`
  | "no :has"
  /** Live, no hits, under an external conflict: final, as the mode's own refusal is. */
  | "conflict"
  /** Lists or quotes nested past `MAX_LEAF_DEPTH`, which apply refuses (`tooDeep`). */
  | "too-deep";

/**
 * Why the mode may not be offered, or `null` when it may: the first condition
 * that fails, in the order below (`editOffered` is `editWhyNot(...) === null`).
 * In development builds (the E2E harness's) the Pages view puts it
 * on its switch (`data-edit-why`), so a test that finds no Edit button can say
 * which one held it back.
 */
export function editWhyNot(
  pages: PmdPages | null,
  engine: PmdPagesEngine | null,
  scale: number,
  /**
   * Whether the layout time counts: at entry only. Once the mode runs, a
   * slower re-layout does not end it (rule 7 judges the file, not one edit).
   */
  judgeTime = true,
  /** The document's external-conflict flag: no hits under it are the conflict's. */
  conflict = false,
  /**
   * Whether the editor's text nests past the depth cap (`tooDeep`): there is
   * then no button for a mode that ends at once (PR 3027 review 1, finding 7).
   */
  deep = false,
): EditWhy | null {
  if (!pages) return "no-layout";
  if (engine === null) return "no-engine";
  if (!offeredTo(pages, engine)) return "not-offered";
  const text = notTheText(pages, conflict);
  if (text) return text;
  if (deep) return "too-deep";
  if (!pageCountOffered(pages)) return `pages ${pages.pages}`;
  if (judgeTime && !layoutTimeOffered(pages)) return `slow ${pages.layoutMs ?? "unknown"} ms`;
  if (!editScaleChecked(engine, scale)) return `scale ${scale}`;
  if (!readsHas()) return "no :has";
  return null;
}

/**
 * Why the answer is not a layout of the editor's own text, if it isn't: what
 * applyPageLayout refuses first, in its order, so there is no button for a
 * layout the mode would end on at once. Before the page count and the time,
 * which describe the saved file, not the editor's text, while these hold.
 * Unmerged first: the server sends it with live false (PR 3005 review 6).
 */
function notTheText(pages: PmdPages, conflict: boolean): EditWhy | null {
  if (pages.unmerged) return "unmerged";
  if (!pages.live) return "not-live";
  if (!pages.hits) return conflict ? "conflict" : "no-hits";
  return null;
}

/**
 * Whether waiting can clear this reason: the running mode asks for its own
 * layout and retries these refusals itself (`TRANSIENT`, up to `MAX_STALE`
 * times, then it ends with the reason's note), so the Pages view keeps its
 * last good answer rather than end the mode on one.
 */
export function waitClears(why: EditWhy): boolean {
  return why === "not-live" || why === "no-hits" || why === "pages 0";
}

/**
 * Whether the Pages view takes a new answer while the mode runs, rather than
 * keep its last good one: not for a reason waiting clears. It takes no
 * conflict flag, so no hits under a conflict stay "no-hits" here and the mode
 * ends itself, waiting out a composition (PR 3027 review 7, finding 1).
 */
export function takesWhileEditing(
  pages: PmdPages,
  engine: PmdPagesEngine | null,
  scale: number,
): boolean {
  const why = editWhyNot(pages, engine, scale, false);
  return !(why && waitClears(why));
}

/** Whether the mode may be offered: the server offers this engine, at a checked scale. */
export function editOffered(
  pages: PmdPages | null,
  engine: PmdPagesEngine | null,
  scale: number,
  judgeTime = true,
): boolean {
  return editWhyNot(pages, engine, scale, judgeTime) === null;
}

export type EditEnd =
  | { kind: "refused"; reason: Extract<ApplyResult, { kind: "refused" }>["reason"] }
  | { kind: "failed" }
  /** Page drawings kept failing to load (the server was busy or unreachable). */
  | { kind: "pages-unavailable" }
  /** The window draws whole-pixel advances (ADR-063 rule 6), so no zoom would help. */
  | { kind: "display" }
  /** A block the mode leaves to the drawing was clicked, or the caret went into one: the Text view, at `pos`. */
  | { kind: "collapsed"; pos: number };

/** The caret at `pos`, in view, once the Text view is back (a collapsed block was clicked). */
function caretTo(editor: Editor, pos: number): void {
  const { state } = editor;
  const at = Math.max(0, Math.min(pos, state.doc.content.size));
  editor.view.dispatch(
    state.tr.setSelection(TextSelection.near(state.doc.resolve(at))).scrollIntoView(), // selection-ok: the Text view opened at the block the person clicked
  );
  editor.view.focus();
}

/**
 * `pos`, kept in step with every edit until it is read (and the watch ends):
 * a composition the end waits out moves the block the caret is bound for
 * (PR 3009 review).
 */
function trackPos(editor: Editor, pos: number): () => number {
  let at = pos;
  const onTr = ({ transaction }: { transaction: Transaction }) => {
    if (transaction.docChanged) at = transaction.mapping.map(at, 1);
  };
  editor.on("transaction", onTr);
  return () => {
    editor.off("transaction", onTr);
    return at;
  };
}

/**
 * Starts the mode on `editor`; `onEnd` is called once if it ends by itself.
 * It answers false when the caller no longer shows this mode (its view moved
 * on to another document meanwhile): then nothing more happens here, not even
 * a collapsed end's caret move. The returned function ends it (and does not
 * call `onEnd`).
 */
export function startPageEdit(
  editor: Editor,
  documentId: string,
  ydoc: Y.Doc,
  onEnd: (why: EditEnd) => boolean | void,
  onNote: (text: string) => void = () => {},
): () => void {
  let live = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The layout due after any structural edit, own or not, which typing does
   * not put off: moved markers stay covered, and a moved leaf keeps its old
   * place, only until then (PR 3027 review 10, finding 3; review 12,
   * findings 1 and 2).
   */
  let coverDue: ReturnType<typeof setTimeout> | null = null;
  /** Drawn-only blocks that moved text overlaps, papered over until the next layout. */
  const drawnCovers = new DrawnCovers(editor.view);
  let running: Promise<void> | null = null;
  let again = false;
  /** The layout asked for behind a running one is not to wait for the quiet time (a conflict flag, or a structural edit: plan L2b, item 8). */
  let urgent = false;
  let staleRuns = 0;
  /** A layout of this run is on screen: only then is a passing state waited out. */
  let onScreen = false;
  let busyRuns = 0;
  let lastStale = false;
  /** Per page, its drawing's failed loads in a row, across layouts. */
  const pageFails = new Map<number, number>();
  /** Stale drawings per page, across layouts: a page shown starts it again. */
  const pageStale = new Map<number, number>();
  /** The layout instance whose stale drawing already asked for a re-layout. */
  let relaidFor = 0;
  let waiting: (() => void) | null = null;
  /** A collapsed end's caret place, tracked from when the end was asked for. */
  let caretAt: (() => number) | null = null;
  // A conflict is written to the document's meta, not its text: no editor
  // update follows, so the mode asks for a layout itself, and the Pages view,
  // which keeps its last good answer meanwhile, is not left holding it
  // (PR 3005 review 5). Debounced with the edits' own re-layout.
  // Only the conflict flag: a save's dirty and saved-at writes are no reason.
  // At once, not after the quiet time, which a person typing keeps pushing back.
  const meta = ydoc.getMap(Y_MAP_DOCUMENT_META);
  // A flag set is acted on at once, even behind a running layout whose refusal
  // would arm the quiet time (PR 3005 review 8); a flag cleared waits for it.
  const onMeta = (event: Y.YMapEvent<unknown>) => {
    if (!event.keysChanged.has(Y_MAP_EXTERNAL_CONFLICT)) return;
    if (!meta.get(Y_MAP_EXTERNAL_CONFLICT)) return onUpdate();
    urgent = true;
    apply();
  };
  const end = (why: EditEnd | null) => {
    if (!live) return;
    live = false;
    // Read before the plugin goes: leaving the mode can replace the
    // document's nodes, and no mapping through that is a place.
    const read = caretAt;
    caretAt = null;
    const caret = read?.();
    waiting?.();
    if (timer) clearTimeout(timer);
    if (coverDue) clearTimeout(coverDue);
    drawnCovers.stop();
    meta.unobserve(onMeta);
    editor.off("update", onEdit);
    if (!editor.isDestroyed) editor.unregisterPlugin(pmdPageEditKey);
    // Never inside the dispatch that failed: the caller writes UI state.
    if (why) queueMicrotask(() => afterEnd(why, caret));
  };
  /**
   * `onEnd`, then a collapsed end's caret move, a frame later so the Text view
   * the caller shows is there to scroll. Only if the caller took the end, and
   * only onto the text the place was read in: no longer tracked, it would be
   * a place in whatever the editor holds by then (PR 3009 review 4). By equal
   * content, not the same node: leaving the plugin rebuilds y-sync's view,
   * which renders the same text again as new nodes before the frame (PR 3027
   * review 1, finding 4).
   */
  const afterEnd = (why: EditEnd, caret: number | undefined) => {
    if (onEnd(why) === false || why.kind !== "collapsed") return;
    const pos = caret ?? why.pos;
    const doc = editor.state.doc;
    requestAnimationFrame(() => {
      if (!editor.isDestroyed && editor.state.doc.eq(doc)) caretTo(editor, pos);
    });
  };
  /**
   * An end decided outside the user's typing (a page's drawing refused):
   * never in the middle of a composition, which would lose the composed
   * text; it waits for its end, a blur, or 2 s.
   */
  const endSoon = (why: EditEnd) => {
    if (!live || waiting) return;
    if (why.kind === "collapsed") caretAt = trackPos(editor, why.pos);
    if (!editor.view.composing) return end(why);
    const dom = editor.view.dom;
    const go = () => {
      waiting?.();
      end(why);
    };
    // ProseMirror reads the composed text a microtask and its own timeout
    // after compositionend: ending before that would drop it.
    let settle: ReturnType<typeof setTimeout> | null = null;
    const ended = () => {
      if (settle === null) settle = setTimeout(go, COMPOSITION_FLUSH_MS);
    };
    const t = setTimeout(go, COMPOSITION_WAIT_MS);
    dom.addEventListener("compositionend", ended);
    dom.addEventListener("blur", go);
    waiting = () => {
      waiting = null;
      clearTimeout(t);
      if (settle !== null) clearTimeout(settle);
      dom.removeEventListener("compositionend", ended);
      dom.removeEventListener("blur", go);
    };
  };
  /** A page's drawing could not be had (plan 4.4 §3, "results"). */
  const onPageTrouble = (kind: PageTrouble, n: number, instance: number) => {
    const shown = pmdPageEditKey.getState(editor.state)?.layout?.underlay?.images.instance;
    if (!live || shown !== instance) return;
    if (kind === "conflict") return endSoon({ kind: "refused", reason: "conflict" });
    // Rule 4's picture case: laying the same text out again gives the same page.
    if (kind === "refused") return endSoon({ kind: "failed" });
    if (kind === "transient") {
      const k = (pageFails.get(n) ?? 0) + 1;
      pageFails.set(n, k);
      if (k > MAX_STALE) return endSoon({ kind: "pages-unavailable" });
      // After the quiet time, like any other re-layout: never mid-typing.
      return onUpdate();
    }
    onStalePage(n, instance);
  };
  /**
   * A layout already coming (the person typed) brings the next drawings;
   * otherwise (a save, a disk change) one re-layout per layout, and a page
   * stale in layout after layout ends the mode.
   */
  function onStalePage(n: number, instance: number): void {
    if (timer || running || relaidFor === instance) return;
    const k = (pageStale.get(n) ?? 0) + 1;
    pageStale.set(n, k);
    if (k > MAX_STALE) return endSoon({ kind: "refused", reason: "stale" });
    relaidFor = instance;
    apply();
  }
  // Prepended, so its keys come before the editor's own keymaps.
  editor.registerPlugin(
    pmdPageEditPlugin({
      zoom: () => (live ? cssZoom() : null),
      onPageTrouble,
      onCollapsed: (pos) => endSoon({ kind: "collapsed", pos }),
      // Failed loads count in a row: a page shown starts its count again.
      onPageShown: (n) => {
        pageFails.delete(n);
        pageStale.delete(n);
      },
      // Never inside the filtering dispatch: the caller writes UI state.
      onNote: (text) => queueMicrotask(() => live && onNote(text)),
      // Never inside the view update that failed: unregistering the plugin
      // there rebuilds every plugin view mid-dispatch, and y-sync's rebuilt
      // view re-renders from the Y.Doc before it has the keystroke.
      onFail: (err) =>
        queueMicrotask(() =>
          end(err instanceof WholePixelAdvances ? { kind: "display" } : { kind: "failed" }),
        ),
    }),
    (plugin, plugins) => [plugin, ...plugins],
  );
  const apply = (): void => {
    // Behind a running layout: the quiet time of a person typing is kept.
    if (running) {
      again = true;
      return;
    }
    // Starting now, no quiet-time layout is pending.
    if (timer) clearTimeout(timer);
    timer = null;
    running = applyPageLayout(editor, documentId, ydoc, () => live)
      .then((res) => {
        // A race (another face sync, an edit or a new layout during the fetch,
        // the server still behind, one failed request) is asked again after
        // the quiet time, keeping any layout already on screen; only the
        // server no longer offering it, or too many in a row, ends the mode.
        if (res.kind === "refused" && live) onRefused(res.reason);
        else if (res.kind === "collapsed" && live) endSoon({ kind: "collapsed", pos: res.pos });
        else if (res.kind === "busy" && live && ++busyRuns <= MAX_BUSY) onUpdate();
        // Too busy for ~30 s (a long composition, overtaken face syncs): the
        // pages are not available, not undrawable (PR 3005 review 5).
        else if (res.kind === "busy" && live) endSoon({ kind: "pages-unavailable" });
        if (res.kind !== "busy") busyRuns = 0;
        if (res.kind === "applied") {
          staleRuns = 0;
          onScreen = true;
          // Laid out as the document stands: nothing is due any more.
          if (coverDue) clearTimeout(coverDue);
          coverDue = null;
          drawnCovers.laid(res.runs?.drawn);
        }
        lastStale = res.kind === "refused" && res.reason === "stale";
      })
      .catch(() => end({ kind: "failed" }))
      .finally(() => {
        running = null;
        const now = urgent;
        urgent = false;
        if (again && live) {
          again = false;
          // A quiet-time layout pending (the person is typing) is the next
          // one, unless a conflict flag or a structural edit asked for one at once.
          if (now || !timer) apply();
        }
      });
  };
  function onRefused(reason: Extract<ApplyResult, { kind: "refused" }>["reason"]): void {
    // Before any layout is on screen, a state the Pages view waits out ends the
    // mode at once: there is nothing to keep editing on meanwhile.
    const waits = TRANSIENT.has(reason) && (onScreen || !ONCE_SHOWN.has(reason));
    if (waits && ++staleRuns <= MAX_STALE) onUpdate();
    // A server too busy to send drawings is not a page that can't be drawn.
    // Never mid-composition, which would lose the composed text (endSoon).
    else if (reason === "pages-busy") endSoon({ kind: "pages-unavailable" });
    else endSoon({ kind: "refused", reason });
  }
  function onUpdate(): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      apply();
    }, RELAYOUT_AFTER_MS);
  }
  // The user's own edit: a run it overtook ("stale") says nothing about the
  // page, so it does not count towards giving up. Any other refusal (faces,
  // runs) keeps counting however much anyone types, and a remote edit never
  // resets the count.
  function onEdit({
    transaction,
    appendedTransactions = [],
  }: {
    transaction: Transaction;
    appendedTransactions?: readonly Transaction[];
  }): void {
    const own = ownEdit(transaction);
    if (lastStale && own) staleRuns = 0;
    // The person's own change to the leaves (a new item, an indent) lays out
    // soon, not at the typing pause; a remote or Claude's edit keeps the pause.
    // Another plugin's appended change counts too (PR 3027 review 15, finding 3).
    const all = [transaction, ...appendedTransactions];
    drawnCovers.edited(all);
    const changes = all.map(isStructural);
    const structural = changes.includes(true);
    // The items any structural change moved, a remote or Claude's included,
    // lose their drawn markers until the page catches up (option C; PR 3027
    // review 5, finding 4).
    if (structural) {
      const st = pmdPageEditKey.getState(editor.state);
      const applied = st?.layout?.applied;
      // Each structural one against its own document (review 16, finding 2).
      if (applied)
        all.forEach((t, i) => {
          if (changes[i])
            coverMovedMarkers(
              editor.view,
              t,
              applied,
              st.flowing,
              all.slice(i + 1),
              st.layout?.underlay ?? null,
            );
        });
      // Typing would put the next layout off for as long as it goes on (an
      // own edit's soon layout is refused as stale while the new item is
      // typed): it comes at the quiet time after the edit at the latest.
      if (!coverDue)
        coverDue = setTimeout(() => {
          coverDue = null;
          soon();
        }, RELAYOUT_AFTER_MS);
    }
    if (own && structural) return soon();
    onUpdate();
  }
  function soon(): void {
    if (running) {
      again = true;
      urgent = true;
      return;
    }
    apply();
  }
  editor.on("update", onEdit);
  meta.observe(onMeta);
  apply();
  return () => end(null);
}

/**
 * The person's own edit: not from the sync plugin, or the sync plugin
 * carrying the local undo manager's undo or redo (y-tiptap marks those
 * `isUndoRedoOperation`), so undoing an Enter lays out soon too.
 */
export function ownEdit(tr: Transaction): boolean {
  const meta = tr.getMeta(ySyncPluginKey) as { isUndoRedoOperation?: boolean } | undefined;
  return meta === undefined || meta.isUndoRedoOperation === true;
}
