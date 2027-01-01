// The markdown-it rules that make pasted Markdown keep what the file loader keeps:
// its line ends, task lists, list spacing, a table's attributes, a few inline tags and
// the definitions nothing refers to. `markdown-paste.ts` registers them.

import MarkdownIt, { type StateBlock, type StateInline } from "markdown-it";
import { isHandWrapped } from "./plain-paste";

/**
 * Minimal structural types for the markdown-it tokens/state our core-ruler
 * plugins (below) read and write. This local shape covers exactly the members
 * we touch, and markdown-it's bundled `StateCore` (15+) must stay assignable
 * to it — `core.ruler.push` checks that, so a type change upstream that
 * matters here fails `tsc` rather than drifting.
 *
 * `attrGet` returns `string | number | null` because that is what
 * markdown-it's own `Token.attrGet` declares. Never pass its result straight
 * into a sanitizer or a node attr: read string attributes through
 * {@link attrString}, which drops anything that is not a string, and numeric
 * ones through a typed reader such as {@link orderedListStart}.
 */
export interface MdToken {
  type: string;
  tag: string;
  nesting: 0 | 1 | -1;
  content: string;
  children: MdToken[] | null;
  hidden: boolean;
  level: number;
  map: [number, number] | null;
  // biome-ignore lint/suspicious/noExplicitAny: markdown-it's own type for a token's free slot.
  meta: any;
  attrGet(name: string): string | number | null;
}

export interface MdCoreState {
  /** The pasted text; a token's `map` counts its lines. */
  src: string;
  tokens: MdToken[];
  Token: new (type: string, tag: string, nesting: 0 | 1 | -1) => MdToken;
}

/**
 * Read a token attribute as a string, or `null` when it is absent or not a
 * string. markdown-it types attribute values as `string | number`; every
 * attribute this file reads (`src`, `href`, `title`, `alt`) feeds a URL
 * sanitizer or a schema attr that expects a string, so a non-string value is
 * treated as missing rather than coerced.
 */
export function attrString(
  tok: { attrGet(name: string): string | number | null },
  name: string,
): string | null {
  const value = tok.attrGet(name);
  return typeof value === "string" ? value : null;
}

/** The tokens of a paragraph; a heading's and a cell's cannot hold a line end. */
export function keepLineEnds(mode: "soft" | "break") {
  return (state: MdCoreState): void => {
    state.tokens.forEach((tok, i) => {
      if (tok.type !== "inline" || state.tokens[i - 1]?.type !== "paragraph_open") return;
      const soft = mode === "soft" || isHandWrapped(tok.content.split("\n"));
      for (const child of tok.children ?? []) {
        if (child.type !== "softbreak") continue;
        if (soft) Object.assign(child, { type: "text", content: "\n" });
        else child.type = "hardbreak";
      }
    });
  };
}

/** `- [ ] ` and `- [x] ` as the task they are. */
export function readTaskItems({ tokens }: MdCoreState): void {
  tokens.forEach((tok, i) => {
    if (tok.type !== "list_item_open" || tokens[i + 1]?.type !== "paragraph_open") return;
    const first = tokens[i + 2]?.children?.[0];
    const mark = first?.type === "text" ? /^\[([ xX])\][ \t]+/.exec(first.content) : null;
    if (!first || !mark) return;
    tok.meta = { ...tok.meta, checked: mark[1] !== " " };
    first.content = first.content.slice(mark[0].length);
  });
}

interface OpenList {
  list: MdToken;
  item: MdToken | null;
  /**
   * The line the item's last block ended on, null before the first block. After
   * a nested list it is where that list's last block ended, not the list's own
   * span, which runs on over the blank lines after it.
   */
  end: number | null;
  /** How many quotes are open around the list: each puts one `>` on its lines. */
  quotes: number;
}

/**
 * Is `line` blank as CommonMark has it (spaces and tabs only), after the `>`
 * of each of the `quotes` around the list? A `>` beyond those is a quote
 * inside the item.
 */
