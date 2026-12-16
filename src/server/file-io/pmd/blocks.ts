/**
 * PMD block parser (SPEC 3.1), written by hand so that PMD, not CommonMark,
 * decides every block boundary: a paragraph ends at the start of any block, a
 * list item's continuation is indented by exactly its marker's width with no
 * lazy lines, a fence closes only on the same number of backticks, `---` is the
 * only rule, tables may have several header rows, and `:::` / `::` lines are
 * directives.
 *
 * Every block keeps the source lines it came from, relative to its container
 * (no `> ` or list indentation), and their absolute body line numbers. That is
 * what lets a save write an unedited block back byte for byte and remap a
 * comment's `at=` line.
 *
 * What Tandem has no editor node for is carried raw (an mdast `html` node with
 * the exact source, ADR-042): leaf directives, directive marker lines, `table`
 * directives, and tables a GFM-shaped editor table cannot hold. A line that
 * breaks a rule (an indented line, a `*` bullet) is carried raw too, with an
 * issue, never refused: the file is the user's.
 *
 * Linear: each line is classified once per nesting level, and nesting is
 * capped at 32 (SPEC 5).
 */
import type { BlockContent, Heading, List, ListItem } from "mdast";
import { attrId, parseAttrBlock } from "./attrs.js";
import { parseInlines } from "./inlines.js";
import { isDelimiterLine, type PmdTable, parseTableLines, tableToMdast } from "./table.js";

export interface SrcLine {
  text: string;
  /** 1-based line number within the body section. */
  abs: number;
}

export interface PmdIssue {
  line: number;
  code: "bad-indent" | "bad-list-marker" | "too-deep" | "unclosed-directive" | "unclosed-fence";
}

interface BlockBase {
  /** The block's lines, relative to its container. */
  lines: SrcLine[];
  /** Blank lines between the previous sibling (or container start) and this. */
  gap: number;
  /** Ids this block declares, for the save's duplicate-id notice. */
  ids?: string[];
}

export interface LeafBlock extends BlockBase {
  kind: "leaf";
  node: BlockContent;
  /** SPEC 2.4 passage text of a paragraph or heading. */
  text?: string;
  /** Cell texts of a table, header rows first, for quote matching. */
  cells?: string[];
  /** Is this a directive marker line, and which side. */
  marker?: "open" | "close" | "leaf";
}

export interface ListBlock extends BlockBase {
  kind: "list";
  node: List;
  items: PmdItem[];
}

export interface QuoteBlock extends BlockBase {
  kind: "quote";
  node: BlockContent;
  children: PmdBlock[];
}

export type PmdBlock = LeafBlock | ListBlock | QuoteBlock;

export interface PmdItem {
  /** The marker as written, e.g. `- ` or `12. `. */
  marker: string;
  /** All the item's lines as written in its container. */
  lines: SrcLine[];
  gap: number;
  children: PmdBlock[];
  node: ListItem;
}

export interface ParseBodyResult {
  blocks: PmdBlock[];
  issues: PmdIssue[];
}

