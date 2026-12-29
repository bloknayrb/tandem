/**
 * "Edit on pages" (ADR-063; page-editing plan step 4, PR 4.2), dark behind
 * rule 7: the ProseMirror plugin that lays a `.pmd`'s paired paragraphs and
 * headings out at the engine's word starts, with decorations only (rule 2:
 * the editor stays the editor), and measures them in the window.
 *
 * State (`state.ts`): the applied layout, each once-paired block's start mapped through
 * every edit, and the decorations. A transaction with `PMD_PAGE_EDIT` meta
 * applies a layout (or clears it); any other edit re-pairs the whole document
 * and rebuilds the decorations, except during input-method composition, when
 * they are mapped (plan §9: a rebuild from stale offsets moved line breaks
 * mid-composition in the spike).
 *
 * View: after each state with new decorations, a pass (`page-pass.ts`)
 * measures and writes the page sheets synchronously, before the browser
 * paints. A block that unpaired loses its lengths, so it is measured afresh
 * if it pairs again. A pass that throws clears the layout and reports, so the
 * caller can open the Text view.
 */

import { splitBlock } from "@tiptap/pm/commands";
import type { Node as PmNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, TextSelection, type Transaction } from "@tiptap/pm/state";
import { DecorationSet, type EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { PMD_EDIT_START_PT } from "../../../shared/pmd/edit-scales.js";
import { cssRule, frameCss } from "../../../shared/pmd/page-css.js";
import { redraw } from "../extensions/raw-join-guard.js";
import { idsOf } from "./block-ids.js";
import type { ChangeLog } from "./changed-blocks.js";
import { clickOnLine } from "./click-line.js";
import { blockDescs, keptCheck, LazyBlock } from "./descs.js";
import { flowSets } from "./flow-sets.js";
import {
  deletesTail,
  deletesUndrawn,
  enterAtTail,
  guardSelection,
  guardTail,
  joinsHidden,
  keepsHidden,
  lineEdge,
  onlyCollapsed,
  tailedBlocks,
  verticalTarget,
} from "./keys.js";
import { type AppliedLayout, pairedBlocks } from "./layout-decorations.js";
import { MODE_CSS } from "./mode-css.js";
import { ModeSheets, put, sheetWrites } from "./mode-sheets.js";
import type { PageTrouble, PageWindow } from "./page-images.js";
import {
  forgetProbes,
  type Lengths,
  type PassGeometry,
  relaidPages,
  runPass,
} from "./page-pass.js";
import { baseSheetText, flowSheetText, layoutColoursByPage, PE_ON } from "./page-sheet.js";
import { PassQueue } from "./pass-queue.js";
import { probeScale } from "./probes.js";
import { scaleKey } from "./scale-key.js";
import { Spacers } from "./spacers.js";
import {
  applyTr,
  disturbersFor,
  EMPTY,
  type PageEditApply,
  type PageEditMeta,
  type PageEditState,
  pmdPageEditKey,
} from "./state.js";
import { releaseUnderlay, type Underlay, UnderlayLayer } from "./underlay.js";
import { foreign, ours } from "./work.js";

/** After compositionend, how long before mapped decorations are built again. */
const COMPOSITION_SETTLE_MS = 40;

/** Whether `tr` is an input rule's, or changes a hidden block or a hidden heading id (rule 2). */
function breaksHidden(tr: Transaction, st: PageEditState, doc: PmNode): boolean {
  // Whatever path reaches the input rules (Enter, a composition's end):
  // Tiptap marks every rule's transaction so, undoable or not.
  if (tr.getMeta("inputRule") === true) return true;
  if (!tr.docChanged || !st.layout) return false;
  const applied = st.layout.applied;
  const tailed = hasTail(applied) ? tailedBlocks(doc, pairedBlocks(doc, applied)) : [];
  return !keepsHidden(tr, st.collapsed, tailed);
}

export { MODE_CSS, type PageEditApply, type PageEditMeta, PE_ON, pmdPageEditKey };

export interface PageEditOptions {
  /** The root's CSS zoom, the scale lengths snap at; null once the mode has ended (no pass runs). */
  zoom: () => number | null;
  /** A pass threw: the layout is cleared, and the caller opens the Text view. */
  onFail: (err: unknown) => void;
  /** A short note for the person (a refused deletion on a page still loading). */
  onNote?: (text: string) => void;
  /** Page `n`'s drawing in layout instance `instance` cannot be had (see `PageTrouble`). */
  onPageTrouble?: (kind: PageTrouble, n: number, instance: number) => void;
  /** Page `n`'s drawing in layout instance `instance` is shown. */
  onPageShown?: (n: number, instance: number) => void;
}

/** What a deletion refused on a page still loading says. */
export const LOADING_NOTE = "This page is still loading. Try again in a moment.";

/** Each view's layer, for the window a dispatch joins (the pages in view). */
const views = new WeakMap<EditorView, { window: () => PageWindow | null }>();
const queues = new WeakMap<EditorView, PassQueue>();

/** The load window for the pages in view, or null when no layout is on screen. */
export function viewWindow(view: EditorView): PageWindow | null {
  return views.get(view)?.window() ?? null;
}

export function pmdPageEditPlugin(opts: PageEditOptions): Plugin<PageEditState> {
  let current: EditorView | null = null;
  const spacers = new Spacers();
  // Never a sync or undo transaction (the Y.Doc has changed already; a
  // refusal here would leave the editor out of step with it).
  const filterTr = (tr: Transaction, state: EditorState): boolean => {
    const st = pmdPageEditKey.getState(state);
    if (!st?.layout || tr.getMeta(ySyncPluginKey) !== undefined) return true;
    const refused = breaksHidden(tr, st, state.doc);
    const loading =
      !refused &&
      tr.docChanged &&
      deletesUndrawn(
        tr,
        st.collapsed,
        st.collapsedPages,
        st.layout.underlay?.images.undrawnNear() ?? new Set(),
      );
    if (loading) foreign(() => opts.onNote?.(LOADING_NOTE));
    if (!refused && !loading) return true;
    // Tiptap returns before `updateState` when its root transaction is
    // filtered out, so a change the browser already made (an input method,
    // autocorrect) would stay on screen, unsaved. Redraw once the dispatch
    // is over, as raw-join-guard does.
    const view = current;
    if (view) queueMicrotask(() => redraw(view));
    return false;
  };
  const appendTr = (
    trs: readonly Transaction[],
    old: EditorState,
    state: EditorState,
  ): Transaction | null => {
    const st = pmdPageEditKey.getState(state);
    // An applied layout too: it may collapse the block the caret is in.
    if (
      !st?.layout ||
      !trs.some((t) => t.selectionSet || t.docChanged || t.getMeta(pmdPageEditKey) !== undefined)
    )
      return null;
    // An undo is this window's own change, so its selection is guarded too.
    const remote = trs.some((t) => {
      const m = t.getMeta(ySyncPluginKey) as { isUndoRedoOperation?: boolean } | undefined;
      return m !== undefined && !m.isUndoRedoOperation;
    });
    return (
      guardSelection(state, st.collapsed, remote, old.selection.head) ??
      (hasTail(st.layout.applied)
        ? guardTail(
            state,
            pairedBlocks(state.doc, st.layout.applied),
            remote,
            trs.some((t) => t.docChanged) ? Number.POSITIVE_INFINITY : old.selection.head,
          )
        : null)
    );
  };
  return new Plugin<PageEditState>({
    key: pmdPageEditKey,
    state: {
      init: () => EMPTY,
      // The view's own composing state: a remote transaction mid-composition
      // carries no composition meta.
      apply: (tr, old) =>
        ours("apply", () => applyTr(tr, old, current?.composing ?? false, spacers)),
    },
    props: {
      decorations: (s) => pmdPageEditKey.getState(s)?.decos,
      // Held while a pass is queued: done after it, at the new heights.
      handleScrollToSelection: (view) => queues.get(view)?.holdScroll() ?? false,
      attributes: (s): Record<string, string> =>
        pmdPageEditKey.getState(s)?.layout ? { class: PE_ON } : {},
      handleKeyDown: (view, event) => ours("keydown", () => pageKeyDown(view, event)),
      handleDOMEvents: {
        mousedown: (view, event) => ours("click", () => clickOnLine(view, event)),
        // ProseMirror reads the composed text after compositionend (a
        // microtask, then its own 20 ms end); the rebuild comes after both.
        compositionend: (view) => {
          setTimeout(() => {
            if (view.isDestroyed || view.composing) return;
            if (pmdPageEditKey.getState(view.state)?.mapped)
              view.dispatch(
                view.state.tr.setMeta(pmdPageEditKey, { rebuild: true } satisfies PageEditMeta),
              );
          }, COMPOSITION_SETTLE_MS);
          return false;
        },
      },
      // No input rules while the layout is applied: a rule that turns a
      // paragraph into a heading, list or quote (or text into a mark) would
      // change the block under the page drawing as a side effect of typing.
      // Typed text goes in as typed; the formatting commands still work. The
      // plugin is registered ahead of the editor's own, so it answers first,
      // and hands the text to every other plugin but the input rules.
      handleTextInput: (view, from, to, text) =>
        ours("text", () => {
          if (!pmdPageEditKey.getState(view.state)?.layout || view.composing) return false;
          // Typed text (an insertion) leaves the caret after it, as ProseMirror's
          // own path reads it from the DOM: mapping the state's selection is
          // wrong when an arrow key moved the DOM caret and its selectionchange
          // was not read yet (one character past the typed text). A
          // replacement (autocorrect, a spelling fix) is only the part of a
          // word that differs, so its caret is mapped, as before.
          const insert = () => {
            const tr = view.state.tr.insertText(text, from, to);
            if (from !== to) return tr;
            return tr.setSelection(TextSelection.create(tr.doc, from + text.length)); // selection-ok: the caret after typed text
          };
          if (
            othersHandle(view, (p) =>
              p.props.handleTextInput?.call(p, view, from, to, text, insert),
            )
          )
            return true;
          foreign(() => view.dispatch(insert().scrollIntoView()));
          return true;
        }),
    },
    filterTransaction: (tr, state) => ours("filter", () => filterTr(tr, state)),
    appendTransaction: (trs, old, state) => ours("append", () => appendTr(trs, old, state)),
    view: (view) => {
      current = view;
      const v = new PageEditView(view, opts, spacers);
      return {
        update: (u) => ours("view", () => v.update(u)),
        destroy: () => {
          current = null;
          v.destroy();
        },
      };
    },
  });
}

function isInputRules(p: Plugin): boolean {
  return (p.spec as { isInputRules?: boolean }).isInputRules === true;
}

/**
 * Runs `call` on each plugin after this one but the input rules, until one
 * handles it (the ones before it have answered already, as ProseMirror asks
 * plugins in order).
 */
function othersHandle(view: EditorView, call: (p: Plugin) => boolean | void): boolean {
  const plugins = view.state.plugins;
  const me = plugins.findIndex((p) => p.spec.key === pmdPageEditKey);
  for (const p of plugins.slice(me + 1)) {
    if (isInputRules(p)) continue;
    if (foreign(() => call(p))) return true;
  }
  return false;
}

/** Whether any block of the layout has a hidden tail (most have none, so the guards skip the walk). */
function hasTail(applied: AppliedLayout): boolean {
  for (const m of applied.models.values()) if (m && m.drawn < m.length) return true;
  return false;
}

/** Whether a forward delete from the caret would take a character of a hidden `{#id}`. */
function forwardIntoTail(state: EditorState, applied: AppliedLayout): boolean {
  return hasTail(applied) && deletesTail(state, pairedBlocks(state.doc, applied));
}

/** The x a run of vertical moves keeps, while the caret is where the last one put it. */
const goals = new WeakMap<EditorView, { head: number; x: number }>();

/** Home/End and ArrowUp/Down by the engine's lines; no Backspace/Delete join into a collapsed block. */
function pageKeyDown(view: EditorView, event: KeyboardEvent): boolean {
  const st = pmdPageEditKey.getState(view.state);
  if (!st?.layout || view.composing) return false;
  // Before the modifier test: a word delete forward would take the id too.
  if (event.key === "Delete" && forwardIntoTail(view.state, st.layout.applied)) return true;
  if (event.altKey || event.ctrlKey || event.metaKey) return false;
  return plainKey(
    view,
    event,
    st as PageEditState & { layout: NonNullable<PageEditState["layout"]> },
  );
}

/** The keys the mode takes with no modifier but shift. */
function plainKey(
  view: EditorView,
  event: KeyboardEvent,
  st: PageEditState & { layout: NonNullable<PageEditState["layout"]> },
): boolean {
  switch (event.key) {
    case "Enter": {
      if (event.shiftKey) return false;
      const tr = enterAtTail(view.state, pairedBlocks(view.state.doc, st.layout.applied));
      if (tr) {
        foreign(() => view.dispatch(tr));
        return true;
      }
      // The editor's own Enter, without the input rules (```, then Enter);
      // answered here either way, so no plugin is asked twice.
      if (!othersHandle(view, (p) => p.props.handleKeyDown?.call(p, view, event)))
        foreign(() => splitBlock(view.state, view.dispatch));
      return true;
    }
    case "Backspace":
    case "Delete":
      return joinsHidden(view.state, st.collapsed, event.key === "Backspace");
    case "ArrowUp":
    case "ArrowDown":
      return moveTo(view, event.shiftKey, vertical(view, st, event.key === "ArrowUp" ? -1 : 1));
    case "Home":
    case "End": {
      const blocks = pairedBlocks(view.state.doc, st.layout.applied);
      return moveTo(
        view,
        event.shiftKey,
        lineEdge(blocks, view.state.selection.head, event.key === "End"),
      );
    }
    default:
      return false;
  }
}

/** Puts the caret (or the selection's head, with shift) at `to`; false when there is none. */
function moveTo(view: EditorView, extend: boolean, to: number | null): boolean {
  if (to === null) return false;
  const { doc, selection } = view.state;
  const sel = extend
    ? TextSelection.create(doc, selection.anchor, to) // selection-ok: the user's own shift-extended selection (Home/End, ArrowUp/Down)
    : TextSelection.create(doc, to); // selection-ok: a collapsed caret, the user's Home/End or ArrowUp/Down
  foreign(() => view.dispatch(view.state.tr.setSelection(sel).scrollIntoView())); // selection-ok: the user's own key, as above
  return true;
}

/** Where ArrowUp/Down goes, keeping the x of a run of vertical moves. */
function vertical(view: EditorView, st: PageEditState, dir: -1 | 1): number | null {
  if (!st.layout) return null;
  const { doc, selection } = view.state;
  const kept = goals.get(view);
  const goalX =
    kept && kept.head === selection.head ? kept.x : view.coordsAtPos(selection.head).left;
  const to = verticalTarget(
    pairedBlocks(doc, st.layout.applied),
    selection.head,
    dir,
    goalX,
    (p) => view.coordsAtPos(p).left,
    (a, z) => onlyCollapsed(doc, st.collapsed, a, z),
  );
  if (to !== null) goals.set(view, { head: to, x: goalX });
  return to;
}

/**
 * The node after a caret at `node`/`offset` in an element, or after the widget
 * holding it: WebKit puts a click on a spacer's box (which the first line's
 * glyphs overlap) inside the spacer, and the caret then draws at its top.
 * Null for a caret in text, which is where it should be.
 */
function afterCaret(view: EditorView, node: Node, offset: number): Node | null {
  const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
  const widget = el?.closest(".ProseMirror-widget");
  if (widget && view.dom.contains(widget)) return widget.nextSibling;
  return node.nodeType === 1 ? (node.childNodes[offset] ?? null) : null;
}

/**
 * ProseMirror writes a caret at a line's start as an offset in the block
 * element, after the line's widgets; the browser then draws it at the line
 * box's start, outside the first character's margin, not at the word. The
 * same point inside that character's text node draws at the word, and maps
 * back to the same position, so the DOM caret is moved there.
 */
function caretIntoText(view: EditorView): void {
  if (!view.hasFocus() || view.composing) return;
  const sel = view.dom.ownerDocument.getSelection();
  if (!sel || !sel.isCollapsed || !sel.focusNode) return;
  let next = afterCaret(view, sel.focusNode, sel.focusOffset);
  // Over the line's own widgets (its spacer and mark, both before its first
  // character): a caret before them draws above the line, at the spacer's top.
  while (next instanceof HTMLElement && next.classList.contains("ProseMirror-widget"))
    next = next.nextSibling;
  if (!(next instanceof HTMLElement) || !view.dom.contains(next)) return;
  let text: Node | null = next;
  while (text && text.nodeType !== 3) text = text.firstChild;
  if (!text || next.closest(".ProseMirror-widget")) return;
  sel.collapse(text, 0);
}

class PageEditView {
  private known = new Map<string, Lengths>();
  /**
   * Kept from the layout before and not paired at the new one's first pass,
   * so not yet checked against it: checked in full when they pair again.
   */
  private unchecked = new Set<string>();
  /** Pages that held a dropped kept length: their sheets are rebuilt by the next pass. */
  private readonly rewrite = new Set<number>();
  /** The mode's style sheets (`mode-sheets.ts`). */
  private readonly sheets = new ModeSheets();
  /** The layout and drawn-set version the colour sheet was written for. */
  private colourFor: { layout: PageEditApply; drawnAt: number; flow: string } | null = null;
  private drawnAt = 0;
  /** The blocks of the shown layout flowing now (unpaired since it was applied). */
  private flowsNow: ReadonlySet<string> = new Set();
  /** The layout the kept lengths belong to: a prefix names an ordinal of one layout only. */
  private measuredLayout: AppliedLayout | null = null;
  private readonly layer = new UnderlayLayer(
    (n) => {
      this.drawnAt++;
      this.writeColours();
      const u = this.shown;
      if (u?.images.drawn(n)) foreign(() => this.opts.onPageShown?.(n, u.images.instance));
    },
    (kind, n) => {
      const u = this.shown;
      if (u) foreign(() => this.opts.onPageTrouble?.(kind, n, u.images.instance));
    },
  );
  private shown: Underlay | null = null;
  private last: DecorationSet | null = null;
  /** The applied layout whose pass threw: never passed again (its clear is queued). */
  private failed: unknown = null;
  /**
   * What the kept lengths were read at: the CSS zoom and the device pixel
   * ratio apart (never their product: lengths snap at the zoom), and the
   * root's theme and density classes (plan pr47 R4).
   */
  private measuredAt: string | null = null;
  private frameAsked = 0;
  /** The change log and generation the last pass measured up to (`state.ts`). */
  private passed: { log: ChangeLog; gen: number } | null = null;
  /** Each page's first line as last read (`PassScope.kept`). */
  private readonly firstLines = new Map<number, number>();
  /** The probe scale, kept while the CSS zoom and device pixel ratio stay. */
  private probed: { zoom: number; dpr: number; scale: number } | null = null;
  /** The underlay of the layout last seen in the state, shown or not. */
  private held: Underlay | null = null;

  constructor(
    private readonly view: EditorView,
    private readonly opts: PageEditOptions,
    private readonly spacers: Spacers,
  ) {
    this.queue = new PassQueue(view, () => this.passNow());
    this.sheets.base.replaceSync(`${baseSheetText()}\n${MODE_CSS}`);
    // A plugin view made again (another plugin registered while the mode is
    // on) finds the spacers ProseMirror kept, made before this view was.
    spacers.readopt(view.dom);
    views.set(view, { window: () => (this.shown ? this.layer.scrollWindow() : null) });
    queues.set(view, this.queue);
    // A browser or WebView zoom changes the device pixel ratio and fires
    // resize; the text then shapes at a new scale, so every block is read
    // again (rule 7: lengths read at one scale say nothing about another).
    window.addEventListener("resize", this.onResize);
    // At once, not queued: a re-made view's spacers were just reset to 0.
    this.update(view, true);
  }

  private readonly queue: PassQueue;

  private readonly onResize = (): void => {
    if (this.frameAsked) return;
    this.frameAsked = requestAnimationFrame(() => {
      this.frameAsked = 0;
      if (this.view.isDestroyed) return;
      this.last = null;
      // A resize can rewrap what flows: every page is read again.
      this.passed = null;
      this.update(this.view);
    });
  };

  update(view: EditorView, now = false): void {
    const st = pmdPageEditKey.getState(view.state);
    this.releaseUnshown(st?.layout?.underlay ?? null);
    if (st?.layout) caretIntoText(view);
    // A new layout is passed even when its decorations are the old set
    // object (no block changed): its drawings and colours are new (R3).
    if (!st || this.seen(st)) return;
    if (!st.layout) {
      this.last = st.decos;
      this.detach();
      return;
    }
    // Not marked as measured: the composition's end rebuilds the decorations
    // (see compositionend below), and this runs again with them. Mapped
    // decorations sit at offsets read before the composed text, so no pass
    // runs on them either.
    if (view.composing || st.mapped) return;
    this.last = st.decos;
    if (now) this.passNow();
    else if (st.layout.underlay && this.opts.zoom() !== null) this.queue.ask();
  }

  /** Nothing new to pass: the same decorations, and no new layout (R3). */
  private seen(st: PageEditState): boolean {
    if (st.decos !== this.last) return false;
    // A layout whose pass failed waits only for its queued clear.
    return (
      !st.layout || st.layout.applied === this.measuredLayout || st.layout.applied === this.failed
    );
  }

  /**
   * The pass, if the state still asks for the one `update` recorded (the
   * queued pass runs here, after the task). Not passed: the next update must
   * pass, though its decorations may be these. True when the pass moved
   * text (a spacer or sheet written), which plugin views that updated
   * before it did not see.
   */
  private passNow(): boolean {
    const view = this.view;
    const st = pmdPageEditKey.getState(view.state);
    const u = st?.layout?.underlay;
    const snapZoom = this.opts.zoom();
    const live = st?.layout && !view.composing && !st.mapped && st.decos === this.last;
    const was = this.spacers.writes + sheetWrites();
    if (live && u && snapZoom !== null) this.pass(view, st, u, snapZoom);
    else this.last = null;
    return this.spacers.writes + sheetWrites() !== was;
  }

  /** Every paired block read back and written at the window's scale; any miss ends the mode. */
  private pass(view: EditorView, st: PageEditState, u: Underlay, snapZoom: number): void {
    const layout = st.layout;
    // A layout whose pass threw is released already, and its clear queued.
    if (!layout || layout.applied === this.failed) return;
    const { relaid, base } = this.begin(
      st,
      layout.applied,
      `${scaleKey(snapZoom)}|${u.width}|${u.height}|${u.gap}`,
    );
    const geo: PassGeometry = { pageHeight: u.height, pageGap: u.gap, snapZoom };
    try {
      const paired = pairedBlocks(view.state.doc, layout.applied);
      const descs = blockDescs(view);
      const keys = idsOf(layout.applied).keys;
      // The pages read are worked out before and after the drops: before, a
      // dropped block's old pages (its `wants`); after, its new ones.
      const was = base ? relaidPages(base, paired, this.known) : null;
      const live = new Set(paired.map((b) => b.prefix));
      const k = keptCheck(this.known, this.unchecked, paired, live, descs, keys, relaid);
      this.unchecked = k.unchecked;
      for (const p of k.dropped) this.drop(p);
      const dirty = was ? relaidPages(was, paired, this.known) : this.dirtyPages(st);
      // Rule 6's probe is asked again on a pass that reads every page: the
      // window may have moved to a display that rounds to whole pixels.
      if (dirty === null) forgetProbes();
      // Every unpaired block flows, for its colour (black until its next page
      // is drawn, rule 4). One that was measured keeps its lengths, and its
      // rules stay in its page's sheet (its fonts); the flow sheet holds only
      // one never measured.
      const flows = flowSets(layout, st.flowing, live, this.known);
      this.flowsNow = flows.colour;
      // Inside: a run's CSS refused here clears the layout through onFail.
      put(this.sheets.flow, flowSheetText(flows.unmeasured));
      this.showFrame(view, u);
      this.writeColours();
      this.sheets.attach();
      // The check fails a step that leaves a start or baseline past the bound
      // (rule 7); the window ends the mode at such a pass. Written as
      // !(x <= bound) so a NaN read fails too.
      const bound = (PMD_EDIT_START_PT * 96) / 72;
      const blocks = paired.map(
        (b) =>
          new LazyBlock(
            b.prefix,
            b.model,
            b.pos,
            layout.families.get(b.ordinal) ?? [],
            descs,
            keys,
          ),
      );
      const run = (pages: ReadonlySet<number> | null, judge: boolean) =>
        runPass(
          view,
          blocks,
          geo,
          (sheets) => this.sheets.writePages(sheets),
          this.known,
          disturbersFor(st, view.state.doc),
          (id, h) => this.spacers.set(id, h),
          {
            dirty: pages,
            kept: this.firstLines,
            rewrite: this.rewrite,
            scale: this.scale(snapZoom),
            scratch: (text) => put(this.sheets.scratch, text),
            ...(judge ? { judgeKept: bound } : {}),
          },
        );
      let res = run(dirty, relaid);
      if (res.stale.length > 0) {
        // R7: a kept block that no longer starts where it was placed is
        // measured afresh, once; a miss after that ends the mode below. The
        // first run's fresh starts are kept, not read again, so its worst
        // counts too; its pages are read again, so every baseline is judged.
        const first = res.worstStart;
        this.known = res.lengths;
        for (const prefix of res.stale) this.drop(prefix);
        const again =
          base && dirty ? relaidPages(new Set([...base, ...dirty]), paired, this.known) : null;
        res = run(again, false);
        res = { ...res, worstStart: Math.max(first, res.worstStart) };
      }
      this.passed = { log: st.log, gen: st.gen };
      this.rewrite.clear();
      if (!(res.worstStart <= bound) || !(res.worstBaseline <= bound))
        throw new Error("page pass left the text off its record");
      this.known = res.lengths;
    } catch (err) {
      this.failed = layout.applied;
      this.detach();
      // Not from inside this update: the clear is its own transaction.
      queueMicrotask(() => {
        if (pmdPageEditKey.getState(view.state)?.layout)
          view.dispatch(
            view.state.tr.setMeta(pmdPageEditKey, { clear: true } satisfies PageEditMeta),
          );
      });
      foreign(() => this.opts.onFail(err));
    }
  }

  /**
   * The colour sheets for the shown layout and its drawn pages (`colourBlocks`),
   * one per block's first page, worked out only when the layout, drawn set or
   * flowing set changed, and each written only when its own text did.
   */
  private writeColours(): void {
    const layout = pmdPageEditKey.getState(this.view.state)?.layout;
    const u = this.shown;
    if (!layout || !u || layout.underlay !== u) return;
    const c = this.colourFor;
    const flow = [...this.flowsNow].join(" ");
    if (c && c.layout === layout && c.drawnAt === this.drawnAt && c.flow === flow) return;
    const drawn = (n: number) => u.images.drawn(n);
    const { count } = u.images;
    const texts = layoutColoursByPage(layout.applied, layout.families, this.flowsNow, drawn, count);
    this.sheets.writeColours(texts);
    this.colourFor = { layout, drawnAt: this.drawnAt, flow };
  }

  /** A layout replaced before its drawings were ever shown still holds their blob URLs. */
  private releaseUnshown(now: Underlay | null): void {
    if (this.held && this.held !== now && this.held !== this.shown) releaseUnderlay(this.held);
    this.held = now;
  }

  /** The pages changed since the last pass, or null for every page. */
  private dirtyPages(st: PageEditState): Set<number> | null {
    const p = this.passed;
    return p && p.log === st.log ? st.log.since(p.gen) : null;
  }

  /** `probeScale`, measured again only when the CSS zoom or device pixel ratio changes. */
  private scale(zoom: number): number {
    const dpr = window.devicePixelRatio;
    const p = this.probed;
    if (p && p.zoom === zoom && p.dpr === dpr) return p.scale;
    const scale = probeScale();
    this.probed = { zoom, dpr, scale };
    return scale;
  }

  /**
   * What this pass keeps from the last: nothing at a new scale; after a new
   * layout diffed against the one measured, all but some pages' readings
   * (`base`, for `relaidPages`); after any other new layout, the lengths only.
   */
  private begin(
    st: PageEditState,
    applied: AppliedLayout,
    // `scaleKey` and the page geometry: spacers on unread pages assume it.
    scale: string,
  ): { relaid: boolean; base: ReadonlySet<number> | null } {
    const relaid = this.measuredLayout !== applied;
    // Diffed only when the last pass read every edit the old layout had: a
    // page changed after it, on the old pages, may be on none of the new
    // layout's rebuilt blocks (a free block's key is "" both times).
    const p = this.passed;
    const caughtUp = !!p && p.log.since(p.gen)?.size === 0;
    const diffed =
      relaid && caughtUp && this.measuredAt === scale && st.relaid?.from === this.measuredLayout;
    const base = diffed ? (st.relaid?.pages ?? null) : null;
    if (this.measuredAt !== scale) this.forget();
    else if (relaid) this.relaid(applied, base !== null);
    this.measuredAt = scale;
    this.measuredLayout = applied;
    return { relaid, base };
  }

  /**
   * A new layout at the same scale (plan pr47 R4): the lengths of prefixes
   * in neither it nor the layout before are dropped, with their spacers; the
   * rest stay, checked block by block by `unkept` (`descs.ts`). The pages read are
   * the changed ones when `partly` (`relaidPages`), and the first lines are
   * then kept for the chain; else every page is read and they go.
   */
  private relaid(applied: AppliedLayout, partly: boolean): void {
    this.passed = null;
    // Kept when only some pages are read: the chain compares the others'.
    if (!partly) this.firstLines.clear();
    // Kept for this layout and the one before (a layout replaced before its
    // pass ran keeps the lengths of the one measured).
    const before = this.measuredLayout;
    const live = new Set([
      ...idsOf(applied).keys.keys(),
      ...(before ? idsOf(before).keys.keys() : []),
    ]);
    for (const prefix of [...this.known.keys()]) if (!live.has(prefix)) this.known.delete(prefix);
    this.spacers.keepOnly(live);
  }

  /**
   * A kept length dropped, to be measured afresh: its page's sheet is rebuilt
   * by the next pass, or its old rules there (a later page's sheet wins) would
   * beat the new ones if it is now measured on an earlier page.
   */
  private drop(prefix: string): void {
    const l = this.known.get(prefix);
    if (!l) return;
    this.known.delete(prefix);
    this.rewrite.add(l.page);
  }

  /** Every kept length dropped (a new scale): each page's sheet emptied until written. */
  private forget(): void {
    this.passed = null;
    this.rewrite.clear();
    forgetProbes();
    this.firstLines.clear();
    this.known.clear();
    this.unchecked.clear();
    this.spacers.clear();
    this.sheets.clearPages();
  }

  /** The editor's box sized to the pages, and the drawings placed under it. */
  private showFrame(view: EditorView, u: Underlay): void {
    if (this.shown !== u) {
      if (this.shown) releaseUnderlay(this.shown);
      this.shown = u;
      const all = u.images.count * (u.height + u.gap);
      // Also under the paged editor's own sizing rule, which an unscoped
      // rule loses to (two classes against one).
      const decls = frameCss(u.width, all);
      // Written only when its text changed (`put`): a re-layout of the same
      // page count and size writes nothing.
      put(
        this.sheets.frame,
        cssRule("frame", PE_ON, decls) + cssRule("frame", PE_ON, decls, "tandem-paged"),
      );
    }
    this.layer.show(view, u);
  }

  private detach(): void {
    this.sheets.detach();
    this.known.clear();
    this.spacers.reset();
    this.layer.remove();
    if (this.held === this.shown) this.held = null;
    if (this.shown) releaseUnderlay(this.shown);
    this.shown = null;
    this.colourFor = null;
    this.passed = null;
    this.firstLines.clear();
    this.measuredAt = null;
    this.measuredLayout = null;
  }

  destroy(): void {
    views.delete(this.view);
    queues.delete(this.view);
    this.queue.cancel();
    window.removeEventListener("resize", this.onResize);
    if (this.frameAsked) cancelAnimationFrame(this.frameAsked);
    this.releaseUnshown(null);
    this.detach();
  }
}
