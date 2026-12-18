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
  readMarker,
  scanRawRun,
} from "../../../shared/pmd/view";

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
}

export const pmdViewKey = new PluginKey<ViewState>("pmdView");

/** Directive names that get a look of their own; any other name is drawn generically. */
const KNOWN_BOXES = new Set(["note", "figure", "contents", "quote"]);

/** Inline directive content holding markup is shown as source, not half-drawn. */
const MARKUP = /[*_`\\&<[!]/;

const markerCache = new WeakMap<PmNode, Marker | null>();

function markerOf(node: PmNode): Marker | null {
  if (node.type.name !== "paragraph" || !node.attrs.markdownHtml) return null;
  const cached = markerCache.get(node);
  if (cached !== undefined) return cached;
  const m = readMarker(node.textContent);
  markerCache.set(node, m);
  return m;
}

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
function decorateChildren(parent: PmNode, start: number, r: Reveal, out: Decoration[]): void {
  const kids: { node: PmNode; pos: number }[] = [];
  parent.forEach((node, offset) => kids.push({ node, pos: start + offset }));
  const markers = kids.map((k) => markerOf(k.node));
  if (!markers.some((m) => m !== null)) return;
  const paired = pairMarkers(markers);
  kids.forEach(({ node, pos }, i) => {
    const m = markers[i];
    const p = paired[i];
    const end = pos + node.nodeSize;
    const inner = p.inside[p.inside.length - 1];
    if (m && p.paired) {
      const shown = touches(r, pos, end);
      if (m.kind === "close") {
        out.push(
          Decoration.node(pos, end, {
            class: `pmd-marker pmd-close${shown ? " pmd-reveal" : ""}${closerBox(paired, markers, i)}`,
          }),
        );
        return;
      }
      const leafCls = m.kind === "leaf" ? (m.name === "page-break" ? " pmd-page-break" : " pmd-leaf") : "";
      const boxCls = m.kind === "open" ? ` pmd-open ${boxClass(m.name)}` : "";
      out.push(
        Decoration.node(pos, end, {
          class: `pmd-marker${boxCls}${leafCls}${shown ? " pmd-reveal" : ""}`,
          ...(m.lang ? { lang: m.lang } : {}),
        }),
      );
      if (!shown) {
        // Text starts one past the paragraph's opening position.
        const t = pos + 1;
        hide(t, t + m.nameAt.from, out);
        if (m.attrs) hide(t + m.nameAt.to, t + m.attrs.to, out);
      }
      return;
    }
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

function decoratePart(part: RawPart, base: number, text: string, r: Reveal, out: Decoration[]): void {
  const from = base + part.at.from;
  const to = base + part.at.to;
  if (touches(r, from, to)) {
    out.push(Decoration.inline(from, to, { class: "pmd-source" }));
    return;
  }
  if (part.kind === "image") {
    const alt = text.slice(part.alt.from, part.alt.to);
    hide(from, to, out);
    out.push(widget(from, () => token("pmd-image", alt || "Image", { role: "img", "aria-label": alt || "Image" }), `img:${alt}`));
    return;
  }
  if (part.kind === "attrs") return;
  const content = part.content ? text.slice(part.content.from, part.content.to) : null;
  if (part.name === "page" && part.of) {
    hide(from, to, out);
    const of = part.of;
    out.push(
      widget(
        from,
        () =>
          token("pmd-page-ref", "p. –", {
            "data-pmd-of": of,
            title: "Page numbers need page layout",
            "aria-label": `Page of ${of}`,
          }),
        `page:${of}`,
      ),
    );
    return;
  }
  if (part.name === "field" || part.name === "check" || part.name === "choice") {
    hide(from, to, out);
    const name = part.name;
    const label = part.fieldName ?? "";
    out.push(
      widget(
        from,
        () => token(`pmd-field pmd-field-${name}`, "", { "aria-label": `Form field ${label}`, "data-pmd-field": label }),
        `${name}:${label}:${part.value ?? ""}`,
      ),
    );
    return;
  }
  if (content === null || content === "" || MARKUP.test(content)) {
    if (content === null || content === "") {
      hide(from, to, out);
      const name = part.name;
      out.push(widget(from, () => token("pmd-token", name, { title: `${name} directive` }), `tok:${name}`));
    }
    // Content with markup in it stays as source rather than drawn half-parsed.
    return;
  }
  const cf = base + (part.content?.from ?? 0);
  const ct = base + (part.content?.to ?? 0);
  hide(from, cf, out);
  hide(ct, to, out);
  const cls =
    part.name === "mark" ? "pmd-mark" : part.name === "span" ? "pmd-span" : "pmd-unknown";
  out.push(
    Decoration.inline(cf, ct, {
      class: `pmd-content ${cls}`,
      ...(part.lang ? { lang: part.lang } : {}),
      ...(cls === "pmd-unknown" ? { title: part.name } : {}),
    }),
  );
}

function decorateTextblock(block: PmNode, pos: number, r: Reveal, out: Decoration[]): void {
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
      if (touches(r, from, to)) return;
      hide(from, to, out);
      if (attrs.kind === "attrs" && attrs.id) {
        const id = attrs.id;
        out.push(Decoration.widget(to, () => token("pmd-id-tag", `#${id}`), { side: 1, ignoreSelection: true, marks: [], key: `id:${id}` }));
      }
      return;
    }
    for (const part of scanRawRun(run.text)) decoratePart(part, run.from, run.text, r, out);
  });
  if (block.type.name === "paragraph") softBreaks(block, start, out);
}

