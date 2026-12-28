/**
 * "Edit on pages" (ADR-063; page-editing plan step 4, PR 4.2), dark behind
 * rule 7: the ProseMirror plugin that lays a `.pmd`'s paired paragraphs and
 * headings out at the engine's word starts, with decorations only (rule 2:
 * the editor stays the editor), and measures them in the window.
 *
 * State: the applied layout, each once-paired block's start mapped through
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
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Mapping } from "@tiptap/pm/transform";
import { DecorationSet, type EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { PMD_EDIT_START_PT } from "../../../shared/pmd/edit-scales.js";
import { cssRule, frameCss } from "../../../shared/pmd/page-css.js";
import type { ModelBlock } from "../../../shared/pmd/page-model.js";
import { redraw } from "../extensions/raw-join-guard.js";
import { blockRemap, syncStepMap } from "./block-remap.js";
import {
  deletesTail,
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
import {
  type AppliedLayout,
  disturbersOf,
  layoutSpecs,
  mapRuns,
  modelRuns,
  pairedBlocks,
  type RunSpec,
  toDecorationSet,
  unsupportedStarts,
} from "./layout-decorations.js";
import { type Lengths, type PassGeometry, runPass } from "./page-pass.js";
import { baseSheetText, flowSheetText, PE_ON } from "./page-sheet.js";
import { releaseUnderlay, type Underlay, UnderlayLayer } from "./underlay.js";

export interface PageEditApply {
  applied: AppliedLayout;
  /** By answer ordinal: each run's face's generated family. */
  families: ReadonlyMap<number, readonly string[]>;
  /** The page drawings under the text, decoded; null only in tests (no pass runs). */
  underlay: Underlay | null;
}

/** `rebuild`: decorations mapped through a composition are built again once it ends. */
export type PageEditMeta = { apply: PageEditApply } | { clear: true } | { rebuild: true };

interface PageEditState {
  layout: PageEditApply | null;
  flowing: Map<string, number | null>;
  /** The starts of the blocks unsupported at apply time, mapped through every edit. */
  collapsed: (number | null)[];
  /** The mapped run spans of each block that stopped pairing (see `nextRuns`). */
  runs: Map<string, RunSpec[]>;
  decos: DecorationSet;
  /** The decorations were mapped through a composition, not built from the layout. */
  mapped: boolean;
}

const EMPTY: PageEditState = {
  layout: null,
  flowing: new Map(),
  runs: new Map(),
  collapsed: [],
  decos: DecorationSet.empty,
  mapped: false,
};

export const pmdPageEditKey = new PluginKey<PageEditState>("pmdPageEdit");

/** After compositionend, how long before mapped decorations are built again. */
const COMPOSITION_SETTLE_MS = 40;

export { PE_ON };

/**
 * The mode's resets, scoped to `PE_ON` (not decorations: they remove the
 * editor's own block margins and mark padding, which would otherwise move
 * the lines the record placed; the spike measured code padding at 3.8 pt).
 */
export const MODE_CSS = `
.${PE_ON} {
  padding: 0 !important; margin-left: auto !important; margin-right: auto !important;
  max-width: none !important; box-sizing: content-box !important;
  position: relative; z-index: 1; background: transparent !important;
  /* Its own formatting context: the first block's margin-top must not
     collapse through the root and move it (every pass would add it again). */
  display: flow-root !important;
  box-shadow: none !important; outline: none !important;
}
/* A section collapsed in the Text view is shown: the page draws all of it, and
   the chevrons that would open it are widgets, which are off here. */
.${PE_ON} > .tandem-heading-collapsed-hidden { display: revert !important; }
.${PE_ON} > * { border: 0 !important; box-shadow: none !important; background: none !important; }
/* Other plugins' widgets (cursors, id tags, placeholders) are off in the mode. */
.${PE_ON} .ProseMirror-widget:not([class*="pmd-pe-"]) { display: none !important; }
.${PE_ON} > :not(.pmd-pe-block) { margin: 0 !important; padding: 0 !important; }
.${PE_ON} > .pmd-pe-block {
  margin-left: 0 !important; margin-right: 0 !important; margin-bottom: 0 !important;
  padding: 0 !important;
  /* The glyphs' own advances: no heading tracking from the editor or a theme
     (the gaps carry their own letter-spacing, on their own characters). */
  letter-spacing: 0 !important; word-spacing: normal !important;
}
.${PE_ON} .pmd-pe-block :is(code, strong, em, a, s, u, mark) {
  padding: 0 !important; margin: 0 !important; border: 0 !important;
  font: inherit; letter-spacing: inherit; background: none;
}
`;

