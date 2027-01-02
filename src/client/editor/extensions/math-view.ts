import { Extension } from "@tiptap/core";
import { PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { formatHasMath } from "../../../shared/math/scan";
import { logClientWarning } from "../../utils/client-log";
import { drawMath, type Katex, loadKatex } from "../utils/math-render";
import { type Drawing, drawnSource } from "./drawn-source";
import { type MathItem, mathItems } from "./math-items";

/**
 * Draws a Markdown document's formulas over their source (`drawn-source.ts`).
 */
export interface MathViewOptions {
  getFormat: () => string | undefined;
}

export const mathViewKey = new PluginKey("mathView");

/** Time one build may spend on formulas not drawn before; the rest follow in the next. */
const BUILD_MS = 40;

/** How long after KaTeX failed to load a change to the document may ask for it again. */
const RETRY_MS = 10_000;

/** Drawings by source, kept while the document holds them. */
class DrawingCache {
  #known = new Map<string, Drawing>();
  #used = new Set<string>();
  #deadline = 0;
  deferred = false;

  start(): void {
    this.#used.clear();
    this.deferred = false;
    this.#deadline = performance.now() + BUILD_MS;
  }

  draw(katex: Katex, item: MathItem): Drawing | null {
    const key = `${item.display}:${item.source}`;
    this.#used.add(key);
    const known = this.#known.get(key);
    if (known) return known;
    if (performance.now() > this.#deadline) {
      this.deferred = true;
      return null;
    }
    const drawn = drawMath(katex, item.source, item.display);
    const drawing: Drawing =
      "el" in drawn
        ? { picture: { of: drawn.el, make: () => drawn.el.cloneNode(true) as HTMLElement } }
        : drawn;
    this.#known.set(key, drawing);
    return drawing;
  }

  /** Each keystroke in a formula leaves a drawing behind: drop them once they add up. */
  finish(): void {
    if (this.deferred || this.#known.size <= this.#used.size + 20) return;
    for (const key of this.#known.keys()) if (!this.#used.has(key)) this.#known.delete(key);
  }
}

function mathBox(item: MathItem): HTMLElement {
  const box = document.createElement("span");
  box.className = item.display ? "math-drawn math-display" : "math-drawn";
  box.dataset.testid = "math-drawn";
  return box;
}

function mathPreviewBox(): HTMLElement {
  const box = document.createElement("div");
  box.className = "math-display";
  box.dataset.testid = "math-preview";
  return box;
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

    const load = (view: EditorView, redraw: () => void) => {
      if (Date.now() < askFrom || !active() || mathItems(view.state.doc).length === 0) return;
      askFrom = Number.POSITIVE_INFINITY;
      loadKatex()
        .then((k) => {
          katex = k;
          redraw();
        })
        // The source stays on screen, which is what the file holds.
        .catch((err: unknown) => {
          askFrom = Date.now() + RETRY_MS;
          logClientWarning("math", "could not load KaTeX", err);
        });
    };

    return [
      drawnSource<MathItem>(mathViewKey, {
        active,
        ready: () => katex !== null,
        items: mathItems,
        start: () => cache.start(),
        finish: () => cache.finish(),
        draw: (item) => (katex ? cache.draw(katex, item) : null),
        get deferred() {
          return cache.deferred;
        },
        box: mathBox,
        blocks: { previewBox: mathPreviewBox, emptyClass: "math-empty" },
        inlineClass: "math-source",
        // KaTeX's MathML says it better.
        hideSource: true,
        attach: (view, redraw) => {
          load(view, redraw);
          return { update: () => load(view, redraw) };
        },
      }),
    ];
  },
});