const MAX_DEPTH = 32;
// `[^\n]` rather than `.`, which stops at U+2028 and U+2029 (pasted text holds them).
const HEADING = /^(#{1,6}) ([^\n]*)$/;
const ORDERED = /^(\d{1,9})\. /;
const CLOSER = /^:{3,}$/;
const DIRECTIVE_OPEN = /^::: ([a-z][a-z0-9-]*)(?: (\{[^\n]*))?$/;
const LEAF_DIRECTIVE = /^:: ([a-z][a-z0-9-]*)(?: (\{[^\n]*))?$/;

interface Ctx {
  lines: SrcLine[];
  i: number;
  depth: number;
  inDirective: boolean;
  issues: PmdIssue[];
}

interface CtxWithClose extends Ctx {
  /** Blank lines before the closer that ended a directive's content. */
  closeGap?: number;
}

function isBlank(l: SrcLine | undefined): boolean {
  return l !== undefined && /^[ \t]*$/.test(l.text);
}

function rawNode(lines: SrcLine[]): BlockContent {
  return { type: "html", value: lines.map((l) => l.text).join("\n") } as BlockContent;
}

/** A directive line's attribute part is valid, or absent. */
function directiveAttrsOk(attrSrc: string | undefined): boolean {
  if (attrSrc === undefined) return true;
  const block = parseAttrBlock(attrSrc, 0);
  return block !== null && block.end === attrSrc.length;
}

export function isDirectiveOpen(text: string): RegExpExecArray | null {
  const m = DIRECTIVE_OPEN.exec(text);
  return m && directiveAttrsOk(m[2]) ? m : null;
}

function isLeafDirective(text: string): boolean {
  const m = LEAF_DIRECTIVE.exec(text);
  return m !== null && directiveAttrsOk(m[2]);
}

/** The id a directive marker line's attribute block declares, as a list. */
function directiveIds(text: string): string[] {
  const src = (DIRECTIVE_OPEN.exec(text) ?? LEAF_DIRECTIVE.exec(text))?.[2];
  const block = src === undefined ? null : parseAttrBlock(src, 0);
  const id = block ? attrId(block) : undefined;
  return id ? [id] : [];
}

/**
 * Ids declared by inline directives (`:field[Name]{#name}`) anywhere in a
 * node: their attribute block is the run's trailing `{...}`.
 */
function inlineDirectiveIds(node: unknown): string[] {
  const n = node as { type?: string; value?: string; children?: unknown[] };
  if (n.type === "html" && typeof n.value === "string" && /^:[a-z]/.test(n.value)) {
    const at = n.value.lastIndexOf("{");
    const block = at === -1 ? null : parseAttrBlock(n.value, at);
    const id = block && block.end === n.value.length ? attrId(block) : undefined;
    return id ? [id] : [];
  }
  return Array.isArray(n.children) ? n.children.flatMap(inlineDirectiveIds) : [];
}

function isFenceStart(text: string): boolean {
  return text.startsWith("```");
}

/**
 * End of the table starting at line `i`, or -1. Asked at every paragraph line,
 * so each run of `|` lines is scanned once and the answer kept for every line
 * in it (re-scanning the rest of the run per line was quadratic).
 */
const tableExtents = new WeakMap<SrcLine[], Map<number, number>>();

function tableExtent(lines: SrcLine[], i: number): number {
  if (!lines[i]?.text.startsWith("|")) return -1;
  let memo = tableExtents.get(lines);
  if (!memo) {
    memo = new Map();
    tableExtents.set(lines, memo);
  }
  const known = memo.get(i);
  if (known !== undefined) return known;
  let end = i;
  while (end < lines.length && lines[end].text.startsWith("|")) end++;
  // A table starting at k needs a delimiter row after k: one header row at least.
  let sawDelimiter = false;
  for (let k = end - 1; k >= i; k--) {
    memo.set(k, sawDelimiter ? end : -1);
    if (!sawDelimiter && isDelimiterLine(lines[k].text)) sawDelimiter = true;
  }
  return memo.get(i) as number;
}

function startsBlock(ctx: Ctx, i: number): boolean {
  const t = ctx.lines[i].text;
  if (/^[ \t]/.test(t) || /^[*+] /.test(t)) return true;
  if (HEADING.test(t) || isFenceStart(t) || t.startsWith(">") || t.startsWith("- ")) return true;
  if (t === "---" || CLOSER.test(t) || isDirectiveOpen(t) || isLeafDirective(t)) return true;
  const ord = ORDERED.exec(t);
  if (ord && Number(ord[1]) === 1) return true;
  return tableExtent(ctx.lines, i) !== -1;
}

// -- Leaf blocks -----------------------------------------------------------

function parseHeading(text: string): { node: Heading; text: string; ids: string[] } {
  const m = HEADING.exec(text) as RegExpExecArray;
  const content = m[2];
  // SPEC 3.2: the attribute block starts at the first `{` that follows a space
  // or opens the text, and then runs to the end of the line, or there is none.
  let brace = content.indexOf("{");
  while (brace > 0 && content[brace - 1] !== " ") brace = content.indexOf("{", brace + 1);
  const attrs = brace === -1 ? null : parseAttrBlock(content, brace);
  const hasAttrs = attrs !== null && attrs.end === content.length;
  const prose = hasAttrs ? content.slice(0, brace) : content;
  const inl = parseInlines(prose);
  const children = [...inl.nodes];
  if (hasAttrs) children.push({ type: "html", value: content.slice(brace) });
  const id = hasAttrs ? attrId(attrs) : undefined;
  return {
    node: { type: "heading", depth: m[1].length as Heading["depth"], children },
    text: inl.text,
    ids: id ? [id] : [],
  };
}

function leaf(
  lines: SrcLine[],
  gap: number,
  node: BlockContent,
  extra: Partial<LeafBlock> = {},
): LeafBlock {
  return { kind: "leaf", node, lines, gap, ...extra };
}

function parseFence(ctx: Ctx, gap: number): LeafBlock {
  const open = ctx.lines[ctx.i];
  const n = /^`+/.exec(open.text)?.[0].length ?? 3;
  const info = open.text.slice(n).trim();
  const fence = "`".repeat(n);
  const start = ctx.i;
  ctx.i++;
  const body: string[] = [];
  while (ctx.i < ctx.lines.length && ctx.lines[ctx.i].text !== fence) {
    // SPEC 3.1: `\%PMD:` in a code block is the line `%PMD:` (one backslash fewer).
    body.push(ctx.lines[ctx.i].text.replace(/^\\(\\*%PMD:)/, "$1"));
    ctx.i++;
  }
  if (ctx.i >= ctx.lines.length) ctx.issues.push({ line: open.abs, code: "unclosed-fence" });
  else ctx.i++;
  // Split at any whitespace, as the editor's mapping and `normalize` do.
  const space = info.search(/\s/);
  const lang = info ? (space === -1 ? info : info.slice(0, space)) : null;
  const meta = space === -1 ? null : info.slice(space + 1).trim() || null;
  const node: BlockContent = { type: "code", lang, meta, value: body.join("\n") };
  return leaf(ctx.lines.slice(start, ctx.i), gap, node);
}

function parseParagraph(ctx: Ctx, gap: number): LeafBlock {
  const start = ctx.i;
  ctx.i++;
  while (ctx.i < ctx.lines.length && !isBlank(ctx.lines[ctx.i]) && !startsBlock(ctx, ctx.i)) {
    ctx.i++;
  }
  const lines = ctx.lines.slice(start, ctx.i);
  const inl = parseInlines(lines.map((l) => l.text).join("\n"));
  const node: BlockContent = { type: "paragraph", children: inl.nodes };
  return leaf(lines, gap, node, { text: inl.text, ids: inlineDirectiveIds(node) });
}

function parseTable(ctx: Ctx, gap: number, end: number): LeafBlock {
  const lines = ctx.lines.slice(ctx.i, end);
  ctx.i = end;
  const table: PmdTable = parseTableLines(lines.map((l) => l.text));
  const node = tableToMdast(table) ?? rawNode(lines);
  const ids = [...table.ids, ...inlineDirectiveIds(node)];
  return leaf(lines, gap, node, { cells: table.cellTexts, ids });
}

function rawLine(ctx: Ctx, gap: number, code?: PmdIssue["code"]): LeafBlock {
  const line = ctx.lines[ctx.i];
  if (code) ctx.issues.push({ line: line.abs, code });
  ctx.i++;
  return leaf([line], gap, rawNode([line]));
}

// -- Containers ------------------------------------------------------------

function nested(ctx: Ctx, lines: SrcLine[], inDirective = false): CtxWithClose {
  return { lines, i: 0, depth: ctx.depth + 1, inDirective, issues: ctx.issues };
}

function parseQuote(ctx: Ctx, gap: number): QuoteBlock {
  const start = ctx.i;
  while (ctx.i < ctx.lines.length && ctx.lines[ctx.i].text.startsWith(">")) ctx.i++;
  const lines = ctx.lines.slice(start, ctx.i);
  const inner = lines.map((l) => ({ text: l.text.slice(1).replace(/^ /, ""), abs: l.abs }));
  const children = parseBlocksIn(nested(ctx, inner));
  const node = { type: "blockquote", children: children.map((c) => c.node) } as BlockContent;
  return { kind: "quote", node, lines, gap, children };
}

function itemMarker(text: string, ordered: boolean): string | null {
  if (!ordered) return text.startsWith("- ") ? "- " : null;
  return ORDERED.exec(text)?.[0] ?? null;
}

/** Take one item's lines; ctx.i is on its marker line. */
function takeItemLines(ctx: Ctx, width: number): { lines: SrcLine[]; content: SrcLine[] } {
  const first = ctx.lines[ctx.i];
  const lines = [first];
  const content = [{ text: first.text.slice(width), abs: first.abs }];
  const pad = " ".repeat(width);
  ctx.i++;
  while (ctx.i < ctx.lines.length) {
    let k = ctx.i;
    while (k < ctx.lines.length && isBlank(ctx.lines[k])) k++;
    if (k >= ctx.lines.length || !ctx.lines[k].text.startsWith(pad)) break;
    for (; ctx.i <= k; ctx.i++) {
      const l = ctx.lines[ctx.i];
      lines.push(l);
      content.push({ text: l.text.startsWith(pad) ? l.text.slice(width) : "", abs: l.abs });
    }
  }
  return { lines, content };
}

function hasInnerBlank(children: PmdBlock[]): boolean {
  return children.slice(1).some((c) => c.gap > 0);
}

function parseItem(ctx: Ctx, marker: string, gap: number): PmdItem {
  const { lines, content } = takeItemLines(ctx, marker.length);
  const children = parseBlocksIn(nested(ctx, content));
  const node: ListItem = {
    type: "listItem",
    spread: hasInnerBlank(children),
    children: children.map((c) => c.node) as ListItem["children"],
  };
  return { marker, lines, gap, children, node };
}

function blanksBeforeNextItem(ctx: Ctx, ordered: boolean): number {
  let k = ctx.i;
  while (k < ctx.lines.length && isBlank(ctx.lines[k])) k++;
  if (k >= ctx.lines.length || itemMarker(ctx.lines[k].text, ordered) === null) return -1;
  return k - ctx.i;
}

function parseList(ctx: Ctx, gap: number, ordered: boolean): ListBlock {
  const start = ctx.i;
  const items: PmdItem[] = [];
  let itemGap = 0;
  for (;;) {
    const marker = itemMarker(ctx.lines[ctx.i].text, ordered) as string;
    items.push(parseItem(ctx, marker, itemGap));
    const blanks = blanksBeforeNextItem(ctx, ordered);
    if (blanks === -1) break;
    itemGap = blanks;
    ctx.i += blanks;
  }
  const lines = ctx.lines.slice(start, ctx.i);
  const spread = items.some((it, k) => (k > 0 && it.gap > 0) || it.node.spread === true);
  const node: List = {
    type: "list",
    ordered,
    start: ordered ? Number(items[0].marker.slice(0, -2)) : null,
    spread,
    children: items.map((it) => it.node),
  };
  return { kind: "list", node, lines, gap, items };
}

/**
 * A `:::` directive. A `table` directive is carried whole as one raw block; any
 * other directive's marker lines are raw blocks and its content is parsed as
 * ordinary blocks in the same container (directive content is not indented),
 * so a note's prose stays editable.
 */
function parseDirective(ctx: Ctx, gap: number, name: string): PmdBlock[] {
  const open = ctx.lines[ctx.i];
  ctx.i++;
  const inner = nested(ctx, ctx.lines, true);
  inner.i = ctx.i;
  const children = parseBlocksIn(inner);
  const closed = inner.i < ctx.lines.length;
  const closeLine = closed ? ctx.lines[inner.i] : null;
  if (!closed) ctx.issues.push({ line: open.abs, code: "unclosed-directive" });
  const end = closed ? inner.i + 1 : inner.i;
  if (name === "table") {
    const lines = ctx.lines.slice(ctx.i - 1, end);
    ctx.i = end;
    const tableBlock = children.find((c) => c.kind === "leaf" && c.cells !== undefined) as
      | LeafBlock
      | undefined;
    return [
      leaf(lines, gap, rawNode(lines), {
        cells: tableBlock?.cells,
        ids: [...directiveIds(open.text), ...collectIds(children)],
      }),
    ];
  }
  ctx.i = end;
  const out: PmdBlock[] = [
    leaf([open], gap, rawNode([open]), { marker: "open", ids: directiveIds(open.text) }),
  ];
  out.push(...children);
  if (closeLine) {
    const lastGap = inner.closeGap ?? 0;
    out.push(leaf([closeLine], lastGap, rawNode([closeLine]), { marker: "close" }));
  }
  return out;
}

function collectIds(blocks: PmdBlock[]): string[] {
  return blocks.flatMap((b) => b.ids ?? []);
}

/**
 * A directive refused for depth, kept raw through its matching closer, so
 * that closer does not end the directive around it early.
 */
function rawDirective(ctx: Ctx, gap: number): LeafBlock {
  const start = ctx.i;
  ctx.issues.push({ line: ctx.lines[start].abs, code: "too-deep" });
  let open = 0;
  // A `:::` line inside fenced code is code, as `parseFence` reads it.
  let fence: string | null = null;
  for (; ctx.i < ctx.lines.length; ctx.i++) {
    const t = ctx.lines[ctx.i].text;
    if (fence !== null) {
      if (t === fence) fence = null;
    } else if (isFenceStart(t)) fence = /^`+/.exec(t)?.[0] ?? "```";
    else if (isDirectiveOpen(t)) open++;
    else if (CLOSER.test(t) && --open === 0) {
      ctx.i++;
      break;
    }
  }
  const lines = ctx.lines.slice(start, ctx.i);
  return leaf(lines, gap, rawNode(lines));
}

function tooDeep(ctx: Ctx, gap: number, t: string): LeafBlock {
  return isDirectiveOpen(t) ? rawDirective(ctx, gap) : rawLine(ctx, gap, "too-deep");
}

function opensContainer(t: string): boolean {
  return t.startsWith(">") || t.startsWith("- ") || ORDERED.test(t) || isDirectiveOpen(t) !== null;
}

function parseOne(ctx: Ctx, gap: number): PmdBlock[] {
  const t = ctx.lines[ctx.i].text;
  // SPEC 5: containers nest at most 32 deep. Inside 32 of them a block is
  // still read, but a 33rd container is not opened.
  if (ctx.depth >= MAX_DEPTH && opensContainer(t)) return [tooDeep(ctx, gap, t)];
  if (/^[ \t]/.test(t)) return [rawLine(ctx, gap, "bad-indent")];
  if (/^[*+] /.test(t)) return [rawLine(ctx, gap, "bad-list-marker")];
  if (HEADING.test(t)) {
    const h = parseHeading(t);
    const ids = [...h.ids, ...inlineDirectiveIds(h.node)];
    return [leaf([ctx.lines[ctx.i++]], gap, h.node, { text: h.text, ids })];
  }
  if (isFenceStart(t)) return [parseFence(ctx, gap)];
  if (t.startsWith(">")) return [parseQuote(ctx, gap)];
  if (t.startsWith("- ")) return [parseList(ctx, gap, false)];
  if (ORDERED.test(t)) return [parseList(ctx, gap, true)];
  if (t === "---") return [leaf([ctx.lines[ctx.i++]], gap, { type: "thematicBreak" })];
  const open = isDirectiveOpen(t);
  if (open) return parseDirective(ctx, gap, open[1]);
  if (isLeafDirective(t)) return [{ ...rawLine(ctx, gap), marker: "leaf", ids: directiveIds(t) }];
  if (CLOSER.test(t)) return [rawLine(ctx, gap)];
  const tableEnd = tableExtent(ctx.lines, ctx.i);
  if (tableEnd !== -1) return [parseTable(ctx, gap, tableEnd)];
  return [parseParagraph(ctx, gap)];
}

/** Parse blocks until the container ends, or (in a directive) a closer line. */
function parseBlocksIn(ctx: CtxWithClose): PmdBlock[] {
  const out: PmdBlock[] = [];
  let gap = 0;
  while (ctx.i < ctx.lines.length) {
    if (isBlank(ctx.lines[ctx.i])) {
      gap++;
      ctx.i++;
      continue;
    }
    if (ctx.inDirective && CLOSER.test(ctx.lines[ctx.i].text)) {
      ctx.closeGap = gap;
      return out;
    }
    out.push(...parseOne(ctx, gap));
    gap = 0;
  }
  return out;
}

/** Parse a body section's text into blocks. Line 1 is the first body line. */
export function parseBody(body: string): ParseBodyResult {
  const lines = body.split("\n").map((text, k) => ({ text, abs: k + 1 }));
  const issues: PmdIssue[] = [];
  const ctx: Ctx = { lines, i: 0, depth: 0, inDirective: false, issues };
  return { blocks: parseBlocksIn(ctx), issues };
}
