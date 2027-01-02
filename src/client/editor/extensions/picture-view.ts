import { Extension, type NodeViewRenderer } from "@tiptap/core";
import Image from "@tiptap/extension-image";
import type { Node as PmNode } from "@tiptap/pm/model";
import { PluginKey } from "@tiptap/pm/state";
import type { Decoration, EditorView } from "@tiptap/pm/view";
import { crossBasename } from "../../../shared/cross-basename";
import type { PictureAnswer, PictureRefusal } from "../../../shared/note-pictures";
import { bytesOf, DataPictures, isDataPicture } from "../pictures/data-pictures";
import { knownPicture, NotePictures } from "../pictures/note-pictures";
import { fetchPicture, PictureShelf } from "../pictures/picture-shelf";
import { type DrawnNode, drawnSource, type Picture, type SourceDrawer } from "./drawn-source";
import { pictureInputRule } from "./picture-input";
import {
  type PictureItem,
  pictureItems,
  picturesInside,
  readWords,
  targetOf,
  type Words,
} from "./picture-items";
import { isMarkdown } from "./wikilink-items";

/**
 * Shows the pictures a Markdown document names, from the user's own folder: over
 * their source where they are text (`drawn-source.ts`), and in the picture node's
 * own view. One that can't be shown says which and why, in its place.
 *
 * No address from the document ever becomes an image's own: that would ask
 * Tandem's server for it, or the web. The server finds the file
 * (`pictures/note-pictures.ts`), and its bytes are shown from memory. One that is
 * in its own address is held to the same limits, in every kind of document.
 */
export interface PictureViewOptions {
  getFormat: () => string | undefined;
  documentId: string;
}

type Why = PictureRefusal | "web" | "elsewhere";

const WHY: Record<Why, string> = {
  missing: "picture not found",
  cut: "picture not found, in a folder too large to search all of",
  outside: "picture outside this document's folder",
  hidden: "picture in a hidden folder",
  format: "not a PNG, JPEG, GIF, or WebP picture",
  unreadable: "picture can't be read",
  "too-large": "picture too large to show",
  "no-folder": "save this document to show its pictures",
  later: "picture not loaded yet",
  changed: "picture not loaded yet",
  "too-many": "picture not shown, as this document has too many",
  web: "picture on the web, not loaded",
  elsewhere: "picture not shown in this kind of document",
};

/** What stands where a picture can't, or doesn't yet. */
function noteOf(name: string, why?: Why): HTMLElement {
  const note = document.createElement("span");
  note.className = "picture-note";
  note.dataset.testid = "picture-note";
  note.textContent = [name, why && WHY[why]].filter(Boolean).join(": ");
  return note;
}

const MAX_SHOWN_HEIGHT = 4_000;

/**
 * Nothing to see, of the picture's size. A table gives a column less than what is in
 * it only for something a browser can scale, which an empty image is not yet.
 */
function sizerOf(width: number, height: number): SVGElement {
  const sizer = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [name, value] of Object.entries({ width, height })) {
    sizer.setAttribute(name, String(value));
  }
  sizer.setAttribute("viewBox", `0 0 ${width} ${height}`);
  sizer.setAttribute("aria-hidden", "true");
  return sizer;
}

/** The box a picture stands in, of its size from the start, so nothing moves when it has loaded. */
function boxOf(
  img: HTMLImageElement,
  { w, h }: { w: number; h: number },
  words: Words,
): HTMLElement {
  const box = document.createElement("span");
  box.className = "note-picture";
  const width = words.w ?? w;
  const height = words.h ?? (width * h) / w;
  const fit = Math.min(1, MAX_SHOWN_HEIGHT / height);
  const shown = [Math.max(1, width * fit), Math.max(1, height * fit)];
  box.style.setProperty("--picture-width", `${shown[0]}px`);
  box.style.aspectRatio = `${width} / ${height}`;
  img.alt = words.alt;
  // A drag from a picture in a line would move the text that is selected elsewhere.
  img.draggable = false;
  box.append(img, sizerOf(shown[0], shown[1]));
  return box;
}

const nameOf = (target: PictureItem["target"]) =>
  typeof target === "string" ? "" : crossBasename(target.text);

const WEB = { reason: "web" } as const;

class PictureDrawer implements SourceDrawer<PictureItem> {
  readonly inlineClass = "picture-source";
  // The picture's own words say it better.
  readonly hideSource = true;
  readonly #isMarkdown: () => boolean;
  readonly #documentId: string;
  readonly #inside = new DataPictures();
  #pictures: NotePictures | null = null;
  #shelf: PictureShelf | null = null;
  #redraw = () => {};
  #wasAttached = false;
  #made = new WeakMap<object, Map<string, Picture>>();

  constructor(isMarkdown: () => boolean, documentId: string) {
    this.#isMarkdown = isMarkdown;
    this.#documentId = documentId;
  }

  active(): boolean {
    return true;
  }

  ready(): boolean {
    return true;
  }

  items(doc: PmNode): readonly PictureItem[] {
    return this.#isMarkdown() ? pictureItems(doc) : picturesInside(doc);
  }