function isBlankLine(line: string, quotes: number): boolean {
  let left = quotes;
  for (const ch of line) {
    if (ch === ">" && left-- > 0) continue;
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

/**
 * Is one of the lines from `from` up to `to` blank? Lines no block claims are
 * not all blank: a link definition that is used leaves no block behind.
 */
function blankBetween(into: OpenList, from: number, to: number, lines: string[]): boolean {
  for (let at = from; at < to; at++) if (isBlankLine(lines[at], into.quotes)) return true;
  return false;
}

/** Reads a block inside `into`'s item: is there a blank line before it? */
function noteItemBlock(into: OpenList, tok: MdToken, lines: string[]): void {
  if (!into.item || !tok.map || tok.nesting === -1 || tok.type === "inline") return;
  if (tok.level === into.item.level + 1) {
    if (into.end !== null && blankBetween(into, into.end, tok.map[0], lines)) {
      into.item.meta = { ...into.item.meta, spread: true };
    }
    into.end = tok.map[1];
  }
}

/** Is there a blank line between `into`'s last item and the one starting at `line`? */
function gapBeforeItem(into: OpenList, line: number, lines: string[]): boolean {
  // The item's last block says where it ended: a code block or a quote that
  // runs up to this line holds the blank-looking lines before it. An item
  // with no block in it has only the line itself to go by.
  return blankBetween(into, into.end ?? line - 1, line, lines);
}

/**
 * A nested list closed: what follows it in `parent`'s item is measured from
 * the list's last block (an empty last item ends on its own line). Only for
 * the item's own list: one inside a quote in the item ends where the quote does.
 */
function noteClosedList(closed: OpenList | undefined, parent: OpenList | undefined): void {
  if (!closed || !parent?.item || closed.list.level !== parent.item.level + 1) return;
  const emptyItemEnd = closed.item?.map ? closed.item.map[0] + 1 : null;
  parent.end = closed.end ?? emptyItemEnd;
}

/**
 * A list with blank lines in it keeps them as the file loader has it: on the
 * list for a blank line between two of its items, on an item for one between
 * two of its own blocks. markdown-it's own looseness is neither (one blank line
 * anywhere makes every paragraph of the list loose), so it is not read.
 */
export function readListSpacing({ src, tokens }: MdCoreState): void {
  const lines = src.split("\n");
  const open: OpenList[] = [];
  let quotes = 0;
  for (const tok of tokens) {
    if (tok.type === "blockquote_open") quotes++;
    if (tok.type === "blockquote_close") quotes--;
    if (/^(?:bullet|ordered)_list_close$/.test(tok.type)) {
      noteClosedList(open.pop(), open[open.length - 1]);
      continue;
    }
    const top = open[open.length - 1];
    if (top && tok.type === "list_item_open") {
      // A blank line between two items; the first item has none before it.
      if (top.item && tok.map && gapBeforeItem(top, tok.map[0], lines)) {
        top.list.meta = { spread: true };
      }
      Object.assign(top, { item: tok, end: null });
    } else if (top) noteItemBlock(top, tok, lines);
    if (/^(?:bullet|ordered)_list_open$/.test(tok.type)) {
      open.push({ list: tok, item: null, end: null, quotes });
    }
  }
}

/**
 * What a table stores beside its cells: the alignments, and how its separator line is
 * spelled, read as the file loader does (`noteSeparators`, `md-tree.ts`).
 */
export function readTableAttrs({ src, tokens }: MdCoreState): void {
  const lines = src.split("\n");
  let table: MdToken | null = null;
  let align: (string | null)[] = [];
  for (const tok of tokens) {
    if (tok.type === "table_open") {
      table = tok;
      align = [];
      const line = tok.map ? lines[tok.map[0] + 1] : undefined;
      tok.meta = { separator: /^[ \t>]*(\|[ \t|:-]*\|)[ \t]*$/.exec(line ?? "")?.[1] ?? null };
    } else if (tok.type === "th_open") {
      align.push(/text-align:\s*(\w+)/.exec(attrString(tok, "style") ?? "")?.[1] ?? null);
    } else if (tok.type === "thead_close" && table && align.some((a) => a)) {
      table.meta.align = JSON.stringify(align);
    }
  }
}

const INLINE_TAG = /<(?:br[ \t]*\/?|\/?(?:kbd|sub|sup))>/iy;

/**
 * Inline rule: the few tags Markdown writers use for want of a syntax, with no
 * attributes, kept as source the way a file's own are. Every other tag stays
 * text (`html: false`).
 */
export function inlineTag(state: StateInline, silent: boolean): boolean {
  if (state.src[state.pos] !== "<") return false;
  INLINE_TAG.lastIndex = state.pos;
  const tag = INLINE_TAG.exec(state.src)?.[0];
  if (!tag || state.pos + tag.length > state.posMax) return false;
  if (!silent) state.push("raw_inline", "", 0).content = tag;
  state.pos += tag.length;
  return true;
}

const DEFINITION = /^ {0,3}\[([^[\]\n]{1,999})\]:/;
const labelOf = new MarkdownIt().utils.normalizeReference;

/** The line after the paragraph that starts at `start`; the next definition is its own. */
function paragraphEnd(state: StateBlock, start: number, end: number): number {
  const rules = state.md.block.ruler.getRules("paragraph");
  const outer = state.parentType;
  state.parentType = "paragraph";
  let next = start + 1;
  for (; next < end && !state.isEmpty(next); next++) {
    // Further in than a block may start (or out of a quote around it): more of the text.
    if (state.sCount[next] - state.blkIndent > 3 || state.sCount[next] < 0) continue;
    const line = state.src.slice(state.bMarks[next] + state.tShift[next], state.eMarks[next]);
    if (DEFINITION.test(line) || rules.some((rule) => rule(state, next, end, true))) break;
  }
  state.parentType = outer;
  return next;
}

/**
 * Block rule: a definition that nothing in the pasted text refers to, or a
 * footnote's, stays as the text it is. Markdown draws neither, so it would be
 * gone without a trace.
 */
export function unusedDefinition(uses: ReadonlyMap<string, number>) {
  return (state: StateBlock, start: number, _end: number, silent: boolean): boolean => {
    if (state.sCount[start] - state.blkIndent >= 4) return false;
    const line = state.src.slice(state.bMarks[start] + state.tShift[start], state.eMarks[start]);
    const label = DEFINITION.exec(line)?.[1];
    if (label === undefined) return false;
    if (!label.startsWith("^") && (uses.get(labelOf(label)) ?? 0) > 1) return false;
    if (silent) return true;
    // Notes run on over several lines, as any paragraph does.
    const next = paragraphEnd(state, start, state.lineMax);
    state.push("paragraph_open", "p", 1).map = [start, next];
    const inline = state.push("inline", "", 0);
    inline.content = state.getLines(start, next, state.blkIndent, false).trim();
    inline.map = [start, next];
    inline.children = [];
    state.push("paragraph_close", "p", -1);
    state.line = next;
    return true;
  };
}

/** How often each `[label]` stands in the text, its own definition included. */
export function countLabels(text: string): Map<string, number> {
  const uses = new Map<string, number>();
  for (const [, label] of text.matchAll(/\[([^[\]\n]{1,999})\]/g)) {
    uses.set(labelOf(label), (uses.get(labelOf(label)) ?? 0) + 1);
  }
  return uses;
}
