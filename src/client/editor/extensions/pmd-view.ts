import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { RAW_MARKDOWN_MARK } from "../../../shared/constants";
import {
  type Marker,
  pairMarkers,
  type RawPart,
  readHeadingAttrs,
  scanRawRun,
} from "../../../shared/pmd/view";
import {
  DEFAULT_BREAK_RULES,
  type NumberRule,
  type PmdViewData,
} from "../../../shared/pmd/view-data";
import type { ImageLookup } from "../../utils/pmd-assets";
import { annotationPluginKey } from "./annotation";
import { findReplaceKey } from "./find-replace";
import { headingCollapseKey } from "./heading-collapse";
import { showsMath } from "./math-items";
import { type Breaks, findBreaks, markerOf, tableOuters } from "./pmd-breaks";
import { decorateTable, type FormatBudget, laterBuild, MAX_FORMAT_WORK } from "./pmd-table";
import { imageDecoration, token, widget } from "./pmd-widgets";
import { showsWikilinks } from "./wikilink-items";

/**
 * Draw a `.pmd` body's PMD constructs over their source (the pmd-render plan).
 *
 * The reader keeps what Tandem has no editor node for as raw text: a
 * directive's marker lines as raw paragraphs (`markdownHtml`), an inline
 * directive, an image or a heading's `{#id}` as a `rawMarkdown` run. This
 * extension only decorates: it never writes the document, so the save, the
 * comment remap, flat offsets and what Claude reads are exactly as before.
 *
 * Three rules it keeps:
 *
 *  - **No block is ever wholly hidden.** A paragraph whose text is all
 *    `display: none` has no height and no place for the caret, so a marker
 *    keeps its name as real text (the box label) and a closer keeps a
 *    transparent line box.
 *  - **The construct under the local selection shows its source**, so it can
 *    be edited. Only that one construct, never a whole box, and the choice is
 *    held while the mouse button is down or an IME is composing, so a click
 *    does not move the text under the pointer and a composition is not torn.
 *  - **Rebuilt from the document on every state**, not mapped: a remote sync
 *    through y-prosemirror is one whole-document step (gotchas #1669), and
 *    mapping alone would lose the decorations. Per-node work is cached by node
 *    identity, which y-prosemirror keeps for unchanged blocks.
 *
 * `getFormat` is a live getter for the same reason as `PmdMarksExtension`'s.
 */
export interface PmdViewOptions {
  getFormat: () => string | undefined;
}

interface Reveal {
  from: number;
  to: number;
}

interface ViewState {
  /** Selection range constructs reveal against; frozen while `held`. */
  reveal: Reveal;
  /** The mouse hold or the IME hold is on. */
  held: boolean;
  /** Mouse button down (or a native drag): ends on its own release events. */
  mouse: boolean;
  /** An IME is composing: ends on compositionend, or on blur. */
  ime: boolean;
  /** The file's style breaks and form values, from `GET /api/pmd/view`. */
  data: PmdViewData;
  /** The file's images as the editor's asset store has them (`PmdAssetStore`). */
  images: ImageLookup;
}

/**
 * A meta on a transaction: hold or release the reveal, or hand in the file's view data.
 * The two holds are separate, so a mouseup during a composition does not end it.
 */
export interface PmdViewMeta {
  /** The mouse hold. */
  held?: boolean;
  /** The IME hold. */
  ime?: boolean;
  data?: PmdViewData;
  images?: ImageLookup;
}

/** No drawable images: every image shows its alternative text. */
export const NO_IMAGES: ImageLookup = { get: () => undefined, broken: () => {} };

export const EMPTY_VIEW_DATA: PmdViewData = { breaks: [...DEFAULT_BREAK_RULES], form: {} };

/** What one build reads besides the document. */
interface Ctx {
  r: Reveal;
  form: Record<string, string>;
  pageBreakOff: Set<number>;
  /** Content range of the textblock being drawn. */
  block: Reveal;
  /** End of the gapless run of widget constructs hidden from the block's start. */
  covered: number;
  images: ImageLookup;
  /**
   * How many uses of each asset this build has passed, drawn or revealed, so a
   * widget's key does not change when the caret reveals an earlier use.
   */
  uses: Map<string, number>;
  numbers: readonly NumberRule[];
  doc: PmNode;
  /** Number-format work left in this build, shared by its tables. */
  budget: FormatBudget;
  /** What shows a drawn table's source: annotations and find matches. */
  marks: Overlays;
}