export interface PageEditOptions {
  /** The root's CSS zoom, the scale lengths snap at; null once the mode has ended (no pass runs). */
  zoom: () => number | null;
  /** A pass threw: the layout is cleared, and the caller opens the Text view. */
  onFail: (err: unknown) => void;
}

function startsOf(doc: PmNode, layout: PageEditApply): Map<string, number | null> {
  return new Map(pairedBlocks(doc, layout.applied).map((b) => [b.prefix, b.pos]));
}

function build(
  doc: PmNode,
  layout: PageEditApply,
  flowing: ReadonlyMap<string, number | null>,
  collapsed: (number | null)[],
  runs: ReadonlyMap<string, readonly RunSpec[]>,
  paired = pairedBlocks(doc, layout.applied),
) {
  return toDecorationSet(doc, layoutSpecs(doc, layout.applied, flowing, collapsed, runs, paired));
}

function mapPos(tr: Transaction, pos: number | null): number | null {
  if (pos === null) return null;
  const r = tr.mapping.mapResult(pos, 1);
  return r.deleted ? null : r.pos;
}

/**
 * The run spans of each block that was paired at apply time and no longer
 * is, carried through `tr`: taken from the model where the block last paired
 * (its text then matched the model), then mapped through every edit, so a
 * bold run stays on the bold letters while the block is typed in.
 */
function nextRuns(
  tr: Transaction,
  old: PageEditState,
  layout: PageEditApply,
  flowing: ReadonlyMap<string, number | null>,
  placed: ReadonlySet<string>,
  synced: boolean,
): Map<string, RunSpec[]> {
  const out = new Map<string, RunSpec[]>();
  for (const [prefix, pos] of flowing) {
    const was = old.flowing.get(prefix) ?? null;
    if (pos === null || was === null || placed.has(prefix)) continue;
    let prev: readonly RunSpec[] | undefined = old.runs.get(prefix);
    if (!prev) {
      const model = layout.applied.models.get(Number(prefix.slice(2)));
      const node = tr.before.nodeAt(was);
      if (!model || !node) continue;
      prev = modelRuns(model, prefix, was, node.nodeSize);
    }
    // A y-sync replace maps every position deleted: the block moved whole.
    out.set(
      prefix,
      synced
        ? mapRuns(prev, (p) => p + pos - was)
        : mapRuns(prev, (p, assoc) => tr.mapping.map(p, assoc)),
    );
  }
  return out;
}

