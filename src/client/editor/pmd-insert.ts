/**
 * What the Insert menu and the slash menu put into a `.pmd`: a page break, a
 * box, a figure, a form field, a page highlight. Each is source, in the shape
 * the reader gives the editor (`pmd-view.ts`): a marker line is a paragraph
 * with `markdownHtml`, an inline construct a run with the `rawMarkdown` mark.
 * Typed, the same characters would be saved escaped, as text.
 *
 * Each `…Tr` is one transaction, or null where the construct can't go; a box
 * takes two.
 */
import { Fragment, type Node as PmNode, type ResolvedPos } from "@tiptap/pm/model";
import { type EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { RAW_MARKDOWN_MARK } from "../../shared/constants";
import { formatAttrValue } from "../../shared/pmd/attrs";
import { escapeText } from "../../shared/pmd/escape";
import { readHeadingAttrs, scanRawRun } from "../../shared/pmd/view";
import { isRaw } from "./extensions/markdown-html";
import { pairsOf } from "./extensions/pmd-pairs";
import { answeredNames } from "./extensions/pmd-view";
import { pmdPageEditKey } from "./pmd-page-edit/state";
import { freeName, isRun, type Named, namesIn, namesInRun } from "./utils/pmd-names";

/** Editing on the laid-out pages (ADR-063) is not tried with these yet. */
export const offOnPages = (state: EditorState): string | null =>
  pmdPageEditKey.getState(state) ? "Not while you edit on the pages" : null;

const canInsert = (state: EditorState): boolean => offOnPages(state) === null;

const caretAt = (tr: Transaction, pos: number): Transaction =>
  tr.setSelection(TextSelection.near(tr.doc.resolve(pos))).scrollIntoView(); // selection-ok: a caret, on the user's insert

const marker = (state: EditorState, source: string): PmNode =>
  state.schema.nodes.paragraph.create({ markdownHtml: true }, state.schema.text(source));

/** Where a block's own text ends: before a heading's `{#id}` and the space in front of it. */
function textEnd(block: PmNode): number {
  const { lastChild } = block;
  const size = block.content.size;
  if (block.type.name !== "heading" || !lastChild || !isRun(lastChild)) return size;
  if (!readHeadingAttrs(lastChild.text ?? "")) return size;
  const before = block.textBetween(0, size - lastChild.nodeSize, undefined, "\ufffc");
  return before.trimEnd().length;
}

/** An ordinary line of the document itself: not source, code, or part of a list, quote, or table. */
function ownLine($pos: ResolvedPos): boolean {
  return (
    $pos.depth === 1 &&
    $pos.parent.isTextblock &&
    !$pos.parent.type.spec.code &&
    !isRaw($pos.parent)
  );
}

/** Whether `$pos` is inside an inline construct. Two side by side are one text node, with a place between them. */
function inConstruct($pos: ResolvedPos): boolean {
  const { nodeAfter, textOffset } = $pos;
  if (textOffset === 0 || !nodeAfter || !isRun(nodeAfter)) return false;
  const run = $pos.parent.child($pos.index()).text ?? "";
  return !scanRawRun(run).some((p) => p.at.to === textOffset);
}

/** Whether a page break can go where the caret is. */
export const canBreakPage = (state: EditorState): boolean =>
  canInsert(state) && state.selection.$to.depth > 0;

/** Goes at the caret, as a page break does in a word processor; from inside a list, quote, table, or construct, after the block. */
export function pageBreakTr(state: EditorState): Transaction | null {
  const { $to } = state.selection;
  if (!canBreakPage(state)) return null;
  const leaf = marker(state, ":: page-break");
  const { tr } = state;
  const line = ownLine($to) && !inConstruct($to);
  if (line && $to.parentOffset === 0) {
    return caretAt(tr.insert($to.before(1), leaf), $to.pos + leaf.nodeSize);
  }
  if (line && $to.parent.type.name === "paragraph" && $to.parentOffset < $to.parent.content.size) {
    tr.split($to.pos);
    return caretAt(tr.insert($to.pos + 1, leaf), $to.pos + leaf.nodeSize + 2);
  }
  const at = $to.after(1);
  tr.insert(at, leaf);
  const next = state.doc.resolve(at).nodeAfter;
  const after = at + leaf.nodeSize;
  if (!next?.isTextblock || next.type.spec.code || isRaw(next)) {
    tr.insert(after, state.schema.nodes.paragraph.create());
  }
  return caretAt(tr, after + 1);
}

/** The blocks a box would go around: those the selection is in, whole. Null where that is half of another box. */
function boxSpan(state: EditorState): { from: number; to: number } | null {
  const { $from, $to } = state.selection;
  if (!canInsert(state)) return null;
  const first = $from.index(0);
  // A selection to the very start of a block takes none of it.
  const none = $to.depth === 0 || $to.pos === $to.before(1) + $to.depth;
  const last = Math.max(first, none ? $to.index(0) - 1 : $to.index(0));
  const inside = state.doc.children.slice(first, last + 1);
  if (inside.length === 0 || !pairsOf(inside).balanced) return null;
  return { from: $from.posAtIndex(first, 0), to: $from.posAtIndex(last + 1, 0) };
}

export const canBox = (state: EditorState): boolean => boxSpan(state) !== null;

/**
 * Puts a box around them: `::: name` … `:::`. The closing line goes in first,
 * in a dispatch of its own. With both at once a lone paragraph between them
 * would be written anew, and every comment on it would lose its place
 * (`pmd-pairs.ts`).
 */
export function insertBox(view: EditorView, name: "note" | "figure"): void {
  const span = boxSpan(view.state);
  if (!span) return;
  const { doc, schema, tr } = view.state;
  // With nothing after the box there would be no line to go on writing on.
  const rest = span.to === doc.content.size ? [schema.nodes.paragraph.create()] : [];
  view.dispatch(tr.insert(span.to, [marker(view.state, ":::"), ...rest]));
  const opener = marker(view.state, `::: ${name}`);
  view.dispatch(view.state.tr.insert(span.from, opener).scrollIntoView());
}

/** Whether an inline construct can go at `$pos`: in text, and not in the middle of another one. */
function inText($pos: ResolvedPos): boolean {
  const { parent } = $pos;
  if (!parent.isTextblock || parent.type.spec.code || isRaw(parent)) return false;
  return !inConstruct($pos) && !$pos.marks().some((m) => m.type.spec.code);
}

export const canInsertField = (state: EditorState): boolean =>
  canInsert(state) && inText(state.selection.$to);

type Piece = { raw: string } | { text: string };

/** Every name a new field can't have: the document's, and those with an answer in or kept from the form section. */
function usedNames(state: EditorState, all: readonly Named[]): Set<string> {
  return new Set([
    ...all.filter((n) => n.kind !== "id").map((n) => n.name),
    ...answeredNames(state),
  ]);
}

/** The group a new option joins: the last one in the caret's block, or in the block just before it. */
function groupNear($pos: ResolvedPos): string | undefined {
  const before = $pos.depth > 0 ? $pos.node(-1).maybeChild($pos.index(-1) - 1) : null;
  for (const block of [$pos.parent, before]) {
    if (!block?.isTextblock || isRaw(block)) continue;
    const found: string[] = [];
    block.forEach((n) => {
      if (!isRun(n)) return;
      for (const x of namesInRun(n.text ?? "")) if (x.kind === "choice") found.push(x.name);
    });
    if (found.length > 0) return found.at(-1);
  }
  return undefined;
}

function choicePieces(state: EditorState): Piece[] {
  const all = namesIn(state.doc);
  const near = groupNear(state.selection.$to);
  const name = near ?? freeName("choice-1", usedNames(state, all));
  const values = new Set(
    all.filter((n) => n.kind === "choice" && n.name === name).map((n) => n.value),
  );
  const count = near === undefined ? 2 : 1;
  const out: Piece[] = [];
  for (let i = 0; i < count; i++) {
    const value = freeName(`option-${values.size + 1}`, values);
    values.add(value);
    const label = ` ${value.replace("option-", "Option ")}`;
    out.push(
      { raw: `:choice{name=${formatAttrValue(name)} value=${value}}` },
      { text: i < count - 1 ? `${label} ` : label },
    );
  }
  return out;
}

const named = (state: EditorState, kind: "field" | "check"): Piece => ({
  raw: `:${kind}{name=${freeName(`${kind}-1`, usedNames(state, namesIn(state.doc)))}}`,
});

const PIECES = {
  field: (state: EditorState): Piece[] => [named(state, "field")],
  check: (state: EditorState): Piece[] => [named(state, "check"), { text: " " }],
  choice: choicePieces,
};

/** The reader sees no construct right after one of these. */
const GLUES = /[A-Za-z0-9:]$/;

/** The character at `offset` in a textblock, or "" where there is none. */
const charAt = (block: PmNode, offset: number): string =>
  offset < 0 || offset >= block.content.size
    ? ""
    : block.textBetween(offset, offset + 1, undefined, "\ufffc");

/** A form field at the caret, with a name of its own. */
export function fieldTr(state: EditorState, kind: keyof typeof PIECES): Transaction | null {
  if (!canInsertField(state)) return null;
  const { $to } = state.selection;
  const { parent } = $to;
  const offset = Math.min($to.parentOffset, textEnd(parent));
  const pieces = PIECES[kind](state);
  if (GLUES.test(charAt(parent, offset - 1))) pieces.unshift({ text: " " });
  // A `{` right after a construct is its own, and a construct right after a label's last letter is text.
  const last = pieces[pieces.length - 1];
  const next = charAt(parent, offset);
  if (next === "{" || (next === ":" && "text" in last && GLUES.test(last.text))) {
    pieces.push({ text: " " });
  }
  const raw = state.schema.marks[RAW_MARKDOWN_MARK].create();
  const marks = raw.type.removeFromSet($to.marks());
  const content = Fragment.from(
    pieces.map((p) =>
      "raw" in p ? state.schema.text(p.raw, [raw]) : state.schema.text(p.text, marks),
    ),
  );
  const at = $to.start() + offset;
  return caretAt(state.tr.insert(at, content), at + content.size);
}

/** A line in the middle of a selection that could start a block: in a mark its escape would be lost. */
const STARTS_BLOCK = /\n\s*(?:[#>+\-*=:`~<|_{&\\]|\d+[.)])/;

/**
 * Why the selected text can't be highlighted on the page, or null when it can.
 * `annotated` says whether a comment, note, or highlight of Tandem's covers
 * part of a range: the words are written anew, which would take them off it.
 */
export function noHighlightReason(
  state: EditorState,
  annotated: (from: number, to: number) => boolean,
): string | null {
  const { $from, $to, empty } = state.selection;
  const off = offOnPages(state);
  if (off) return off;
  if (empty) return "Select some text first";
  if ($from.parent !== $to.parent || !inText($from) || !inText($to)) {
    return "Select text within one paragraph";
  }
  let plain = $to.parentOffset <= textEnd($from.parent);
  state.doc.nodesBetween($from.pos, $to.pos, (n) => {
    if (n.isInline && (!n.isText || n.marks.length > 0)) plain = false;
  });
  if (!plain) return "Select text with no formatting in it";
  if (STARTS_BLOCK.test(state.doc.textBetween($from.pos, $to.pos)))
    return "Select text on one line";
  const before = charAt($from.parent, $from.parentOffset - 1);
  if (GLUES.test(before) || charAt($to.parent, $to.parentOffset) === "{")
    return "Select whole words";
  return annotated($from.pos, $to.pos) ? "This text has a comment or a mark on it" : null;
}

/** `:mark[text]` in the place of the selected text. */
export function highlightTr(
  state: EditorState,
  annotated: (from: number, to: number) => boolean,
): Transaction | null {
  if (noHighlightReason(state, annotated)) return null;
  const { from, to, $from } = state.selection;
  const inTable = ["tableCell", "tableHeader"].includes($from.node(-1).type.name);
  const text = escapeText(state.doc.textBetween(from, to), { inTable });
  const raw = state.schema.marks[RAW_MARKDOWN_MARK].create();
  const marked = state.schema.text(`:mark[${text}]`, [raw]);
  // The caret goes after it: a selection left on it would be typed over, mark and all.
  return caretAt(state.tr.replaceWith(from, to, marked), from + marked.nodeSize);
}