/** What another plugin draws over the text, which a drawn table would cover. */
export interface Overlays {
  annotations: DecorationSet | null;
  /** Every find match while find is open. */
  find: DecorationSet | null;
}

const NO_OVERLAYS: Overlays = { annotations: null, find: null };
const NO_NUMBERS: readonly NumberRule[] = [];

function overlaid(o: Overlays, from: number, to: number): boolean {
  // `find` also returns a decoration that only touches an end: count real overlap.
  const covers = (d: Decoration) => d.from < to && d.to > from;
  if (o.find?.find(from, to).some(covers)) return true;
  return o.annotations?.find(from, to).some(covers) ?? false;
}

export const pmdViewKey = new PluginKey<ViewState>("pmdView");

/** Directive names that get a look of their own; any other name is drawn generically. */
const KNOWN_BOXES = new Set(["note", "figure", "contents", "quote"]);

/** Inline directive content holding markup is shown as source, not half-drawn. */
const MARKUP = /[*_`\\&<[!]/;

function touches(r: Reveal, from: number, to: number): boolean {
  return r.from <= to && r.to >= from;
}

function hide(from: number, to: number, out: Decoration[]): void {
  if (to > from) out.push(Decoration.inline(from, to, { class: "pmd-hide" }));
}

/**
 * Hide a construct drawn as a widget. When widget constructs side by side fill
 * the textblock's whole content, the last one's last character stays in the
 * line, unseen, so the caret has text to land on (a line of nothing but hidden
 * text has no caret target). Parts arrive in order, so `ctx.covered` is how far
 * from the block's start they have hidden without a gap.
 */
function hidePart(from: number, to: number, ctx: Ctx, out: Decoration[]): void {
  const contiguous = from === ctx.covered;
  if (contiguous) ctx.covered = to;
  if (!contiguous || to !== ctx.block.to) {
    hide(from, to, out);
    return;
  }
  hide(from, to - 1, out);
  out.push(Decoration.inline(to - 1, to, { class: "pmd-anchor" }));
}

// -- Blocks -------------------------------------------------------------------

function boxClass(name: string): string {
  return KNOWN_BOXES.has(name) ? `pmd-box-${name}` : "pmd-box-other";
}

/** Directive markers among one container's children, and the blocks they hold. */
function decorateChildren(parent: PmNode, start: number, ctx: Ctx, out: Decoration[]): void {
  const kids: { node: PmNode; pos: number }[] = [];
  parent.forEach((node, offset) => kids.push({ node, pos: start + offset }));
  const markers = kids.map((k) => markerOf(k.node));
  if (!markers.some((m) => m !== null)) return;
  const paired = pairMarkers(markers);
  kids.forEach(({ node, pos }, i) => {
    const m = markers[i];
    const p = paired[i];
    const end = pos + node.nodeSize;
    if (m && p.paired) {
      const shown = touches(ctx.r, pos, end);
      if (m.kind === "close") {
        const cls = `pmd-marker pmd-close${shown ? " pmd-reveal" : ""}${closerBox(paired, markers, i)}`;
        out.push(Decoration.node(pos, end, { class: cls }));
      } else {
        decorateMarker(m, pos, end, shown, ctx, out);
      }
      return;
    }
    const inner = p.inside[p.inside.length - 1];
    if (inner) {
      const lang = langOf(markers, p.inside);
      out.push(
        Decoration.node(pos, end, {
          class: `pmd-in ${boxClass(inner.name)} pmd-d${Math.min(p.inside.length, 4)}`,
          ...(lang ? { lang } : {}),
        }),
      );
    }
  });
}

type OpenOrLeaf = Exclude<Marker, { kind: "close" }>;

/** An opener or a leaf: a labelled box edge, with its colons and attributes hidden. */
function decorateMarker(
  m: OpenOrLeaf,
  pos: number,
  end: number,
  shown: boolean,
  ctx: Ctx,
  out: Decoration[],
): void {
  const band = m.name === "page-break" && !ctx.pageBreakOff.has(pos);
  const leafCls = m.kind === "leaf" ? (band ? " pmd-page-break" : " pmd-leaf") : "";
  const boxCls = m.kind === "open" ? ` pmd-open ${boxClass(m.name)}` : "";
  out.push(
    Decoration.node(pos, end, {
      class: `pmd-marker${boxCls}${leafCls}${shown ? " pmd-reveal" : ""}`,
      ...(m.lang ? { lang: m.lang } : {}),
      ...(m.id ? { "data-pmd-id": m.id } : {}),
    }),
  );
  if (shown) return;
  // Text starts one past the paragraph's opening position.
  const t = pos + 1;
  hide(t, t + m.nameAt.from, out);
  if (m.attrs) hide(t + m.nameAt.to, t + m.attrs.to, out);
}

/** The innermost `lang` among the directives a block sits inside. */
function langOf(markers: (Marker | null)[], inside: { index: number }[]): string | undefined {
  for (let k = inside.length - 1; k >= 0; k--) {
    const m = markers[inside[k].index];
    if (m && m.kind !== "close" && m.lang) return m.lang;
  }
  return undefined;
}

/** A closer takes the box class of the opener it closes, so the box draws its bottom edge. */
function closerBox(
  paired: ReturnType<typeof pairMarkers>,
  markers: (Marker | null)[],
  i: number,
): string {
  // The opener this closer closes is the last one still open before it: walk back.
  let depth = 0;
  for (let k = i - 1; k >= 0; k--) {
    const m = markers[k];
    if (!m || !paired[k].paired) continue;
    if (m.kind === "close") depth++;
    else if (m.kind === "open") {
      if (depth === 0) return ` ${boxClass(m.name)}`;
      depth--;
    }
  }
  return "";
}

// -- Inline -------------------------------------------------------------------

interface RawRun {
  from: number;
  text: string;
}

/** Contiguous `rawMarkdown` text in a textblock, as runs of document positions. */
function rawRuns(block: PmNode, start: number): RawRun[] {
  const runs: RawRun[] = [];
  let cur: RawRun | null = null;
  block.forEach((child, offset) => {
    const pos = start + offset;
    const raw = child.isText && child.marks.some((mk) => mk.type.name === RAW_MARKDOWN_MARK);
    if (raw && cur && cur.from + cur.text.length === pos) {
      cur.text += child.text ?? "";
    } else if (raw) {
      cur = { from: pos, text: child.text ?? "" };
      runs.push(cur);
    } else {
      cur = null;
    }
  });
  return runs;
}

type DirectivePart = Extract<RawPart, { kind: "directive" }>;

/** An image's source, hidden, with the image (or its description) drawn in its place. */
function imagePart(
  from: number,
  to: number,
  alt: string,
  assetId: string | undefined,
  occurrence: number,
  ctx: Ctx,
  out: Decoration[],
): void {
  hidePart(from, to, ctx, out);
  out.push(imageDecoration(from, alt, assetId, occurrence, ctx.images));
}

function pageRefPart(from: number, to: number, of: string, ctx: Ctx, out: Decoration[]): void {
  hidePart(from, to, ctx, out);
  const attrs = {
    "data-pmd-of": of,
    title: "Page numbers need page layout",
    "aria-label": `Page of ${of}`,
  };
  out.push(widget(from, () => token("pmd-page-ref", "p. –", attrs), `page:${of}`));
}

/** SPEC 2.3: a field shows its text, a check is ticked by `yes`, a choice by its own value. */
function fieldState(
  part: DirectivePart,
  form: Record<string, string>,
): { on: boolean; shown: string } {
  // Own entries only: a field named `constructor` must not find Object's.
  const filled =
    part.fieldName && Object.hasOwn(form, part.fieldName) ? form[part.fieldName] : undefined;
  if (part.name === "field") return { on: false, shown: filled ?? "" };
  if (part.name === "check") return { on: filled === "yes", shown: "" };
  return { on: filled !== undefined && filled === part.value, shown: "" };
}

function fieldPart(
  from: number,
  to: number,
  part: DirectivePart,
  ctx: Ctx,
  out: Decoration[],
): void {
  hidePart(from, to, ctx, out);
  const name = part.name;
  const label = part.fieldName ?? "";
  const { on, shown } = fieldState(part, ctx.form);
  const attrs: Record<string, string> = {
    "aria-label": `Form field ${label}`,
    "data-pmd-field": label,
  };
  if (on) attrs["data-on"] = "";
  if (name !== "field") {
    attrs.role = name === "check" ? "checkbox" : "radio";
    attrs["aria-checked"] = String(on);
  }
  out.push(
    widget(
      from,
      () => token(`pmd-field pmd-field-${name}`, shown, attrs),
      `${name}:${label}:${part.value ?? ""}:${on}:${shown}`,
    ),
  );
}

const FIELDS = new Set(["field", "check", "choice"]);

/** An inline directive with content (`:mark[...]`), or with none, drawn as a token. */
function contentPart(
  from: number,
  to: number,
  part: DirectivePart,
  base: number,
  text: string,
  ctx: Ctx,
  out: Decoration[],
): void {
  const content = part.content ? text.slice(part.content.from, part.content.to) : "";
  if (content === "") {
    hidePart(from, to, ctx, out);
    const name = part.name;
    out.push(
      widget(from, () => token("pmd-token", name, { title: `${name} directive` }), `tok:${name}`),
    );
    return;
  }
  // Content with markup in it stays as source rather than drawn half-parsed.
  if (MARKUP.test(content) || !part.content) return;
  const cf = base + part.content.from;
  const ct = base + part.content.to;
  hide(from, cf, out);
  hide(ct, to, out);
  const cls = part.name === "mark" ? "pmd-mark" : part.name === "span" ? "pmd-span" : "pmd-unknown";
  out.push(
    Decoration.inline(cf, ct, {
      class: `pmd-content ${cls}`,
      ...(part.lang ? { lang: part.lang } : {}),
      ...(cls === "pmd-unknown" ? { title: part.name } : {}),
    }),
  );
}

function decoratePart(
  part: RawPart,
  base: number,
  text: string,
  ctx: Ctx,
  out: Decoration[],
): void {
  const from = base + part.at.from;
  const to = base + part.at.to;
  let occurrence = 0;
  if (part.kind === "image" && part.assetId) {
    occurrence = ctx.uses.get(part.assetId) ?? 0;
    ctx.uses.set(part.assetId, occurrence + 1);
  }
  if (touches(ctx.r, from, to)) {
    out.push(Decoration.inline(from, to, { class: "pmd-source" }));
    return;
  }
  if (part.kind === "image")
    imagePart(from, to, text.slice(part.alt.from, part.alt.to), part.assetId, occurrence, ctx, out);
  else if (part.kind === "attrs") return;
  else if (part.name === "page" && part.of) pageRefPart(from, to, part.of, ctx, out);
  else if (FIELDS.has(part.name)) fieldPart(from, to, part, ctx, out);
  else contentPart(from, to, part, base, text, ctx, out);
}

/** One raw run of a textblock, relative to the block's content start. */
interface RunInfo {
  at: number;
  text: string;
  /** The heading's attribute block, when this run is it. */
  attrs: RawPart | null;
  /** The whole heading is the attribute block (`# {.cover}`): never hidden. */
  whole: boolean;
  parts: RawPart[];
}

