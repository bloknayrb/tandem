import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Mapping } from "@tiptap/pm/transform";
import { Decoration } from "@tiptap/pm/view";
import { type CalloutItem, callouts, isTitled } from "./callout-items";
import { cameFromSync } from "./came-from-sync";
import { hiddenEnds } from "./hidden-ends";
import { isMarkdown } from "./wikilink-items";

/**
 * Draws a Markdown document's callouts (`> [!warning] Title`) as boxes with an icon and
 * a title. The `[!warning]` is hidden until the caret is at it (`hidden-ends.ts`);
 * the box, the icon and the title stay as they are then, so nothing moves.
 *
 * The icon and the kind's name belong to one character each, the brackets: a comment
 * or a search match splits what is drawn over more, and each part would have its own.
 */
const icon = (c: CalloutItem) => Decoration.inline(c.from, c.from + 1, { class: "callout-icon" });

function drawn(c: CalloutItem): Decoration[] {
  const box = {
    class: "callout",
    "data-callout": c.look,
    role: "note",
    "aria-label": c.name,
  };
  const name = { class: "callout-name", "data-callout-name": c.name };
  return [
    Decoration.node(c.quoteFrom, c.quoteTo, box),
    icon(c),
    isTitled(c)
      ? Decoration.inline(c.to, c.titleTo, { class: "callout-title" })
      : Decoration.inline(c.bracket, c.bracket + 1, name),
  ];
}

const source = (c: CalloutItem): Decoration[] => [
  icon(c),
  Decoration.inline(c.from, c.to, { class: "callout-source" }),
];

/** The start of the callout the caret is in, once the user has typed there. */
const typedInKey = new PluginKey<number | null>("calloutTypedIn");

const inFirstParagraph = (doc: PmNode, pos: number) =>
  callouts(doc).find((c) => pos >= c.from && pos <= c.paragraphTo);

const isOwnEdit = (tr: Transaction) => tr.docChanged && !cameFromSync(tr);

function typedIn(tr: Transaction, before: number | null): number | null {
  const at = inFirstParagraph(tr.doc, tr.selection.from)?.from ?? null;
  const isSame = before !== null && tr.mapping.map(before, -1) === at;
  return isOwnEdit(tr) || isSame ? at : null;
}

/**
 * Takes out the spaces and the line break that the user typed after a bare `[!note]` and
 * then left there. A file can hold neither at a line's end but as `&#x20;` or a
 * backslash, and with that after the bracket the box is an ordinary quote in Obsidian.
 */
function tidyLeftMarker(
  trs: readonly Transaction[],
  before: EditorState,
  after: EditorState,
): Transaction | null {
  if (trs.some(cameFromSync)) return null;
  const typed = trs.some(isOwnEdit)
    ? inFirstParagraph(before.doc, before.selection.from)?.from
    : typedInKey.getState(before);
  if (typed == null) return null;
  const from = new Mapping(trs.flatMap((tr) => tr.mapping.maps)).map(typed, -1);
  const left = callouts(after.doc).find((c) => c.from === from);
  if (!left || isTitled(left)) return null;
  const { selection, doc } = after;
  const isOutside = selection.to < left.from || selection.from > left.paragraphTo;
  if (!isOutside && selection.from <= left.titleTo) return null;
  const rest = doc.textBetween(left.bracket + 1, left.paragraphTo, null, "\n");
  // With the caret on the line below, a line break is in use.
  const junk = (isOutside && /^[+-]?(\s+)$/.exec(rest)) || /^[+-]?([^\S\n]+)/.exec(rest);
  if (!junk) return null;
  const to = left.bracket + 1 + junk[0].length;
  return after.tr.delete(to - junk[1].length, to);
}

export const CalloutViewExtension = Extension.create<{ getFormat: () => string | undefined }>({
  name: "calloutView",
  addOptions() {
    return { getFormat: () => undefined };
  },
  addProseMirrorPlugins() {
    const { editor, options } = this;
    const active = () => isMarkdown(options.getFormat());
    return [
      hiddenEnds({
        name: "calloutView",
        active,
        editable: () => editor.isEditable,
        spans: callouts,
        drawn,
        source,
      }),
      new Plugin<number | null>({
        key: typedInKey,
        state: { init: () => null, apply: typedIn },
        appendTransaction: (trs, before, after) =>
          active() && editor.isEditable ? tidyLeftMarker(trs, before, after) : null,
      }),
    ];
  },
});
