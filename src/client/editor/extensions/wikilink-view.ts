import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import type { WikilinkSpan } from "../../../shared/wikilink";
import { readSelectionNow } from "../read-selection-now";
import { annotationPluginKey } from "./annotation";
import { findReplaceKey } from "./find-replace";
import { pmdViewKey } from "./pmd-view";
import { isMarkdown, showsWikilinks, wikilinks } from "./wikilink-items";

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

const wikilinkViewKey = new PluginKey("wikilinkView");

/** What a build reads, compared to tell whether the last one still stands. */
function inputsOf(state: EditorState, editable: boolean) {
  const reveal = pmdViewKey.getState(state)?.reveal ?? state.selection;
  // A document that can't be edited has no use for the source.
  const inside = editable
    ? wikilinks(state.doc).find((l) => reveal.from >= l.from && reveal.to <= l.to)
    : undefined;
  const fr = findReplaceKey.getState(state);
  const ann = annotationPluginKey.getState(state);
  return {
    doc: state.doc,
    inside,
    match: fr?.matches[fr.activeIndex],
    comments: ann instanceof DecorationSet ? ann : undefined,
  };
}
type Inputs = ReturnType<typeof inputsOf>;

/** Whether the match in hand, or the comment that is open, would be out of sight in `l`. */
function holdsSpot(l: WikilinkSpan, { match, comments }: Inputs): boolean {
  const unseen = (from: number, to: number) =>
    from < l.to && to > l.from && (to <= l.shownFrom || from >= l.shownTo);
  if (match && match.from < l.to && match.to > l.from) {
    if (match.from < l.shownFrom || match.to > l.shownTo) return true;
  }
  return !!comments?.find(l.from, l.to).some((d) => {
    // Not in its types: `attrs` is what `Decoration.inline` was given.
    const { attrs } = (d as unknown as { type: { attrs?: Record<string, string> } }).type;
    return !!attrs?.class?.includes("tandem-annotation-active") && unseen(d.from, d.to);
  });
}

function build(inputs: Inputs): DecorationSet {
  const out: Decoration[] = [];
  for (const l of wikilinks(inputs.doc)) {
    const source = l === inputs.inside || holdsSpot(l, inputs);
    if (source) {
      out.push(
        Decoration.inline(l.from, l.to, {
          class: "wikilink wikilink-source",
          title: l.target,
          "data-wikilink": l.target,
        }),
      );
      continue;
    }
    for (const [from, to] of [
      [l.from, l.shownFrom],
      [l.shownTo, l.to],
    ]) {
      out.push(Decoration.inline(from, to, { class: "wikilink-hide", "aria-hidden": "true" }));
    }
    out.push(
      Decoration.inline(l.shownFrom, l.shownTo, {
        class: "wikilink",
        role: "link",
        title: l.target,
        "data-wikilink": l.target,
        "data-testid": "wikilink",
      }),
    );
  }
  return out.length > 0 ? DecorationSet.create(inputs.doc, out) : DecorationSet.empty;
}

/** A press on a link, kept until its click: by then the press has moved the caret, and drawn the link anew. */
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
        const { selection, doc } = editor.state;
        const link = isMarkdown(this.options.getFormat())
          ? wikilinks(doc).find((l) => selection.from >= l.from && selection.to <= l.to)
          : undefined;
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
    let last: { inputs: Inputs; set: DecorationSet } | null = null;
    return [
      new Plugin({
        key: wikilinkViewKey,
        props: {
          decorations(state) {
            if (!showsWikilinks(options.getFormat(), state)) return null;
            const inputs = inputsOf(state, editor.isEditable);
            const old = last?.inputs;
            if (last && old && Object.entries(inputs).every(([k, v]) => old[k as "doc"] === v)) {
              return last.set;
            }
            last = { inputs, set: build(inputs) };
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