interface BlockInfo {
  runs: RunInfo[];
  /** Offsets of soft line ends, for a paragraph. */
  softs: number[];
}

const blockCache = new WeakMap<PmNode, BlockInfo>();

/** What a textblock holds to draw, cached by node identity; positions are added per build. */
function blockInfo(block: PmNode): BlockInfo {
  const cached = blockCache.get(block);
  if (cached) return cached;
  const runs = rawRuns(block, 0);
  const isHeading = block.type.name === "heading";
  const info: BlockInfo = {
    runs: runs.map((run, k) => {
      const last = k === runs.length - 1 && run.from + run.text.length === block.content.size;
      const attrs = isHeading && last ? readHeadingAttrs(run.text) : null;
      return {
        at: run.from,
        text: run.text,
        attrs,
        whole: attrs !== null && run.from === 0,
        parts: attrs ? [] : scanRawRun(run.text),
      };
    }),
    softs: block.type.name === "paragraph" ? softBreakOffsets(block) : [],
  };
  blockCache.set(block, info);
  return info;
}

function decorateHeadingAttrs(run: RunInfo, from: number, ctx: Ctx, out: Decoration[]): void {
  const to = from + run.text.length;
  if (run.whole || touches(ctx.r, from, to)) return;
  hide(from, to, out);
  const id = run.attrs?.kind === "attrs" ? run.attrs.id : undefined;
  if (!id) return;
  out.push(
    Decoration.widget(to, () => token("pmd-id-tag", `#${id}`), {
      side: 1,
      ignoreSelection: true,
      marks: [],
      key: `id:${id}`,
    }),
  );
}