function applyTr(tr: Transaction, old: PageEditState, composing: boolean): PageEditState {
  const meta = tr.getMeta(pmdPageEditKey) as PageEditMeta | undefined;
  if (meta && "clear" in meta) return EMPTY;
  if (meta && "apply" in meta) {
    const flowing = startsOf(tr.doc, meta.apply);
    const collapsed = unsupportedStarts(tr.doc, meta.apply.applied);
    const runs = new Map<string, RunSpec[]>();
    return {
      layout: meta.apply,
      flowing,
      collapsed,
      runs,
      decos: build(tr.doc, meta.apply, flowing, collapsed, runs),
      mapped: false,
    };
  }
  if (!old.layout) return old;
  if (meta && "rebuild" in meta && old.mapped)
    return {
      ...old,
      decos: build(tr.doc, old.layout, old.flowing, old.collapsed, old.runs),
      mapped: false,
    };
  if (!tr.docChanged) return old;
  // A y-sync transaction replaces the whole document in one step: its blocks
  // are matched by content instead, and a block that pairs is found by its
  // digest first (a content match can guess wrong between changed blocks).
  const synced = tr.getMeta(ySyncPluginKey) !== undefined;
  const remap = synced ? blockRemap(tr.before, tr.doc) : null;
  const move = (pos: number | null) =>
    remap ? (pos === null ? null : remap(pos)) : mapPos(tr, pos);
  const paired = pairedBlocks(tr.doc, old.layout.applied);
  // A block that pairs is where it pairs now (Enter at its start moves it
  // past the new empty block, which a mapped start would stay on).
  const again = new Map(paired.map((b) => [b.prefix, b.pos]));
  const flowing = new Map(
    [...old.flowing].map(([p, pos]) => [p, again.get(p) ?? move(pos) ?? null]),
  );
  const collapsed = old.collapsed.map(move);
  const placed = new Set(paired.map((b) => b.prefix));
  const runs = nextRuns(tr, old, old.layout, flowing, placed, synced);
  // Mid-composition the DOM is the input method's: rebuilding decorations
  // there would redraw the text being composed. Any transaction then (a
  // remote one carries no composition meta) maps instead.
  const mapped = composing || !!tr.getMeta("composition");
  // A y-sync replace maps every decoration deleted: it is mapped as the
  // change of the blocks between the unchanged ones at each end instead.
  const through = synced ? new Mapping([syncStepMap(tr.before, tr.doc)]) : tr.mapping;
  const decos = mapped
    ? old.decos.map(through, tr.doc)
    : build(tr.doc, old.layout, flowing, collapsed, runs, paired);
  return { layout: old.layout, flowing, collapsed, runs, decos, mapped };
}

