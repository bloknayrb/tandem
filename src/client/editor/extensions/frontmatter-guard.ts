import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import {
  frontmatterEnd,
  isFrontmatterSource,
  repairFrontmatter,
  replacedFrontmatter,
  startsWithProperties,
} from "../../../shared/frontmatter";
import { redrawPlugin } from "../read-selection-now";
import { RAW_ATTRS } from "./markdown-html";

/**
 * An edit here leaves a file's front matter as front matter, or removes it whole.
 *
 * Front matter counts only as the very first thing in a file, between its two
 * fences. It is held as one raw paragraph (`markdownFrontmatter`), so a word
 * typed at either end of it, a line opened above it, or a heading or list made
 * of it used to be saved as is, and the note's tags, aliases and dates were
 * then ordinary text to every program that reads them.
 *
 * It REPAIRS after the edit rather than refusing it, because a refusal also
 * loses the rest of a change (bold on the whole note, Replace all) and leaves
 * keys that do nothing. In the same transaction round, so no other client and
 * no save sees the state between:
 *
 *  - text before the opening fence or after the closing one goes to a paragraph
 *    just below, and so do blocks that ended up above the front matter;
 *  - a block split in two (Enter) is one block again, with the line break kept;
 *  - a deleted fence comes back; a block turned into a heading, a list item, a
 *    quote or code goes back to what it was, and the rest of the change stays;
 *  - with all its text gone or typed over, the block is an ordinary paragraph.
 *
 * A remote change and an undo (both `ySync`) are never touched: they are in the
 * shared document already. Nor is a document that had no valid front matter.
 */

interface GuardState {
  /** The document's front matter when it was last valid, or null when it has none. */
  source: string | null;
  /** Where the text it opened with is now, or -1 once an edit deleted it. */
  at: number;
}

const NONE: GuardState = { source: null, at: -1 };
/** Inside the opening fence of a block that is the document's first. */
const IN_FENCE = 2;

const guardKey = new PluginKey<GuardState>("frontmatterGuard");

/** A textblock's text with each hard break as the newline it saves as. */
export function sourceText(node: PmNode): string {
  return node.textBetween(0, node.content.size, undefined, (leaf) =>
    leaf.type.name === "hardBreak" ? "\n" : "",
  );
}

const isMarked = (node: PmNode | null | undefined): node is PmNode =>
  !!node && node.type.name === "paragraph" && !!node.attrs.markdownFrontmatter;

/** The document's front matter block, when it is where front matter counts and reads as it. */
export function frontmatterBlock(doc: PmNode): { node: PmNode; text: string } | null {
  const node = doc.firstChild;
  if (!isMarked(node)) return null;
  const text = sourceText(node);
  return isFrontmatterSource(text) ? { node, text } : null;
}

interface Found {
  pos: number;
  node: PmNode;
}

/**
 * Where the front matter went: its marked paragraphs, or the block its text was
 * made into. That one is found by following the text (`at`), never by looking for
 * the same text, which a code block further down may show as an example.
 */
function findMoved(doc: PmNode, { source, at }: GuardState): Found[] {
  const marked: Found[] = [];
  doc.descendants((node, pos) => {
    if (isMarked(node)) marked.push({ pos, node });
    return !node.isTextblock;
  });
  if (marked.length > 0 || at < 0) return marked;
  const $at = doc.resolve(at);
  const converted = $at.parent.isTextblock && sourceText($at.parent) === source;
  return converted ? [{ pos: $at.before(), node: $at.parent }] : [];
}

/** The front matter as it was, with where its text went in `tr`; none once it is gone. */
function follow(tr: Transaction, value: GuardState, doc: PmNode): GuardState {
  const mapped = value.at < 0 ? null : tr.mapping.mapResult(value.at);
  const next = { source: value.source, at: !mapped || mapped.deletedAcross ? -1 : mapped.pos };
  return findMoved(doc, next).length > 0 ? next : NONE;
}

/** Deletes the textblock at `pos`, and every container that held nothing else. */
function deleteBlock(tr: Transaction, pos: number): void {
  const $in = tr.doc.resolve(pos + 1);
  let depth = $in.depth;
  while (depth > 1 && $in.node(depth - 1).childCount === 1) depth--;
  tr.delete($in.before(depth), $in.after(depth));
}

