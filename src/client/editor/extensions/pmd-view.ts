import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { RAW_MARKDOWN_MARK } from "../../../shared/constants";
import {
  type Marker,
  pairMarkers,
  type RawPart,
  readHeadingAttrs,
  scanRawRun,
} from "../../../shared/pmd/view";
import { DEFAULT_BREAK_RULES, type PmdViewData } from "../../../shared/pmd/view-data";
import { findBreaks, markerOf } from "./pmd-breaks";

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
  held: boolean;
  /** The file's style breaks and form values, from `GET /api/pmd/view`. */
  data: PmdViewData;
}

/** A meta on a transaction: hold or release the reveal, or hand in the file's view data. */
export interface PmdViewMeta {
  held?: boolean;
  data?: PmdViewData;
}

export const EMPTY_VIEW_DATA: PmdViewData = { breaks: [...DEFAULT_BREAK_RULES], form: {} };

/** What one build reads besides the document. */
interface Ctx {
  r: Reveal;
  form: Record<string, string>;
  pageBreakOff: Set<number>;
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

function widget(pos: number, make: () => HTMLElement, key: string): Decoration {
  return Decoration.widget(pos, make, { side: -1, ignoreSelection: true, marks: [], key });
}

function token(cls: string, text: string, attrs: Record<string, string> = {}): HTMLElement {
  const el = document.createElement("span");
  el.className = cls;
  el.contentEditable = "false";
  el.textContent = text;
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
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

function imagePart(from: number, to: number, alt: string, out: Decoration[]): void {
  hide(from, to, out);
  const label = alt || "Image";
  out.push(
    widget(
      from,
      () => token("pmd-image", label, { role: "img", "aria-label": label }),
      `img:${alt}`,
    ),
  );
}

function pageRefPart(from: number, to: number, of: string, out: Decoration[]): void {
  hide(from, to, out);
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
  const filled = part.fieldName ? form[part.fieldName] : undefined;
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
  hide(from, to, out);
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
  out: Decoration[],
): void {
  const content = part.content ? text.slice(part.content.from, part.content.to) : "";
  if (content === "") {
    hide(from, to, out);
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
  if (touches(ctx.r, from, to)) {
    out.push(Decoration.inline(from, to, { class: "pmd-source" }));
    return;
  }
  if (part.kind === "image") imagePart(from, to, text.slice(part.alt.from, part.alt.to), out);
  else if (part.kind === "attrs") return;
  else if (part.name === "page" && part.of) pageRefPart(from, to, part.of, out);
  else if (FIELDS.has(part.name)) fieldPart(from, to, part, ctx, out);
  else contentPart(from, to, part, base, text, out);
}

function decorateTextblock(block: PmNode, pos: number, ctx: Ctx, out: Decoration[]): void {
  const { r } = ctx;
  if (block.attrs.markdownHtml || block.attrs.markdownRaw) return;
  const start = pos + 1;
  const runs = rawRuns(block, start);
  const isHeading = block.type.name === "heading";
  runs.forEach((run, k) => {
    const last = k === runs.length - 1 && run.from + run.text.length === pos + block.nodeSize - 1;
    const attrs = isHeading && last ? readHeadingAttrs(run.text) : null;
    if (attrs) {
      const from = run.from;
      const to = run.from + run.text.length;
      // A link to `#id` finds its heading by this (Editor.svelte); never a DOM `id`,
      // which a document could set to one of the app's own.
      if (attrs.kind === "attrs" && attrs.id) {
        out.push(Decoration.node(pos, pos + block.nodeSize, { "data-pmd-id": attrs.id }));
      }
      if (touches(r, from, to)) return;
      hide(from, to, out);
      if (attrs.kind === "attrs" && attrs.id) {
        const id = attrs.id;
        out.push(
          Decoration.widget(to, () => token("pmd-id-tag", `#${id}`), {
            side: 1,
            ignoreSelection: true,
            marks: [],
            key: `id:${id}`,
          }),
        );
      }
      return;
    }
    for (const part of scanRawRun(run.text)) decoratePart(part, run.from, run.text, ctx, out);
  });
  if (block.type.name === "paragraph") softBreaks(block, start, out);
}

/** A soft line end draws as a space, as LAYOUT 6.1 joins the lines; the text keeps its `\n`. */
function softBreaks(block: PmNode, start: number, out: Decoration[]): void {
  block.forEach((child, offset) => {
    if (
      !child.isText ||
      child.marks.some((mk) => mk.type.name === "code" || mk.type.name === RAW_MARKDOWN_MARK)
    )
      return;
    const s = child.text ?? "";
    for (let i = s.indexOf("\n"); i !== -1; i = s.indexOf("\n", i + 1)) {
      out.push(
        Decoration.inline(start + offset + i, start + offset + i + 1, { class: "pmd-soft" }),
      );
    }
  });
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
): DecorationSet {
  const out: Decoration[] = [];
  const breaks = findBreaks(doc, data.breaks);
  const ctx: Ctx = { r: reveal, form: data.form, pageBreakOff: breaks.pageBreakOff };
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

function selectionReveal(state: EditorState): Reveal {
  return { from: state.selection.from, to: state.selection.to };
}

export const PmdViewExtension = Extension.create<PmdViewOptions>({
  name: "pmdView",

  addOptions() {
    return { getFormat: () => undefined };
  },

  addProseMirrorPlugins() {
    const isPmd = () => this.options.getFormat() === "pmd";
    return [
      new Plugin<ViewState>({
        key: pmdViewKey,
        state: {
          init: (_, state) => ({
            reveal: selectionReveal(state),
            held: false,
            data: EMPTY_VIEW_DATA,
          }),
          apply: (tr, prev, _old, state) => {
            const meta = tr.getMeta(pmdViewKey) as PmdViewMeta | undefined;
            const held = meta?.held ?? prev.held;
            const data = meta?.data ?? prev.data;
            // Only the local selection reveals: a remote step never moves it.
            if (held) return { reveal: prev.reveal, held, data };
            return { reveal: selectionReveal(state), held, data };
          },
        },
        props: {
          decorations(state) {
            if (!isPmd()) return null;
            const st = pmdViewKey.getState(state);
            return st ? buildPmdDecorations(state.doc, st.reveal, st.data) : null;
          },
          handleDOMEvents: {
            mousedown(view) {
              if (isPmd()) view.dispatch(view.state.tr.setMeta(pmdViewKey, { held: true }));
              const release = () => {
                window.removeEventListener("mouseup", release, true);
                if (!view.isDestroyed)
                  view.dispatch(view.state.tr.setMeta(pmdViewKey, { held: false }));
              };
              if (isPmd()) window.addEventListener("mouseup", release, true);
              return false;
            },
            compositionstart(view) {
              if (isPmd()) view.dispatch(view.state.tr.setMeta(pmdViewKey, { held: true }));
              return false;
            },
            compositionend(view) {
              if (isPmd())
                queueMicrotask(() => {
                  if (!view.isDestroyed)
                    view.dispatch(view.state.tr.setMeta(pmdViewKey, { held: false }));
                });
              return false;
            },
          },
        },
      }),
    ];
  },
});
