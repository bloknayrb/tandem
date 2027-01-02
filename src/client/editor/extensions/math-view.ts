import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { formatHasMath } from "../../../shared/math/scan";
import { redrawPlugin } from "../read-selection-now";
import { drawMath, type Katex, loadKatex, type MathDrawing } from "../utils/math-render";
import { annotationPluginKey } from "./annotation";
import { authorshipPluginKey } from "./authorship";
import { findReplaceKey } from "./find-replace";
import { type MathItem, mathItems } from "./math-items";
import { laterBuild } from "./pmd-table";
import { pmdViewKey } from "./pmd-view";

/**
 * Draws a Markdown document's formulas over their source.
 *
 * Decorations only, like `pmd-view.ts`: the document keeps the LaTeX as text,
 * so the save, comment offsets and what Claude reads do not change. The
 * formula the caret (or a selection wholly inside it) is in shows its source;
 * a block also keeps its drawing under the source while it is edited. The
 * reveal, held while the mouse button is down or an IME composes, is
 * `pmd-view.ts`'s state, which exists for every document.
 *
 * The source under a drawing has no size but stays laid out (`.math-hide`),
 * never `display: none`: comment cards and scrolling ask where a position is
 * on screen, and hidden text has no answer.
 */
export interface MathViewOptions {
  getFormat: () => string | undefined;
}

export const mathViewKey = new PluginKey("mathView");

/** Time one build may spend on formulas not drawn before; the rest follow in the next. */
const BUILD_MS = 40;

/** How long after KaTeX failed to load a change to the document may ask for it again. */
const RETRY_MS = 10_000;

type Attrs = Record<string, string>;

/** The attributes other plugins put on the text under a drawing: comments and authorship. */
function coverAttrs(sets: readonly DecorationSet[], from: number, to: number): Attrs[] {
  return sets.flatMap((set) =>
    set
      .find(from, to)
      // prosemirror-view types neither of these: `inline` leaves out the whole-block
      // decorations, `attrs` is what `Decoration.inline` was given.
      .map((d) => d as unknown as Decoration & { inline: boolean; type: { attrs: Attrs } })
      .filter((d) => d.inline && d.from < to && d.to > from)
      .map((d) => d.type.attrs),
  );
}

/** A press puts the caret in the source, which then shows. */
function placeCaret(view: EditorView, pos: number | undefined, item: MathItem): void {
  if (pos === undefined || view.isDestroyed) return;
  const $pos = view.state.doc.resolve(pos);
  const at = Math.min(pos + (item.to - item.from), $pos.end());
  const caret = TextSelection.create(view.state.doc, at); // selection-ok: collapsed caret, user press
  view.focus();
  view.dispatch(view.state.tr.setSelection(caret)); // selection-ok: a collapsed caret, on the user's press
}

function drawnWidget(item: MathItem, el: HTMLElement, covers: Attrs[]): Decoration {
  const make = (view: EditorView, getPos: () => number | undefined): HTMLElement => {
    let node = el.cloneNode(true) as HTMLElement;
    // Each comment keeps its own wrapper: a click looks at all of them (Editor.svelte).
    for (const attrs of covers) {
      const wrap = document.createElement("span");
      for (const [k, v] of Object.entries(attrs)) {
        // The desktop app's content policy refuses a style set as an attribute.
        if (k === "style") wrap.style.cssText = v;
        else wrap.setAttribute(k, v);
      }
      wrap.append(node);
      node = wrap;
    }
    const root = document.createElement("span");
    root.className = item.display ? "math-drawn math-display" : "math-drawn";
    root.dataset.testid = "math-drawn";
    root.contentEditable = "false";
    root.append(node);
    root.addEventListener("click", (e) => {
      if (e.button !== 0 || e.shiftKey || root.closest("a[href]")) return;
      // A drag that started or ended here made a selection: leave it.
      if (!view.state.selection.empty) return;
      const { doc } = view.state;
      const pos = getPos();
      // After the click has reached the editor: this removes the drawing, and
      // the comment under it is found by walking up from the click's target.
      // An edit that lands in between moves the drawing, or removes it with its place.
      setTimeout(() => placeCaret(view, view.state.doc === doc ? pos : getPos(), item), 0);
    });
    return root;
  };
  return Decoration.widget(item.from, make, {
    side: -1,
    ignoreSelection: true,
    marks: item.marks,
    key: `math:${item.display}:${item.block !== undefined}:${item.to - item.from}:${JSON.stringify(covers)}:${item.source}`,
  });
}

/**
 * Under a block's source while it is edited: the drawing, or what is wrong with it.
 * After the block, not in it: a box behind the last line hides a line just opened
 * with Enter, and the End key lands behind the box.
 */
function previewWidget(item: MathItem, drawing: MathDrawing): Decoration {
  const make = (): HTMLElement => {
    const root = document.createElement("div");
    root.dataset.testid = "math-preview";
    root.contentEditable = "false";
    if ("el" in drawing) {
      root.className = "math-preview math-display";
      root.append(drawing.el.cloneNode(true));
    } else {
      root.className = "math-preview math-problem";
      root.textContent = drawing.error;
    }
    return root;
  };
  return Decoration.widget(item.to + 1, make, {
    side: -1,
    ignoreSelection: true,
    marks: [],
    key: `math-preview:${"el" in drawing}:${item.source}`,
  });
}