/** Makes the text of the block at `pos` read `source`, changing only what differs. */
export function setSource(tr: Transaction, pos: number, source: string): void {
  const text = sourceText(tr.doc.nodeAt(pos) as PmNode);
  let a = 0;
  while (a < text.length && a < source.length && text[a] === source[a]) a++;
  let b = 0;
  while (
    b < text.length - a &&
    b < source.length - a &&
    text[text.length - 1 - b] === source[source.length - 1 - b]
  ) {
    b++;
  }
  const from = pos + 1 + a;
  const to = pos + 1 + text.length - b;
  const insert = source.slice(a, source.length - b);
  if (insert) tr.insertText(insert, from, to);
  else if (to > from) tr.delete(from, to);
}

export const FRONTMATTER_ATTRS = { markdownRaw: true, markdownFrontmatter: true };

/** The transaction that puts the front matter right, or null when nothing is wrong. */
function repairStep(doc: PmNode, tr: Transaction, value: GuardState): Transaction | null {
  const { source } = value;
  if (source === null || frontmatterBlock(doc)) return null;
  const found = findMoved(doc, value);
  if (found.length === 0) return null; // removed whole
  const top = found.every(({ pos, node }) => isMarked(node) && doc.resolve(pos).depth === 0);
  if (!top) return putBackOnTop(tr, found, source);

  joinHalves(tr, found);
  const pos = found[0].pos;
  const block = tr.doc.nodeAt(pos) as PmNode;
  const text = sourceText(block);
  if (replacedFrontmatter(text, source)) {
    const attrs = { ...block.attrs };
    for (const k of RAW_ATTRS) attrs[k] = null;
    return tr.setNodeMarkup(pos, undefined, attrs);
  }
  if (!isFrontmatterSource(text)) mendSource(tr, pos, source);
  if (pos > 0) moveBelow(tr, pos);
  return tr;
}

/** Turned into something else, or wrapped: the raw block goes back on top. */
function putBackOnTop(tr: Transaction, found: Found[], source: string): Transaction {
  const { schema } = tr.doc.type;
  const text = sourceText(found[0].node);
  const caret = tr.selection.empty ? tr.selection.from - found[0].pos - 1 : -1;
  for (const { pos } of [...found].reverse()) deleteBlock(tr, pos);
  const keep = isFrontmatterSource(text) ? text : source;
  tr.insert(0, schema.nodes.paragraph.create(FRONTMATTER_ATTRS, schema.text(keep)));
  if (caret >= 0 && caret <= keep.length) select(tr, 1 + caret);
  return tr;
}

/** Joins the halves of a split, the last first, so each earlier position stays good. */
function joinHalves(tr: Transaction, found: Found[]): void {
  for (let i = found.length - 1; i > 0; i--) {
    const prev = found[i - 1];
    const end = prev.pos + prev.node.nodeSize;
    if (end === found[i].pos) tr.replaceWith(end - 1, end + 1, tr.doc.type.schema.text("\n"));
  }
}

/** Makes the block at `pos` valid, and puts text that is outside its fences below it. */
function mendSource(tr: Transaction, pos: number, source: string): void {
  const block = tr.doc.nodeAt(pos) as PmNode;
  const size = block.content.size;
  const caret = tr.selection.empty ? tr.selection.from - pos - 1 : -1;
  const fix = repairFrontmatter(sourceText(block), source);
  const strays: PmNode[] = [];
  let caretAt = -1; // from the end of the block
  let straySize = 0;
  for (const [from, to] of [
    [0, fix.before],
    [size - fix.after, size],
  ]) {
    if (from === to) continue;
    const stray = tr.doc.type.schema.nodes.paragraph.create(
      null,
      trimBreaks(block.content.cut(from, to)),
    );
    if (caret >= from && caret <= to) {
      caretAt = straySize + 1 + Math.min(caret - from, stray.content.size);
    }
    strays.push(stray);
    straySize += stray.nodeSize;
  }
  if (fix.after) tr.delete(pos + 1 + size - fix.after, pos + 1 + size);
  if (fix.before) tr.delete(pos + 1, pos + 1 + fix.before);
  const steps = tr.steps.length;
  const from = tr.selection.from;
  setSource(tr, pos, fix.source);
  const end = pos + (tr.doc.nodeAt(pos) as PmNode).nodeSize;
  if (strays.length > 0) tr.insert(end, strays);
  if (caretAt >= 0) select(tr, end + caretAt);
  // Before what was put back: typing above the closing fence goes on in its new line.
  else if (caret >= 0 && caret <= size) select(tr, tr.mapping.slice(steps).map(from, -1));
}