function decorateTextblock(block: PmNode, pos: number, ctx: Ctx, out: Decoration[]): void {
  if (block.attrs.markdownHtml) {
    const from = pos + 1;
    const to = from + block.content.size;
    const shown = touches(ctx.r, from, to) || overlaid(ctx.marks, from, to);
    // The place matters only to a drawn table's number marks: read only then.
    const outerOf = () => tableOuters(ctx.doc).get(pos) ?? [];
    decorateTable(block, pos, shown, ctx.numbers, outerOf, ctx.budget, pmdViewKey, out);
    return;
  }
  if (block.attrs.markdownRaw) return;
  const start = pos + 1;
  const info = blockInfo(block);
  ctx.block = { from: start, to: start + block.content.size };
  ctx.covered = start;
  for (const run of info.runs) {
    if (run.attrs) {
      // A link to `#id` finds its heading by this (Editor.svelte); never a DOM `id`,
      // which a document could set to one of the app's own.
      const id = run.attrs.kind === "attrs" ? run.attrs.id : undefined;
      if (id) out.push(Decoration.node(pos, pos + block.nodeSize, { "data-pmd-id": id }));
      decorateHeadingAttrs(run, start + run.at, ctx, out);
      continue;
    }
    for (const part of run.parts) decoratePart(part, start + run.at, run.text, ctx, out);
  }
  for (const i of info.softs) {
    out.push(Decoration.inline(start + i, start + i + 1, { class: "pmd-soft" }));
  }
}