export function pmdPageEditPlugin(opts: PageEditOptions): Plugin<PageEditState> {
  let current: EditorView | null = null;
  return new Plugin<PageEditState>({
    key: pmdPageEditKey,
    state: {
      init: () => EMPTY,
      // The view's own composing state: a remote transaction mid-composition
      // carries no composition meta.
      apply: (tr, old) => applyTr(tr, old, current?.composing ?? false),
    },
    props: {
      decorations: (s) => pmdPageEditKey.getState(s)?.decos,
      attributes: (s): Record<string, string> =>
        pmdPageEditKey.getState(s)?.layout ? { class: PE_ON } : {},
      handleKeyDown: (view, event) => pageKeyDown(view, event),
      handleDOMEvents: {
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
      handleTextInput: (view, from, to, text) => {
        if (!pmdPageEditKey.getState(view.state)?.layout || view.composing) return false;
        const insert = () => view.state.tr.insertText(text, from, to);
        if (
          othersHandle(view, (p) => p.props.handleTextInput?.call(p, view, from, to, text, insert))
        )
          return true;
        view.dispatch(insert().scrollIntoView());
        return true;
      },
    },
    // Never a sync or undo transaction (the Y.Doc has changed already; a
    // refusal here would leave the editor out of step with it).
    filterTransaction: (tr, state) => {
      const st = pmdPageEditKey.getState(state);
      if (!st?.layout || tr.getMeta(ySyncPluginKey) !== undefined) return true;
      // Whatever path reaches the input rules (Enter, a composition's end):
      // Tiptap marks every rule's transaction so, undoable or not.
      const refused =
        tr.getMeta("inputRule") === true ||
        (tr.docChanged &&
          !keepsHidden(
            tr,
            st.collapsed,
            hasTail(st.layout.applied)
              ? tailedBlocks(state.doc, pairedBlocks(state.doc, st.layout.applied))
              : [],
          ));
      if (!refused) return true;
      // Tiptap returns before `updateState` when its root transaction is
      // filtered out, so a change the browser already made (an input method,
      // autocorrect) would stay on screen, unsaved. Redraw once the dispatch
      // is over, as raw-join-guard does.
      const view = current;
      if (view) queueMicrotask(() => redraw(view));
      return false;
    },
    appendTransaction: (trs, old, state) => {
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
    },
    view: (view) => {
      current = view;
      const v = new PageEditView(view, opts);
      return {
        update: (u) => v.update(u),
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
    if (call(p)) return true;
  }
  return false;
}

/** The runs and families of each block paired at apply time that no longer is. */
function flowingRuns(
  layout: PageEditApply,
  flowing: ReadonlyMap<string, number | null>,
  live: ReadonlySet<string>,
) {
  const out: { prefix: string; runs: ModelBlock["runs"]; families: readonly string[] }[] = [];
  for (const [prefix, pos] of flowing) {
    if (live.has(prefix) || pos === null) continue;
    const ordinal = Number(prefix.slice(2));
    const model = layout.applied.models.get(ordinal);
    const families = layout.families.get(ordinal);
    if (model && families && families.length === model.runs.length)
      out.push({ prefix, runs: model.runs, families });
  }
  return out;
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
        view.dispatch(tr);
        return true;
      }
      // The editor's own Enter, without the input rules (```, then Enter);
      // answered here either way, so no plugin is asked twice.
      if (!othersHandle(view, (p) => p.props.handleKeyDown?.call(p, view, event)))
        splitBlock(view.state, view.dispatch);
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
  view.dispatch(view.state.tr.setSelection(sel).scrollIntoView()); // selection-ok: the user's own key, as above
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
 * ProseMirror writes a caret at a line's start as an offset in the block
 * element, after the line's widgets; the browser then draws it at the line
 * box's start, outside the first character's margin, not at the word. The
 * same point inside that character's text node draws at the word, and maps
 * back to the same position, so the DOM caret is moved there.
 */
function caretIntoText(view: EditorView): void {
  const sel = view.dom.ownerDocument.getSelection();
  if (!sel || !sel.isCollapsed || !sel.focusNode || sel.focusNode.nodeType !== 1) return;
  const next = sel.focusNode.childNodes[sel.focusOffset];
  if (!(next instanceof HTMLElement) || !view.dom.contains(next)) return;
  let text: Node | null = next;
  while (text && text.nodeType !== 3) text = text.firstChild;
  if (!text || next.closest(".ProseMirror-widget")) return;
  sel.collapse(text, 0);
}

class PageEditView {
  private known = new Map<string, Lengths>();
  private readonly base = new CSSStyleSheet();
  private readonly frame = new CSSStyleSheet();
  /** The fonts of the blocks that unpaired since apply (they flow, in their own runs' faces). */
  private readonly flow = new CSSStyleSheet();
  /** The layout the kept lengths belong to: a prefix names an ordinal of one layout only. */
  private measuredLayout: AppliedLayout | null = null;
  private readonly layer = new UnderlayLayer();
  private shown: Underlay | null = null;
  private readonly pages = new Map<number, CSSStyleSheet>();
  private last: DecorationSet | null = null;
  /** The applied layout whose pass threw: never passed again (its clear is queued). */
  private failed: unknown = null;
  /** The scale (CSS zoom × device pixel ratio) the kept lengths were read at. */
  private measuredAt: number | null = null;
  private frameAsked = 0;
  /** The underlay of the layout last seen in the state, shown or not. */
  private held: Underlay | null = null;

  constructor(
    private readonly view: EditorView,
    private readonly opts: PageEditOptions,
  ) {
    this.base.replaceSync(`${baseSheetText()}\n${MODE_CSS}`);
    // A browser or WebView zoom changes the device pixel ratio and fires
    // resize; the text then shapes at a new scale, so every block is read
    // again (rule 7: lengths read at one scale say nothing about another).
    window.addEventListener("resize", this.onResize);
    this.update(view);
  }

  private readonly onResize = (): void => {
    if (this.frameAsked) return;
    this.frameAsked = requestAnimationFrame(() => {
      this.frameAsked = 0;
      if (this.view.isDestroyed) return;
      this.last = null;
      this.update(this.view);
    });
  };

  update(view: EditorView): void {
    const st = pmdPageEditKey.getState(view.state);
    this.releaseUnshown(st?.layout?.underlay ?? null);
    if (st?.layout && view.hasFocus() && !view.composing) caretIntoText(view);
    if (!st || st.decos === this.last) return;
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
    const u = st.layout.underlay;
    const snapZoom = this.opts.zoom();
    if (!u || snapZoom === null) return;
    this.pass(view, st, u, snapZoom);
  }

  /** Every paired block read back and written at the window's scale; any miss ends the mode. */
  private pass(view: EditorView, st: PageEditState, u: Underlay, snapZoom: number): void {
    const layout = st.layout;
    // A layout whose pass threw is released already, and its clear queued.
    if (!layout || layout.applied === this.failed) return;
    const scale = snapZoom * window.devicePixelRatio;
    if (this.measuredAt !== scale || this.measuredLayout !== layout.applied) this.known.clear();
    this.measuredAt = scale;
    this.measuredLayout = layout.applied;
    const geo: PassGeometry = { pageHeight: u.height, pageGap: u.gap, snapZoom };
    const paired = pairedBlocks(view.state.doc, layout.applied);
    const live = new Set(paired.map((b) => b.prefix));
    for (const p of this.known.keys()) if (!live.has(p)) this.known.delete(p);
    try {
      // Inside: a run's CSS refused here clears the layout through onFail.
      this.flow.replaceSync(flowSheetText(flowingRuns(layout, st.flowing, live)));
      this.showFrame(view, u);
      this.attach();
      const res = runPass(
        view,
        paired.map((b) => ({
          prefix: b.prefix,
          model: b.model,
          pos: b.pos,
          families: layout.families.get(b.ordinal) ?? [],
        })),
        geo,
        (sheets) => this.writeSheets(sheets),
        this.known,
        disturbersOf(view.state.doc, paired, st.collapsed),
      );
      // The check fails a step that leaves a start or baseline past the bound
      // (rule 7); the window ends the mode at such a pass. Written as
      // !(x <= bound) so a NaN read fails too.
      const bound = (PMD_EDIT_START_PT * 96) / 72;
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
      this.opts.onFail(err);
    }
  }

  /** A layout replaced before its drawings were ever shown still holds their blob URLs. */
  private releaseUnshown(now: Underlay | null): void {
    if (this.held && this.held !== now && this.held !== this.shown) releaseUnderlay(this.held);
    this.held = now;
  }

  private writeSheets(sheets: Map<number, string>): void {
    for (const [n, text] of sheets) {
      let sheet = this.pages.get(n);
      if (!sheet) {
        sheet = new CSSStyleSheet();
        this.pages.set(n, sheet);
      }
      sheet.replaceSync(text);
    }
    for (const n of [...this.pages.keys()]) if (!sheets.has(n)) this.pages.get(n)?.replaceSync("");
    this.attach();
  }

  /** The editor's box sized to the pages, and the drawings placed under it. */
  private showFrame(view: EditorView, u: Underlay): void {
    if (this.shown !== u) {
      if (this.shown) releaseUnderlay(this.shown);
      this.shown = u;
      const all = u.pages.length * (u.height + u.gap);
      // Also under the paged editor's own sizing rule, which an unscoped
      // rule loses to (two classes against one).
      const decls = frameCss(u.width, all);
      this.frame.replaceSync(
        cssRule("frame", PE_ON, decls) + cssRule("frame", PE_ON, decls, "tandem-paged"),
      );
    }
    this.layer.show(view, u);
  }

  private mine(): Set<CSSStyleSheet> {
    return new Set<CSSStyleSheet>([this.base, this.frame, this.flow, ...this.pages.values()]);
  }

  private attach(): void {
    const mine = this.mine();
    const others = document.adoptedStyleSheets.filter((s) => !mine.has(s));
    document.adoptedStyleSheets = [
      ...others,
      this.base,
      this.frame,
      this.flow,
      ...this.pages.values(),
    ];
  }

  private detach(): void {
    const mine = this.mine();
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => !mine.has(s));
    this.pages.clear();
    this.known.clear();
    this.layer.remove();
    if (this.held === this.shown) this.held = null;
    if (this.shown) releaseUnderlay(this.shown);
    this.shown = null;
    this.measuredAt = null;
    this.measuredLayout = null;
  }

  destroy(): void {
    window.removeEventListener("resize", this.onResize);
    if (this.frameAsked) cancelAnimationFrame(this.frameAsked);
    this.releaseUnshown(null);
    this.detach();
  }
}