/** Decorates one formula; `drawing` is null while there is none to show yet. */
function decorate(
  item: MathItem,
  shown: boolean,
  drawing: MathDrawing | null,
  covers: readonly DecorationSet[],
  out: Decoration[],
): void {
  const inline = (attrs: Attrs) => out.push(Decoration.inline(item.from, item.to, attrs));
  const node = (cls: string) => {
    if (item.block !== undefined)
      out.push(Decoration.node(item.block, item.to + 1, { class: cls }));
  };
  if (shown || (drawing && "error" in drawing)) {
    if (item.block !== undefined) {
      node(shown ? "math-editing" : "math-error");
      if (drawing) out.push(previewWidget(item, drawing));
    } else if (shown) inline({ class: "math-source" });
    else if (drawing && "error" in drawing)
      inline({ class: "math-source math-error", title: drawing.error });
  } else if (drawing) {
    node("math-block-drawn");
    out.push(drawnWidget(item, drawing.el, coverAttrs(covers, item.from, item.to)));
    const hide = item.source.includes("\n") ? "math-hide math-hide-lines" : "math-hide";
    inline({ class: hide, "aria-hidden": "true" });
  }
}

export function buildMathDecorations(
  doc: PmNode,
  isShown: (item: MathItem) => boolean,
  /** The drawing, or null when this build has no time left for a new one. */
  draw: (item: MathItem) => MathDrawing | null,
  covers: readonly DecorationSet[] = [],
): DecorationSet {
  const out: Decoration[] = [];
  for (const item of mathItems(doc)) {
    const shown = isShown(item);
    if (item.source.trim() !== "") {
      // A formula in a line is not drawn while its source shows; a block is, under it.
      const needed = !shown || item.block !== undefined;
      decorate(item, shown, needed ? draw(item) : null, covers, out);
    } else if (item.block !== undefined && !shown) {
      out.push(Decoration.node(item.block, item.to + 1, { class: "math-empty" }));
    }
  }
  return out.length > 0 ? DecorationSet.create(doc, out) : DecorationSet.empty;
}

/** Drawings by source, kept while the document holds them. */
class DrawingCache {
  #known = new Map<string, MathDrawing>();
  #used = new Set<string>();
  #deadline = 0;
  deferred = false;

  start(): void {
    this.#used.clear();
    this.deferred = false;
    this.#deadline = performance.now() + BUILD_MS;
  }

  draw(katex: Katex, item: MathItem): MathDrawing | null {
    const key = `${item.display}:${item.source}`;
    this.#used.add(key);
    const known = this.#known.get(key);
    if (known) return known;
    if (performance.now() > this.#deadline) {
      this.deferred = true;
      return null;
    }
    const drawing = drawMath(katex, item.source, item.display);
    this.#known.set(key, drawing);
    return drawing;
  }

  /** Each keystroke in a formula leaves a drawing behind: drop them once they add up. */
  finish(): void {
    if (this.deferred || this.#known.size <= this.#used.size + 20) return;
    for (const key of this.#known.keys()) if (!this.#used.has(key)) this.#known.delete(key);
  }
}

/** What a build reads, compared to tell whether the last one still stands. */
function inputsOf(state: EditorState, reveal: { from: number; to: number }, pass: number) {
  const inside = mathItems(state.doc).find((it) => reveal.from >= it.from && reveal.to <= it.to);
  const ann = annotationPluginKey.getState(state);
  const auth = authorshipPluginKey.getState(state)?.decorations;
  const fr = findReplaceKey.getState(state);
  return {
    doc: state.doc,
    inside: inside ?? null,
    match: fr?.matches[fr.activeIndex] ?? null,
    ann: ann instanceof DecorationSet ? ann : null,
    auth: auth instanceof DecorationSet ? auth : null,
    pass,
  };
}

export const MathViewExtension = Extension.create<MathViewOptions>({
  name: "mathView",

  addOptions() {
    return { getFormat: () => undefined };
  },

  addProseMirrorPlugins() {
    const active = () => formatHasMath(this.options.getFormat());
    const cache = new DrawingCache();
    let katex: Katex | null = null;
    let askFrom = 0;
    let pass = 0;
    let last: { inputs: ReturnType<typeof inputsOf>; set: DecorationSet } | null = null;
    const buildAgain = laterBuild(mathViewKey, () => pass++);

    const load = (view: EditorView) => {
      if (Date.now() < askFrom || !active() || mathItems(view.state.doc).length === 0) return;
      askFrom = Number.POSITIVE_INFINITY;
      loadKatex()
        .then((k) => {
          katex = k;
          pass++;
          redrawPlugin(view, mathViewKey, {});
        })
        // The source stays on screen, which is what the file holds.
        .catch((err: unknown) => {
          askFrom = Date.now() + RETRY_MS;
          console.warn("[math] could not load KaTeX", err);
        });
    };

    return [
      new Plugin({
        key: mathViewKey,
        drawsSource: (state: EditorState) => active() && mathItems(state.doc).length > 0,
        view: (v) => {
          load(v);
          return {
            update: (view) => {
              load(view);
              buildAgain(view, active() && cache.deferred);
            },
          };
        },
        props: {
          decorations(state) {
            if (!katex || !active()) return null;
            const reveal = pmdViewKey.getState(state)?.reveal ?? state.selection;
            const inputs = inputsOf(state, reveal, pass);
            const old = last?.inputs;
            if (last && old && Object.entries(inputs).every(([k, v]) => old[k as "doc"] === v)) {
              return last.set;
            }
            const k = katex;
            const { inside, match } = inputs;
            cache.start();
            const set = buildMathDecorations(
              state.doc,
              (it) => it === inside || (!!match && match.from < it.to && match.to > it.from),
              (it) => cache.draw(k, it),
              [inputs.auth, inputs.ann].filter((s) => s !== null),
            );
            cache.finish();
            last = { inputs, set };
            return set;
          },
        },
      }),
    ];
  },
});