/** A soft line end draws as a space, as LAYOUT 6.1 joins the lines; the text keeps its `\n`. */
export function softBreakOffsets(block: PmNode): number[] {
  const out: number[] = [];
  block.forEach((child, offset) => {
    if (!child.isText) return;
    if (child.marks.some((mk) => mk.type.name === "code" || mk.type.name === RAW_MARKDOWN_MARK))
      return;
    const s = child.text ?? "";
    for (let i = s.indexOf("\n"); i !== -1; i = s.indexOf("\n", i + 1)) out.push(offset + i);
  });
  return out;
}

// -- Plugin -------------------------------------------------------------------

/** A new sheet starting between two blocks, where the style asks for a page break. */
function sheetGap(): HTMLElement {
  const el = document.createElement("div");
  el.className = "pmd-sheet-gap";
  el.contentEditable = "false";
  el.setAttribute("role", "separator");
  el.setAttribute("aria-label", "Page break");
  return el;
}

export function buildPmdDecorations(
  doc: PmNode,
  reveal: Reveal,
  data: PmdViewData = EMPTY_VIEW_DATA,
  breaks: Breaks = findBreaks(doc, data.breaks),
  images: ImageLookup = NO_IMAGES,
  marks: Overlays = NO_OVERLAYS,
  budget: FormatBudget = { left: MAX_FORMAT_WORK },
): DecorationSet {
  const out: Decoration[] = [];
  const ctx: Ctx = {
    r: reveal,
    form: data.form,
    pageBreakOff: breaks.pageBreakOff,
    block: { from: 0, to: 0 },
    covered: -1,
    images,
    uses: new Map(),
    numbers: data.numbers ?? NO_NUMBERS,
    doc,
    budget,
    marks,
  };
  for (const pos of breaks.gaps) {
    out.push(Decoration.widget(pos, sheetGap, { side: -1, ignoreSelection: true, key: "pmd-gap" }));
  }
  decorateChildren(doc, 0, ctx, out);
  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      decorateTextblock(node, pos, ctx, out);
      return false;
    }
    if (node.childCount > 0 && node.firstChild?.isBlock) decorateChildren(node, pos + 1, ctx, out);
    return true;
  });
  return DecorationSet.create(doc, out);
}