/** Moves the blocks above the front matter at `pos` to just below it. */
function moveBelow(tr: Transaction, pos: number): void {
  const caret = tr.selection.empty && tr.selection.from < pos ? tr.selection.from : -1;
  const above = tr.doc.slice(0, pos).content;
  tr.delete(0, pos);
  const below = (tr.doc.firstChild as PmNode).nodeSize;
  tr.insert(below, above);
  if (caret >= 0) select(tr, below + caret);
}

/** Inline content without the line break that only parted it from a fence. */
function trimBreaks(content: PmNode["content"]): PmNode["content"] {
  let out = content;
  const text = (c: PmNode["content"]) =>
    c.textBetween(0, c.size, undefined, (l) => (l.type.name === "hardBreak" ? "\n" : "\0"));
  const lead = /^\n+/.exec(text(out))?.[0].length ?? 0;
  if (lead) out = out.cut(lead);
  const tail = /\n+$/.exec(text(out))?.[0].length ?? 0;
  return tail ? out.cut(0, out.size - tail) : out;
}

function select(tr: Transaction, at: number): void {
  tr.setSelection(TextSelection.create(tr.doc, at)); // selection-ok: the caret stays with the text the user typed
}

/**
 * With the caret at either edge of the front matter, an empty paragraph below
 * it holding the caret; else null. For content that comes in as blocks, which
 * could not go into the raw block (raw-join-guard.ts refuses it).
 */
export function stepBelowFrontmatter(state: EditorState): Transaction | null {
  const { $from, empty } = state.selection;
  const front = frontmatterBlock(state.doc);
  if (!empty || !front || $from.parent !== front.node) return null;
  if ($from.parentOffset > 0 && $from.parentOffset < front.node.content.size) return null;
  const at = front.node.nodeSize;
  const tr = state.tr.insert(at, state.schema.nodes.paragraph.create());
  select(tr, at + 1);
  return tr;
}

/**
 * The matches that `text` can replace: not one that touches a front matter fence, and
 * none inside the front matter when replacing them there would break it.
 */
export function replaceable<M extends { from: number; to: number }>(
  doc: PmNode,
  matches: M[],
  text: string,
): M[] {
  const front = frontmatterBlock(doc);
  if (!front) return matches;
  const open = 1 + front.text.indexOf("\n");
  const close = 1 + front.text.lastIndexOf("\n") + 1;
  const below = matches.filter((m) => m.from >= front.node.nodeSize);
  const inside = matches.filter((m) => m.from >= open && m.to <= close);
  const source = inside.reduceRight(
    (now, m) => now.slice(0, m.from - 1) + text + now.slice(m.to - 1),
    front.text,
  );
  return isFrontmatterSource(source) ? [...inside, ...below] : below;
}

export interface FrontmatterGuardOptions {
  getFormat: () => string | undefined;
}

