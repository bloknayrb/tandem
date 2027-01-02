import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { type DiagramDesk, diagrams as windowDiagrams } from "../diagram/diagrams";
import type { DrawnDiagram, DrawRequest } from "../diagram/draw-diagram";
import { type Look, readLook, watchLook } from "../diagram/look";
import { type Drawing, drawnSource, type SourceDrawer, type SourceItem } from "./drawn-source";
import { isMarkdown } from "./wikilink-items";

/**
 * Draws a Markdown document's ```` ```mermaid ```` blocks over their source
 * (`drawn-source.ts`). Drawing takes a while and happens elsewhere (`diagrams.ts`),
 * so a block keeps the picture it last showed until the new one is there: typing,
 * an AI's edit and a change of theme would each make the page jump otherwise.
 */
export interface MermaidViewOptions {
  getFormat: () => string | undefined;
  diagrams: { open(onDrawn: () => void): DiagramDesk };
}

const mermaidViewKey = new PluginKey("mermaidView");

const docCache = new WeakMap<PmNode, readonly SourceItem[]>();

/** Every diagram's source in `doc`, in order. */
export function mermaidItems(doc: PmNode): readonly SourceItem[] {
  const cached = docCache.get(doc);
  if (cached) return cached;
  const items: SourceItem[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (node.type.name === "codeBlock" && /^mermaid$/i.test(node.attrs.language ?? "")) {
      const from = pos + 1;
      const to = from + node.content.size;
      items.push({ from, to, source: node.textContent, block: pos, marks: [] });
    }
    return false;
  });
  docCache.set(doc, items);
  return items;
}

/** What a screen reader is told the picture is; the source under it stays readable. */
function altOf(source: string): string {
  const title = /^\s*(?:accTitle\s*:|title(?:\s*:|\s+(?![-=.~<&|])))\s*(\S.*)$/m.exec(source)?.[1];
  return title ? `Diagram: ${title}` : "Diagram";
}

/** An image, never the SVG in the page: there it could run scripts and reach the page's own. */
function imageOf(drawn: DrawnDiagram, source: string): HTMLImageElement {
  const el = document.createElement("img");
  el.className = "diagram-picture";
  el.alt = altOf(source);
  // Its height is known before it has loaded, so nothing under it moves.
  el.width = Math.ceil(drawn.width);
  el.height = Math.ceil(drawn.height);
  el.style.setProperty("--diagram-width", `${Math.ceil(drawn.width)}px`);
  // A drag from a picture would move the text that is selected elsewhere.
  el.draggable = false;
  if (drawn.paper) {
    el.classList.add("diagram-paper");
    el.style.backgroundColor = drawn.paper;
  }
  el.src = drawn.src;
  return el;
}

/** Under a diagram's source while it is edited. */
function diagramPreviewBox(): HTMLElement {
  const box = document.createElement("div");
  box.className = "diagram-drawn";
  box.dataset.testid = "mermaid-preview";
  return box;
}

/** One editor's drawer. */
class MermaidDrawer implements SourceDrawer<SourceItem> {
  readonly active: () => boolean;
  readonly #open: (onDrawn: () => void) => DiagramDesk;
  #desk: DiagramDesk | null = null;
  #look: Look | null = null;
  #wants: DrawRequest[] = [];
  readonly blocks = { previewBox: diagramPreviewBox, emptyClass: "mermaid-empty" };
  readonly hideSource = false;
  readonly items = mermaidItems;

  constructor(active: () => boolean, open: (onDrawn: () => void) => DiagramDesk) {
    this.active = active;
    this.#open = open;
  }

  /** Not while nothing can be drawn: an old picture would hide what the file now says. */
  get keepLast(): boolean {
    return !this.#desk?.down();
  }

  ready(): boolean {
    return this.#desk !== null;
  }

  start(): void {
    this.#wants = [];
  }

  draw({ source }: SourceItem): Drawing | null {
    const request = { source, ...(this.#look ??= readLook()) };
    const result = this.#desk?.known(request);
    if (!result) this.#wants.push(request);
    if (!result || "error" in result) return result ?? null;
    // Made when it is shown, not kept: a loaded picture takes far more memory than its text.
    return { picture: { of: result, make: () => imageOf(result, source) } };
  }

  finish(): void {
    this.#desk?.want(this.#wants);
  }

  box(): HTMLElement {
    const box = document.createElement("span");
    box.className = "diagram-drawn";
    box.dataset.testid = "mermaid-drawn";
    return box;
  }

  attach(view: EditorView, redraw: () => void) {
    const desk = this.#open(redraw);
    this.#desk = desk;
    const stopWatching = watchLook(() => {
      const look = readLook();
      if (look.dark === this.#look?.dark && look.background === this.#look.background) return;
      this.#look = look;
      redraw();
    });
    // The first build came before the desk was open.
    if (this.active() && mermaidItems(view.state.doc).length > 0) redraw();
    return {
      destroy: () => {
        stopWatching();
        desk.close();
        this.#desk = null;
      },
    };
  }
}

export const MermaidViewExtension = Extension.create<MermaidViewOptions>({
  name: "mermaidView",

  addOptions() {
    return { getFormat: () => undefined, diagrams: windowDiagrams };
  },

  addProseMirrorPlugins() {
    const { getFormat, diagrams } = this.options;
    const drawer = new MermaidDrawer(
      () => isMarkdown(getFormat()),
      (onDrawn) => diagrams.open(onDrawn),
    );
    return [drawnSource(mermaidViewKey, drawer)];
  },
});