/**
 * The breaks, less the gaps inside a section the user has collapsed: HeadingCollapse
 * hides a collapsed heading's following blocks up to the next heading of the same
 * or a higher level (its `buildHideDecorations`), and a gap there would draw an
 * empty sheet under the heading.
 */
function visibleBreaks(state: EditorState, breaks: Breaks): Breaks {
  const hc = headingCollapseKey.getState(state);
  if (!hc || hc.collapsed.size === 0 || breaks.gaps.size === 0) return breaks;
  const hidden: [number, number][] = [];
  hc.headings.forEach((h, i) => {
    if (!hc.collapsed.has(h.hash)) return;
    const next = hc.headings.slice(i + 1).find((n) => n.level <= h.level);
    hidden.push([h.pos, next ? next.pos : state.doc.content.size]);
  });
  const gaps = new Set([...breaks.gaps].filter((g) => !hidden.some(([a, b]) => g > a && g < b)));
  return gaps.size === breaks.gaps.size ? breaks : { ...breaks, gaps };
}

/** The annotations and the find matches, read from their own plugins. */
function overlaysOf(state: EditorState): Overlays {
  const ann = annotationPluginKey.getState(state);
  const fr = findReplaceKey.getState(state);
  return {
    annotations: ann instanceof DecorationSet ? ann : null,
    find: fr && fr.matches.length > 0 ? fr.decoSet : null,
  };
}

function selectionReveal(state: EditorState): Reveal {
  return { from: state.selection.from, to: state.selection.to };
}

/**
 * A held reveal follows the text it covers through edits made during the hold.
 * A remote sync replaces the whole document in one step, which would map both
 * ends to its edge, so through one the reveal keeps its place, clamped.
 */
function heldReveal(tr: Transaction, prev: Reveal, size: number): Reveal {
  if (!tr.docChanged) return prev;
  if (tr.getMeta(ySyncPluginKey)) {
    return { from: Math.min(prev.from, size), to: Math.min(prev.to, size) };
  }
  const from = tr.mapping.map(prev.from);
  const to = tr.mapping.map(prev.to, -1);
  return to < from ? { from, to: from } : { from, to };
}