/** A soft line end draws as a space, as LAYOUT 6.1 joins the lines; the text keeps its `\n`. */
function softBreaks(block: PmNode, start: number, out: Decoration[]): void {
  block.forEach((child, offset) => {
    if (!child.isText || child.marks.some((mk) => mk.type.name === "code" || mk.type.name === RAW_MARKDOWN_MARK)) return;
    const s = child.text ?? "";
    for (let i = s.indexOf("\n"); i !== -1; i = s.indexOf("\n", i + 1)) {
      out.push(Decoration.inline(start + offset + i, start + offset + i + 1, { class: "pmd-soft" }));
    }
  });
}

// -- Plugin -------------------------------------------------------------------

export function buildPmdDecorations(doc: PmNode, reveal: Reveal): DecorationSet {
  const out: Decoration[] = [];
  decorateChildren(doc, 0, reveal, out);
  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      decorateTextblock(node, pos, reveal, out);
      return false;
    }
    if (node.childCount > 0 && node.firstChild?.isBlock) decorateChildren(node, pos + 1, reveal, out);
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
          init: (_, state) => ({ reveal: selectionReveal(state), held: false }),
          apply: (tr, prev, _old, state) => {
            const meta = tr.getMeta(pmdViewKey) as { held: boolean } | undefined;
            const held = meta ? meta.held : prev.held;
            // Only the local selection reveals: a remote step never moves it.
            if (held) return { reveal: prev.reveal, held };
            return { reveal: selectionReveal(state), held };
          },
        },
        props: {
          decorations(state) {
            if (!isPmd()) return null;
            const st = pmdViewKey.getState(state);
            return st ? buildPmdDecorations(state.doc, st.reveal) : null;
          },
          handleDOMEvents: {
            mousedown(view) {
              if (isPmd()) view.dispatch(view.state.tr.setMeta(pmdViewKey, { held: true }));
              const release = () => {
                window.removeEventListener("mouseup", release, true);
                if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(pmdViewKey, { held: false }));
              };
              if (isPmd()) window.addEventListener("mouseup", release, true);
              return false;
            },
            compositionstart(view) {
              if (isPmd()) view.dispatch(view.state.tr.setMeta(pmdViewKey, { held: true }));
              return false;
            },
            compositionend(view) {
              if (isPmd()) queueMicrotask(() => {
                if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(pmdViewKey, { held: false }));
              });
              return false;
            },
          },
        },
      }),
    ];
  },
});