export const FrontmatterGuardExtension = Extension.create<FrontmatterGuardOptions>({
  name: "frontmatterGuard",

  addOptions() {
    return { getFormat: () => undefined };
  },

  addProseMirrorPlugins() {
    const { getFormat } = this.options;
    let view: EditorView | null = null;
    return [
      new Plugin<GuardState>({
        key: guardKey,
        state: {
          init: (_config, state) => {
            const source = frontmatterBlock(state.doc)?.text;
            return source === undefined ? NONE : { source, at: IN_FENCE };
          },
          apply(tr, value, _old, state) {
            if (!tr.docChanged) return value;
            const source = frontmatterBlock(state.doc)?.text;
            if (source !== undefined) return { source, at: IN_FENCE };
            // While an IME composes, the repair is still to come: another client's edit
            // must not make it forget what to repair.
            const remote = tr.getMeta(ySyncPluginKey) && !view?.composing;
            if (value.source === null || remote) return NONE;
            return follow(tr, value, state.doc);
          },
        },
        view(v) {
          view = v;
          return { destroy: () => void (view = null) };
        },
        // Its text is not prose: `*x*`, `->` or `1. ` typed there stays as typed. Tiptap
        // types the text first and converts it in a transaction of its own.
        filterTransaction(tr, state) {
          if (!tr.getMeta("inputRule")) return true;
          return state.selection.$from.parent !== frontmatterBlock(state.doc)?.node;
        },
        appendTransaction(trs, _old, state) {
          if (trs.some((tr) => tr.getMeta(ySyncPluginKey))) return null;
          const pasted = trs.filter((tr) => tr.getMeta("uiEvent") === "paste");
          if (pasted.some(changesTop) && getFormat() === "md") {
            const marked = markPasted(state);
            if (marked) return marked;
          }
          const value = guardKey.getState(state);
          // The browser owns the text while an IME composes: `compositionend` repairs.
          const over = !view?.composing || trs.some((tr) => tr.getMeta(guardKey)?.compositionOver);
          if (!value || !over) return null;
          return repairStep(state.doc, state.tr, value);
        },
        props: {
          handlePaste(v, event) {
            const text = event.clipboardData?.getData("text/plain") ?? "";
            const html = event.clipboardData?.getData("text/html");
            const front = frontmatterBlock(v.state.doc);
            const { $from, $to } = v.state.selection;
            if (front) {
              if ($from.parent !== front.node || $to.parent !== front.node || !text) return false;
              const below = stepBelowFrontmatter(v.state);
              if (below) {
                // The paste itself then runs as usual, in the paragraph below.
                v.dispatch(below);
                return false;
              }
              // Inside, a paste is source: its text, with its line breaks.
              const tr = v.state.tr.insertText(text.replace(/\r\n?/g, "\n"));
              v.dispatch(tr.setMeta("paste", true).setMeta("uiEvent", "paste").scrollIntoView());
              return true;
            }
            if (html || getFormat() !== "md") return false;
            return pasteWithFrontmatter(v, text.replace(/\r\n?/g, "\n"));
          },
          handleDOMEvents: {
            compositionend(v) {
              // After ProseMirror has read the composed text: an empty step lets
              // `appendTransaction` see it.
              repairSoon(v);
              return false;
            },
            // Leaving in the middle of a composition may send no `compositionend`.
            blur(v) {
              if (v.composing) repairSoon(v, true);
              return false;
            },
          },
        },
      }),
    ];
  },
});

/** `cutShort`: focus left, so the composition is over whatever the view says. */
function repairSoon(view: EditorView, cutShort = false): void {
  setTimeout(() => {
    if (view.isDestroyed || (view.composing && !(cutShort && !view.hasFocus()))) return;
    redrawPlugin(view, guardKey, { compositionOver: true });
  }, 50);
}

/** Whether `tr` wrote into the document's first block. */
function changesTop(tr: Transaction): boolean {
  const end = tr.doc.firstChild?.nodeSize ?? 0;
  let top = false;
  tr.mapping.maps.forEach((map, i) => {
    const rest = tr.mapping.slice(i + 1);
    map.forEach((_from, _to, from) => {
      if (rest.map(from, -1) < end) top = true;
    });
  });
  return top;
}

/** Front matter pasted back as an ordinary first paragraph (cut and paste of a whole note). */
function markPasted(state: EditorState): Transaction | null {
  const first = state.doc.firstChild;
  if (!first || first.type.name !== "paragraph" || RAW_ATTRS.some((k) => first.attrs[k])) {
    return null;
  }
  const text = sourceText(first);
  if (!isFrontmatterSource(text) || !startsWithProperties(text)) return null;
  const attrs = { ...first.attrs, ...FRONTMATTER_ATTRS };
  return state.tr.setNodeMarkup(0, undefined, attrs);
}

/** Pastes Markdown that starts with front matter over the start of a note that has none. */
function pasteWithFrontmatter(view: EditorView, text: string): boolean {
  const end = frontmatterEnd(text);
  const { $from, $to } = view.state.selection;
  if (end === null || !startsWithProperties(text) || $from.pos > 1) return false;
  // Pasted into a code block, it is an example.
  if ($from.parent.type.spec.code && $from.sameParent($to)) return false;
  // Into an empty first block, or over the whole note.
  if ($to.pos < view.state.doc.content.size - 1 && view.state.doc.firstChild?.content.size) {
    return false;
  }
  const { schema } = view.state;
  const block = schema.nodes.paragraph.create(FRONTMATTER_ATTRS, schema.text(text.slice(0, end)));
  const tr = view.state.tr.deleteSelection();
  tr.insert(0, block);
  select(tr, block.nodeSize + 1);
  // `pasteText` pastes as plain text, so the rest goes through the parser an
  // ordinary paste uses.
  const rest = text.slice(end).replace(/^\n+/, "");
  const $at = tr.selection.$from;
  const slice = rest && view.someProp("clipboardTextParser", (f) => f(rest, $at, false, view));
  if (slice) tr.replaceSelection(slice);
  view.dispatch(tr.setMeta("paste", true).setMeta("uiEvent", "paste").scrollIntoView());
  return true;
}