export const PmdViewExtension = Extension.create<PmdViewOptions>({
  name: "pmdView",

  addOptions() {
    return { getFormat: () => undefined };
  },

  addProseMirrorPlugins() {
    const isPmd = () => this.options.getFormat() === "pmd";
    const holds = ({ state }: EditorView) => {
      const format = this.options.getFormat();
      return isPmd() || showsMath(format, state) || showsWikilinks(format, state);
    };
    let last: {
      doc: PmNode;
      data: PmdViewData;
      images: ImageLookup;
      collapse: unknown;
      annotations: DecorationSet | null;
      find: DecorationSet | null;
      from: number;
      to: number;
      pass: number;
      deferred: boolean;
      set: DecorationSet;
    } | null = null;
    let pass = 0;
    const buildAgain = laterBuild(pmdViewKey, () => pass++);
    // The breaks walk every block, so they are kept apart from the reveal: a
    // caret move rebuilds the decorations but not the breaks.
    let lastBreaks: { doc: PmNode; rules: PmdViewData["breaks"]; breaks: Breaks } | null = null;
    const breaksFor = (doc: PmNode, rules: PmdViewData["breaks"]): Breaks => {
      if (lastBreaks?.doc === doc && lastBreaks.rules === rules) return lastBreaks.breaks;
      const breaks = findBreaks(doc, rules);
      lastBreaks = { doc, rules, breaks };
      return breaks;
    };
    let release: ((e?: Event) => void) | null = null;
    // The hold ends on mouseup, or on what ends a native drag instead (no mouseup follows one).
    const RELEASE_EVENTS = ["mouseup", "dragend", "drop", "pointercancel", "blur"] as const;
    const hold = (view: EditorView) => {
      release?.();
      view.dispatch(view.state.tr.setMeta(pmdViewKey, { held: true }));
      const done = (e?: Event) => {
        // The capture listener sees every element's blur; only the window's ends the hold
        // (the click that moves focus into the editor blurs the control it leaves).
        if (e?.type === "blur" && e.target instanceof Node) return;
        for (const e of RELEASE_EVENTS) window.removeEventListener(e, done, true);
        const end = () => {
          if (release === done) release = null;
          if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(pmdViewKey, { held: false }));
        };
        // The click comes after mouseup, and not at all when what was pressed is gone by then.
        // A press that starts first ends this hold itself.
        if (e?.type === "mouseup") setTimeout(() => release === done && end(), 0);
        else end();
      };
      release = done;
      for (const e of RELEASE_EVENTS) window.addEventListener(e, done, true);
    };
    return [
      new Plugin<ViewState>({
        key: pmdViewKey,
        // An editor destroyed mid-press (tab closed, editor rebuilt) drops its hold's
        // window listeners, which would otherwise pin the old view until a release.
        // A plugin view is also destroyed and made again when the plugin set changes,
        // with the editor alive; the hold stays then. The editor is marked destroyed
        // only after its plugin views go, hence the microtask.
        view: (v) => ({
          update: () => buildAgain(v, isPmd() && last?.deferred === true),
          destroy: () =>
            queueMicrotask(() => {
              if (v.isDestroyed) release?.();
            }),
        }),
        state: {
          init: (_, state) => ({
            reveal: selectionReveal(state),
            held: false,
            mouse: false,
            ime: false,
            data: EMPTY_VIEW_DATA,
            images: NO_IMAGES,
          }),
          apply: (tr, prev, _old, state) => {
            const meta = tr.getMeta(pmdViewKey) as PmdViewMeta | undefined;
            const mouse = meta?.held ?? prev.mouse;
            const ime = meta?.ime ?? prev.ime;
            const held = mouse || ime;
            const data = meta?.data ?? prev.data;
            const images = meta?.images ?? prev.images;
            // Only the local selection reveals: a remote step never moves it. A held
            // reveal follows the text it covers through edits made during the hold.
            if (held) {
              return {
                reveal: heldReveal(tr, prev.reveal, state.doc.content.size),
                held,
                mouse,
                ime,
                data,
                images,
              };
            }
            return { reveal: selectionReveal(state), held, mouse, ime, data, images };
          },
        },
        props: {
          decorations(state) {
            if (!isPmd()) return null;
            const st = pmdViewKey.getState(state);
            if (!st) return null;
            // A cursor tick from a collaborator changes nothing drawn here.
            // The collapse decorations are rebuilt whenever a section folds.
            const collapse = headingCollapseKey.getState(state)?.decoSet;
            const marks = overlaysOf(state);
            const l = last;
            if (
              l &&
              l.doc === state.doc &&
              l.data === st.data &&
              l.images === st.images &&
              l.collapse === collapse &&
              l.annotations === marks.annotations &&
              l.find === marks.find &&
              l.from === st.reveal.from &&
              l.to === st.reveal.to &&
              l.pass === pass
            ) {
              return l.set;
            }
            const breaks = visibleBreaks(state, breaksFor(state.doc, st.data.breaks));
            const budget: FormatBudget = { left: MAX_FORMAT_WORK };
            const set = buildPmdDecorations(
              state.doc,
              st.reveal,
              st.data,
              breaks,
              st.images,
              marks,
              budget,
            );
            last = {
              doc: state.doc,
              data: st.data,
              images: st.images,
              collapse,
              annotations: marks.annotations,
              find: marks.find,
              from: st.reveal.from,
              to: st.reveal.to,
              pass,
              deferred: budget.deferred === true,
              set,
            };
            return set;
          },
          handleDOMEvents: {
            mousedown(view) {
              if (holds(view)) hold(view);
              return false;
            },
            compositionstart(view) {
              if (holds(view)) view.dispatch(view.state.tr.setMeta(pmdViewKey, { ime: true }));
              return false;
            },
            compositionend(view) {
              if (pmdViewKey.getState(view.state)?.ime)
                queueMicrotask(() => {
                  if (!view.isDestroyed)
                    view.dispatch(view.state.tr.setMeta(pmdViewKey, { ime: false }));
                });
              return false;
            },
            // A composition cut short by focus leaving may send no compositionend.
            blur(view) {
              if (pmdViewKey.getState(view.state)?.ime)
                view.dispatch(view.state.tr.setMeta(pmdViewKey, { ime: false }));
              return false;
            },
          },
        },
      }),
    ];
  },
});
