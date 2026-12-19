import { TextSelection } from "@tiptap/pm/state";
import { Decoration, type EditorView } from "@tiptap/pm/view";
import type { ImageLookup, ImageState } from "../../utils/pmd-assets";

/**
 * The widgets `pmd-view.ts` draws in place of hidden source: the shared
 * widget and token builders, and a `.pmd`'s images (pmd-render PR C).
 */

export function widget(
  pos: number,
  make: (view: EditorView, getPos: () => number | undefined) => HTMLElement,
  key: string,
): Decoration {
  return Decoration.widget(pos, make, { side: -1, ignoreSelection: true, marks: [], key });
}

export function token(cls: string, text: string, attrs: Record<string, string> = {}): HTMLElement {
  const el = document.createElement("span");
  el.className = cls;
  el.contentEditable = "false";
  el.textContent = text;
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

/**
 * A checked image asset drawn at its own size (CSS caps the width); the box is
 * reserved before it loads. A press on it puts the caret at the start of its
 * source, which then shows to edit: an image is not text the browser can place
 * a caret in.
 *
 * The widget's root is a wrapper span, so a swap inside it is a change ProseMirror
 * ignores (a mutation inside a widget), never one it reads as typed text.
 */
function imageEl(
  img: Extract<ImageState, { state: "url" }>,
  alt: string,
  onBroken: () => void,
  view: EditorView,
  getPos: () => number | undefined,
): HTMLElement {
  const wrap = document.createElement("span");
  wrap.className = "pmd-image-wrap";
  wrap.contentEditable = "false";
  const el = document.createElement("img");
  // A body the browser can't decode (the server checks the structure, not the pixels)
  // shows the description, never a broken-image icon, and the store keeps it
  // failed so a redraw draws the description too.
  el.addEventListener("error", () => {
    el.replaceWith(token("pmd-image", alt, { role: "img", "aria-label": alt }));
    onBroken();
  });
  el.addEventListener("mousedown", (e) => {
    // Shift extends a selection: ProseMirror's own handling does that.
    if (e.button !== 0 || e.shiftKey) return;
    const pos = getPos();
    if (pos === undefined || view.isDestroyed) return;
    e.preventDefault();
    view.focus();
    const caret = TextSelection.create(view.state.doc, pos); // selection-ok: collapsed caret, user press
    view.dispatch(view.state.tr.setSelection(caret)); // selection-ok: a collapsed caret, on the user's press
  });
  el.className = "pmd-image-img";
  el.draggable = false;
  // Never empty: an empty alt hides the image from a screen reader, which read its token.
  el.alt = alt;
  el.width = img.w;
  el.height = img.h;
  el.src = img.url;
  wrap.append(el);
  return wrap;
}

/**
 * An image: the asset itself once the store has it, else its alternative text
 * (while it loads, and for good when it is not a drawable asset of the file).
 * The key holds the state, so the widget is redrawn when the image arrives,
 * and the occurrence, so two of the same asset are two widgets.
 */
export function imageDecoration(
  from: number,
  alt: string,
  assetId: string | undefined,
  occurrence: number,
  images: ImageLookup,
): Decoration {
  const label = alt || "Image";
  const img = assetId ? images.get(assetId) : undefined;
  if (assetId && img?.state === "url") {
    return widget(
      from,
      (view, getPos) => imageEl(img, label, () => images.broken(assetId, img.url), view, getPos),
      `img:${img.url}:${occurrence}:${alt}`,
    );
  }
  const state = img?.state ?? "none";
  const cls = state === "pending" ? "pmd-image pmd-image-pending" : "pmd-image";
  return widget(
    from,
    () => token(cls, label, { role: "img", "aria-label": label }),
    `img:${state}:${alt}`,
  );
}