  draw(item: PictureItem): { picture: Picture } | null {
    const answer = this.#answer(item);
    // Until it is known, the source stays as the file has it.
    return answer ? { picture: this.#picture(answer, item) } : null;
  }

  #answer({ target, source }: PictureItem): PictureAnswer | typeof WEB | undefined {
    if (target === "web") return WEB;
    return target === "inside" ? this.#inside.of(source) : knownPicture(this.#documentId, target);
  }

  /** The same one for as long as it shows the same. */
  #picture(answer: PictureAnswer | typeof WEB, { target, alt, w, h }: PictureItem): Picture {
    const words = { alt: alt || nameOf(target), w, h };
    const key = JSON.stringify(words);
    const made = this.#made.get(answer) ?? new Map<string, Picture>();
    this.#made.set(answer, made);
    const known = made.get(key);
    if (known) return known;
    const make = () => {
      if ("reason" in answer) return noteOf(words.alt, answer.reason);
      return boxOf(this.#images().image(answer), answer, words);
    };
    const picture = { of: {}, make };
    made.set(key, picture);
    return picture;
  }

  /** Made by the first picture, which the editor draws before {@link attach}. */
  #images(): PictureShelf {
    this.#shelf ??= new PictureShelf(
      async (found, signal) =>
        isDataPicture(found) ? bytesOf(found) : fetchPicture(this.#documentId, found, signal),
      (found, why) => {
        if (!isDataPicture(found)) return this.#pictures?.refuse(found, why);
        this.#inside.refuse(found, why);
        this.#redraw();
      },
    );
    return this.#shelf;
  }

  box(): HTMLElement {
    const box = document.createElement("span");
    box.className = "picture-drawn";
    box.dataset.testid = "picture-drawn";
    return box;
  }

  attach(view: EditorView, redraw: () => void) {
    const pictures = new NotePictures(this.#documentId, redraw, () => {
      if (this.#isMarkdown() !== wasMarkdown) redraw();
      want();
    });
    const shelf = this.#images();
    shelf.open(view.dom.closest('[data-testid="editor-scroll-container"]'));
    this.#pictures = pictures;
    this.#redraw = redraw;
    // What was drawn belongs to a shelf that is closed: another plugin came or went.
    if (this.#wasAttached) redraw();
    this.#wasAttached = true;
    let doc: PmNode | null = null;
    // A document becomes Markdown, or stops being, when it is saved under another name.
    let wasMarkdown = false;
    const want = () => {
      const isNow = this.#isMarkdown();
      if (isNow === wasMarkdown && (!isNow || view.state.doc === doc)) return;
      doc = view.state.doc;
      wasMarkdown = isNow;
      const targets = isNow ? pictureItems(doc).map((it) => it.target) : [];
      pictures.want(targets.filter((t) => typeof t !== "string"));
    };
    want();
    const onFocus = () => pictures.onFocus();
    window.addEventListener("focus", onFocus);
    return {
      update: want,
      destroy: () => {
        window.removeEventListener("focus", onFocus);
        pictures.close();
        shelf.close();
        this.#pictures = null;
        this.#shelf = null;
        this.#made = new WeakMap();
      },
    };
  }
}

export const PictureViewExtension = Extension.create<PictureViewOptions>({
  name: "pictureView",

  addOptions() {
    return { getFormat: () => undefined, documentId: "" };
  },

  addProseMirrorPlugins() {
    const { getFormat, documentId } = this.options;
    const drawer = new PictureDrawer(() => isMarkdown(getFormat()), documentId);
    return [drawnSource(new PluginKey("pictureView"), drawer)];
  },
});

/** What the plugin above says a picture node shows; undefined where it says nothing of it. */
const drawnIn = (decorations: readonly Decoration[]): Picture | null | undefined =>
  decorations.map((d) => d.spec as DrawnNode).find((spec) => "drawn" in spec)?.drawn;

function contentOf(node: PmNode, drawn: Picture | null | undefined): HTMLElement {
  if (drawn) return drawn.make();
  const target = targetOf(String(node.attrs.src ?? ""));
  const name = readWords(String(node.attrs.alt ?? "")).alt || nameOf(target);
  if (drawn === null) return noteOf(name);
  return noteOf(name, target === "web" ? "web" : "elsewhere");
}

const pictureNode: NodeViewRenderer = ({ node, decorations }) => {
  const dom = document.createElement("div");
  dom.className = "picture-block";
  dom.dataset.testid = "picture-block";
  let shown: { node: PmNode; drawn: Picture | null | undefined } | null = null;
  const show = (now: PmNode, decos: readonly Decoration[]) => {
    const drawn = drawnIn(decos);
    if (shown && shown.drawn === drawn && shown.node.sameMarkup(now)) return;
    shown = { node: now, drawn };
    const title = String(now.attrs.title ?? "");
    if (title) dom.title = title;
    else dom.removeAttribute("title");
    dom.replaceChildren(contentOf(now, drawn));
  };
  show(node, decorations as readonly Decoration[]);
  return {
    dom,
    update(next, decos) {
      if (next.type !== node.type) return false;
      show(next, decos as readonly Decoration[]);
      return true;
    },
  };
};

/** The picture node. Its HTML, which a copy takes along, stays Tiptap's. */
export const NoteImage = Image.extend({
  addNodeView: () => pictureNode,
  addInputRules() {
    return [pictureInputRule(this.type)];
  },
}).configure({ allowBase64: true });
