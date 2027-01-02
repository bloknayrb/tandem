import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { Decoration, type EditorView } from "@tiptap/pm/view";
import type { WikilinkSpan } from "../../../shared/wikilink";
import { readSelectionNow } from "../read-selection-now";
import { hiddenEnds } from "./hidden-ends";
import { isMarkdown, wikilinkAt, wikilinks } from "./wikilink-items";

/**
 * Draws a Markdown document's `[[links]]` as links: without the brackets, and
 * without the note's name where other words stand for it (`hidden-ends.ts`).
 */
export interface WikilinkViewOptions {
  getFormat: () => string | undefined;
  /** Follow a link to the note it names. */
  onFollow: (target: string) => void;
  /** Follow an ordinary link, for the same keys. */
  openHref: (href: string) => void;
}

/** A link as it is drawn, and as its source. */
function drawn(l: WikilinkSpan): Decoration[] {
  return [
    Decoration.inline(l.shownFrom, l.shownTo, {
      class: "wikilink",
      role: "link",
      title: l.target,
      "data-wikilink": l.target,
      "data-testid": "wikilink",
    }),
  ];
}
function source(l: WikilinkSpan): Decoration[] {
  return [
    Decoration.inline(l.from, l.to, {
      class: "wikilink wikilink-source",
      title: l.target,
      "data-wikilink": l.target,
    }),
  ];
}

/** A press on a link, kept until its click: by then the press has moved the caret. */
interface Press {
  target: string;
  /** It showed as a link, not as its source. */
  drawn: boolean;
  x: number;
  y: number;
  doc: PmNode;
  /** Where the caret was, or the moving end of what was selected. */
  caret: number | null;
}
const presses = new WeakMap<EditorView, Press>();

/** How far a press may move and still be a click, as ProseMirror has it. */
const CLICK_SLOP = 4;

/**
 * The note to go to for a click in the editor, or null when it was no click on a
 * link. One that shows its source takes the caret, unless Ctrl or ⌘ is held. The
 * caret goes back to where it was: following a link is not editing it.
 */
export function wikilinkClicked(view: EditorView, e: MouseEvent): string | null {
  const press = presses.get(view);
  presses.delete(view);
  if (!press || e.button !== 0 || e.shiftKey) return null;
  if (!press.drawn && !e.ctrlKey && !e.metaKey) return null;
  if (Math.abs(e.clientX - press.x) > CLICK_SLOP || Math.abs(e.clientY - press.y) > CLICK_SLOP) {
    return null;
  }
  readSelectionNow(view);
  const { state } = view;
  if (press.caret !== null && state.doc === press.doc) {
    const caret = TextSelection.create(state.doc, press.caret); // selection-ok: collapsed caret, put back
    view.dispatch(state.tr.setSelection(caret)); // selection-ok: collapsed caret, put back
  }
  return press.target;
}

export const WikilinkViewExtension = Extension.create<WikilinkViewOptions>({
  name: "wikilinkView",

  addOptions() {
    return { getFormat: () => undefined, onFollow: () => {}, openHref: () => {} };
  },

  addKeyboardShortcuts() {
    return {
      // As in Obsidian. An ordinary link had no keys at all.
      "Alt-Enter": ({ editor }) => {
        // The caret may have moved by a key the editor has yet to hear of.
        readSelectionNow(editor.view);
        const { selection, doc } = editor.state;
        const link = isMarkdown(this.options.getFormat()) ? wikilinkAt(doc, selection) : undefined;
        if (link) {
          this.options.onFollow(link.target);
          return true;
        }
        const { href } = editor.isActive("link") ? editor.getAttributes("link") : {};
        if (typeof href !== "string" || href === "") return false;
        this.options.openHref(href);
        return true;
      },
    };
  },

  addProseMirrorPlugins() {
    const { editor, options } = this;
    return [
      hiddenEnds({
        name: "wikilinkView",
        active: () => isMarkdown(options.getFormat()),
        editable: () => editor.isEditable,
        spans: wikilinks,
        drawn,
        source,
        props: {
          handleDOMEvents: {
            mousedown(view, e) {
              presses.delete(view);
              const el = e.target instanceof Element ? e.target.closest("[data-wikilink]") : null;
              const target = el?.getAttribute("data-wikilink");
              if (!el || !target) return false;
              const { doc, selection } = view.state;
              presses.set(view, {
                target,
                drawn: !el.classList.contains("wikilink-source"),
                x: e.clientX,
                y: e.clientY,
                doc,
                caret: selection instanceof TextSelection ? selection.head : null,
              });
              return false;
            },
          },
        },
      }),
    ];
  },
});
