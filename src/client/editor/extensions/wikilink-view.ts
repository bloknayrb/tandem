import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import type { WikilinkSpan } from "../../../shared/wikilink";
import { readSelectionNow } from "../read-selection-now";
import { annotationPluginKey } from "./annotation";
import { updateChangedBlocks } from "./changed-blocks";
import { findReplaceKey } from "./find-replace";
import { pmdViewKey } from "./pmd-view";
import { isMarkdown, wikilinkAt, wikilinks } from "./wikilink-items";

/**
 * Draws a Markdown document's `[[links]]` as links.
 *
 * Decorations only, as `math-view.ts`: the document keeps the source as text,
 * so the save, comment offsets and what Claude reads do not change. The
 * brackets, and the note's name where other words stand for it, have no size
 * until the caret is in the link. The reveal is `pmd-view.ts`'s state, which
 * exists for every document.
 */
export interface WikilinkViewOptions {
  getFormat: () => string | undefined;
  /** Follow a link to the note it names. */
  onFollow: (target: string) => void;
  /** Follow an ordinary link, for the same keys. */
  openHref: (href: string) => void;
}

const wikilinkViewKey = new PluginKey<DecorationSet | null>("wikilinkView");

/** Every link from `from` to `to`, drawn. */
function collect(doc: PmNode, from: number, to: number): Decoration[] {
  return wikilinks(doc)
    .filter((l) => l.from >= from && l.to <= to)
    .flatMap((l) => [
      Decoration.inline(l.from, l.shownFrom, HIDDEN),
      Decoration.inline(l.shownFrom, l.shownTo, {
        class: "wikilink",
        role: "link",
        title: l.target,
        "data-wikilink": l.target,
        "data-testid": "wikilink",
      }),
      Decoration.inline(l.shownTo, l.to, HIDDEN),
    ]);
}
const HIDDEN = { class: "wikilink-hide", "aria-hidden": "true" };

/** The links that show their source instead: the one the caret is in, and any that would hide what the user was sent to. */
function shownAsSource(state: EditorState, editable: boolean): WikilinkSpan[] {
  const spots: { from: number; to: number }[] = [];
  const fr = findReplaceKey.getState(state);
  const match = fr?.matches[fr.activeIndex];
  if (match) spots.push(match);
  const comments = annotationPluginKey.getState(state);
  if (comments instanceof DecorationSet) {
    spots.push(...comments.find(undefined, undefined, (spec) => spec.active));
  }
  const hides = (l: WikilinkSpan, { from, to }: { from: number; to: number }) =>
    from < l.to && to > l.from && (to <= l.shownFrom || from >= l.shownTo);
  const reveal = pmdViewKey.getState(state)?.reveal ?? state.selection;
  // A document that can't be edited has no use for the source.
  const inside = editable ? wikilinkAt(state.doc, reveal) : undefined;
  if (spots.length === 0) return inside ? [inside] : [];
  return wikilinks(state.doc).filter((l) => l === inside || spots.some((s) => hides(l, s)));
}

/** `drawn` with these links as their source. */
function withSource(doc: PmNode, drawn: DecorationSet, links: WikilinkSpan[]): DecorationSet {
  let set = drawn;
  for (const l of links) {
    // `find` also gives the edges of a link right beside it.
    const own = set.find(l.from, l.to).filter((d) => d.from >= l.from && d.to <= l.to);
    set = set.remove(own).add(doc, [
      Decoration.inline(l.from, l.to, {
        class: "wikilink wikilink-source",
        title: l.target,
        "data-wikilink": l.target,
      }),
    ]);
  }
  return set;
}

/** A press on a link, kept until its click: by then the press has moved the caret. */
interface Press {
  target: string;
  /** It showed as a link, not as its source. */
  drawn: boolean;
  x: number;
  y: number;
  doc: PmNode;
  /** Where the caret was, when nothing was selected. */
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
    const active = () => isMarkdown(options.getFormat());
    const build = (doc: PmNode) => DecorationSet.create(doc, collect(doc, 0, doc.content.size));
    let last: { drawn: DecorationSet; links: WikilinkSpan[]; set: DecorationSet } | null = null;
    return [
      // The links as drawn; which of them show their source is settled at each paint.
      new Plugin<DecorationSet | null>({
        key: wikilinkViewKey,
        drawsSource: (state: EditorState) => active() && wikilinks(state.doc).length > 0,
        state: {
          init: (_config, state) => (active() ? build(state.doc) : null),
          apply: (tr, old) => {
            if (!active()) return null;
            if (!old) return build(tr.doc);
            return tr.docChanged ? updateChangedBlocks(tr, old, collect) : old;
          },
        },
        props: {
          decorations(state) {
            const drawn = wikilinkViewKey.getState(state);
            if (!drawn || !active()) return null;
            const links = shownAsSource(state, editor.isEditable);
            const same =
              last?.drawn === drawn &&
              last.links.length === links.length &&
              links.every((l, i) => l === last?.links[i]);
            if (!last || !same) last = { drawn, links, set: withSource(state.doc, drawn, links) };
            return last.set;
          },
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
                caret:
                  selection instanceof TextSelection && selection.empty ? selection.from : null,
              });
              return false;
            },
          },
        },
      }),
    ];
  },
});
