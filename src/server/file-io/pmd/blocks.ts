/**
 * PMD block reader (SPEC 3.1): the body's blocks as mdast, each with the
 * source lines it came from. `block-parse.ts` reads the structure as
 * CommonMark 0.31.2 does, with PMD's tables, attribute blocks and directives;
 * this module turns that into the records the save, the comment index and the
 * editor take.
 *
 * Every block keeps its source lines, relative to its container (no `> ` or
 * list indentation), and their absolute body line numbers. That is what lets
 * a save write an unedited block back byte for byte and remap a comment's
 * `at=` line. A lazy line (one that goes on with a paragraph without its
 * container's `>` or indentation) is kept as it is written.
 *
 * What Tandem has no editor node for is carried raw (an mdast `html` node with
 * the exact source, ADR-042): leaf directives, directive marker lines, `table`
 * directives, tables a GFM-shaped editor table cannot hold, and HTML (which
 * makes the file not valid, `raw-html`, but is the user's).
 */
import type { BlockContent, Heading, List, ListItem } from "mdast";
import {
  type AttrBlock,
  attrId,
  attrReads,
  parseAttrBlock,
  trailingBlock,
} from "../../../shared/pmd/attrs.js";
import {
  atxOf,
  directiveLine,
  isCloserLine,
  isDirectiveOpen,
  listMarkerOf,
  unindented,
} from "../../../shared/pmd/block-starts.js";
import { dropColumns } from "../../../shared/pmd/columns.js";
import { unescapeString } from "../../../shared/pmd/entities.js";
import { parseInlines } from "../../../shared/pmd/inlines.js";
import { parseDefinitions, type RefDef, type RefMap } from "../../../shared/pmd/refs.js";
import { isSpaceOrTab, trimBlanks, trimEndBy } from "../../../shared/pmd/space.js";
import { parseTableLines } from "../../../shared/pmd/table.js";
import {
  definitionLines,
  type Issue,
  type ItemBox,
  type Line,
  leafDefinitionLines,
  MAX_DEPTH,
  type PCont,
  type PLeaf,
  type PNode,
  parseTree,
} from "./block-parse.js";
import { pushAll } from "./push-all.js";
import { tableToMdast } from "./table.js";

export { isCloserLine, isDirectiveOpen } from "../../../shared/pmd/block-starts.js";

export interface SrcLine {
  text: string;
  /** 1-based line number within the body section. */
  abs: number;
  /** The column the text starts at (absent: 0). */
  col?: number;
}

export interface PmdIssue {
  line: number;
  code: Issue["code"] | "bad-table" | "unused-definition" | "duplicate-definition";
}

/**
 * Issues that make a file not valid (SPEC 4) but leave what it reads as it
 * is: a block holding one still reads back, so they never stop a reparse.
 */
export const VALIDITY_ONLY: ReadonlySet<PmdIssue["code"]> = new Set<PmdIssue["code"]>([
  "raw-html",
  "bad-table",
  "unused-definition",
  "duplicate-definition",
  // The line is text, and the save writes it as that.
  "bad-directive",
]);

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
  /**
   * A raw `table` directive's content, parsed. Only the comment index walks
   * it (an `at` may name the inner table's first line); every other walker
   * treats the directive as the one raw block it is.
   */
  inner?: PmdBlock[];
  /** A fenced code block: its opening run (e.g. "```" or "~~~~"), and whether a line closed it. */
  fence?: string;
  closed?: boolean;
  /**
   * Link reference definitions (SPEC 3.1), carried raw: no block of the
   * document, so no comment is on one and it has no passage text.
   */
  definitions?: true;
  /** Definitions whose paragraph's other lines follow them as the next block. */
  heads?: true;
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
  /** The marker as written, from the line start to the content, e.g. `- ` or ` 12)  `. */
  marker: string;
  /** Its box as written (SPEC 3.1, Boxes), after the marker and before the content. */
  box?: ItemBox;
  /** The content's column, counted from where the marker line starts. */
  contentCol: number;
  /** All the item's lines as written in its container. */
  lines: SrcLine[];
  /** The item's lines as its content sees them. */
  content: SrcLine[];
  gap: number;
  children: PmdBlock[];
  node: ListItem;
}

export interface ParseBodyResult {
  blocks: PmdBlock[];
  issues: PmdIssue[];
  /** The body's definitions, by normalized name (first of a name wins). */
  refs: RefMap;
  /** The names of definitions a link or image by reference uses, table cells included. */
  used: ReadonlySet<string>;
  /**
   * Everything SPEC 4 reads for hidden text: the text of each paragraph,
   * heading and cell, and each target, title, description and info string.
   */
  reads: string[];
}

export interface ParseBodyOptions {
  /**
   * The definitions of the body this text is a part of. A caller that reads
   * one block or line of a body passes them, so a link by reference reads as
   * it does in the whole body. Given, the text's own definitions are not
   * checked (`unused-definition`, `duplicate-definition`).
   */
  refs?: RefMap;
  /**
   * Read table cells as the versions before model revision 8 did, without a
   * no-break space or any other Unicode space at their edges. Only to find what
   * such a version read (`documents/pmd-older-cells.ts`).
   */
  asBefore8?: boolean;
}

function rawNode(lines: SrcLine[]): BlockContent {
  return { type: "html", value: lines.map((l) => l.text).join("\n") } as BlockContent;
}

/** The lines of a frame from `from` to `to` (body line numbers). */
function frameSlice(frame: Line[], from: number, to: number): SrcLine[] {
  let lo = 0;
  let hi = frame.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frame[mid].abs < from) lo = mid + 1;
    else hi = mid;
  }
  const out: SrcLine[] = [];
  for (let k = lo; k < frame.length && frame[k].abs <= to; k++) out.push(frame[k]);
  return out;
}

/** The id a directive marker line's attribute block declares, as a list. */
function directiveIds(ctx: Ctx, line: SrcLine): string[] {
  return attrsRead(ctx, directiveLine(line.text, line.col)?.attrs);
}

/** Note what a block's attributes say, and give the id they declare, as a list. */
function attrsRead(ctx: Ctx, attrs: AttrBlock | null | undefined): string[] {
  if (!attrs) return [];
  pushAll(ctx.reads, attrReads(attrs));
  const id = attrId(attrs);
  return id === undefined ? [] : [id];
}

// -- Leaves -----------------------------------------------------------------------

interface Ctx {
  issues: PmdIssue[];
  refs: RefMap;
  /** Names that links and images by reference used. */
  used: Set<string>;
  /** `ParseBodyResult.reads`. */
  reads: string[];
  /** `ParseBodyOptions.asBefore8`. */
  asBefore8?: boolean;
}

/** Parse inline source with the body's definitions, noting the names it uses. */
function inlines(ctx: Ctx, source: string): ReturnType<typeof parseInlines> {
  const r = parseInlines(source, ctx.refs);
  for (const k of r.refsUsed) ctx.used.add(k);
  pushAll(ctx.reads, r.reads);
  return r;
}

/** Inline source of paragraph lines: indentation and the last line's end spaces dropped. */
function inlineSource(lines: SrcLine[]): string {
  // Each line loses its leading spaces and tabs (CommonMark 4.8: a paragraph's raw
  // content), so a code span across lines holds no indentation.
  const texts = lines.map((l) => l.text.replace(/^[ \t]+/, ""));
  return trimEndBy(texts.join("\n"), isSpaceOrTab);
}

function htmlIssues(ctx: Ctx, lines: SrcLine[], source: string, offsets: number[]): void {
  const seen = new Set<number>();
  let line = 0;
  let pos = 0;
  for (const off of offsets) {
    for (; pos < off; pos++) if (source[pos] === "\n") line++;
    const abs = lines[Math.min(line, lines.length - 1)].abs;
    if (!seen.has(abs)) ctx.issues.push({ line: abs, code: "raw-html" });
    seen.add(abs);
  }
}

interface HeadingSource {
  prose: string;
  attrs: string | null;
}

/**
 * Heading text and its attribute block (SPEC 3.2): the block starts at the
 * first `{`, after a space or opening the text, from which the rest is one.
 */
function splitAttrs(content: string): HeadingSource {
  const brace = trailingBlock(content);
  if (brace === -1) return { prose: content, attrs: null };
  return { prose: content.slice(0, brace), attrs: content.slice(brace) };
}

function headingLeaf(
  ctx: Ctx,
  lines: SrcLine[],
  depth: number,
  { prose, attrs }: HeadingSource,
  sourceLines: SrcLine[],
): LeafBlock {
  // The space before an attribute block stays the text's, as written, so a
  // heading made a paragraph keeps the two apart.
  const inl = inlines(ctx, attrs === null ? trimEndBy(prose, isSpaceOrTab) : prose);
  htmlIssues(ctx, sourceLines, prose, inl.html);
  const children = [...inl.nodes];
  if (attrs !== null) children.push({ type: "html", value: attrs });
  const node: Heading = { type: "heading", depth: depth as Heading["depth"], children };
  const ids = [...attrsRead(ctx, attrs === null ? null : parseAttrBlock(attrs, 0)), ...inl.ids];
  return { kind: "leaf", node, lines, gap: 0, text: inl.text, ids };
}

/**
 * An ATX heading's text: the closing run of `#` (after a space or tab) is no
 * part of it. One after an attribute block makes the block text.
 */
function atxSource(content: string): HeadingSource {
  // Spaces and tabs only: a no-break space at a heading's edge is its text.
  const { prose, attrs } = splitAttrs(trimBlanks(content));
  const closed = trimBlanks(trimEndBy(prose, isSpaceOrTab).replace(/(^|[ \t])#+$/, "$1"));
  return { prose: attrs === null || closed === "" ? closed : `${closed} `, attrs };
}

function atxLeaf(ctx: Ctx, leaf: PLeaf): LeafBlock {
  const l = leaf.lines[0];
  const atx = atxOf(unindented(l.text, l.col) ?? "") as { depth: number; content: string };
  return headingLeaf(ctx, leaf.lines, atx.depth, atxSource(atx.content), leaf.lines);
}

const definitionNodes = new WeakSet<object>();

/**
 * The definitions an edited tree holds, first of a name winning in document
 * order. The reader carries them only as raw blocks (and inside a raw `table`
 * directive), so each raw block is read again as a body of its own.
 */
export function treeRefs(nodes: readonly { type: string }[]): RefMap {
  const out = new Map<string, RefDef>();
  // `depth`: the containers around (quotes, list items and directives, whose
  // marker lines are raw blocks of their own), as the reader counts them.
  const visit = (list: readonly { type: string }[], outer: number) => {
    let depth = outer;
    for (const n of list) {
      if (n.type === "html" && typeof (n as { value?: unknown }).value === "string") {
        // As normalize's `rawBlock` writes it: line ends as `\n`.
        const value = (n as unknown as { value: string }).value.replace(/\r\n?/g, "\n");
        depth = Math.max(outer, depth + directiveStep(value));
        const refs = value.includes("]:") ? holdsBodyDefinitions(value, depth) : null;
        for (const [k, d] of refs ?? []) if (!out.has(k)) out.set(k, d);
      } else if (n.type === "blockquote" || n.type === "list" || n.type === "listItem") {
        const inner = n.type === "list" ? depth : depth + 1;
        visit((n as unknown as { children: { type: string }[] }).children, inner);
      }
    }
  };
  visit(nodes, 0);
  return out;
}

/** A directive's opener (+1) or closer (-1) as a one-line raw block; a `table` one is whole. */
export function directiveStep(value: string): number {
  if (value.includes("\n")) return 0;
  const open = isDirectiveOpen(value);
  if (open) return open.name === "table" ? 0 : 1;
  return isCloserLine(value) ? -1 : 0;
}

/**
 * A raw block whose definitions the body reads: definitions alone, an edited
 * raw block that starts with them and reads back cleanly (normalize's
 * `rawBlock` writes those as blocks, the rest as text), or a raw `table`
 * directive the reader could open. Other directives' content is not raw:
 * only their marker lines are.
 */
function holdsBodyDefinitions(value: string, depth: number): RefMap | null {
  if (keptUnread(value, depth)) return null;
  const lines = value.split("\n").map((text) => ({ text }));
  const n = definitionLines(lines);
  if (n === lines.length && readsAsDefinitions(value)) return definitionsOf(lines);
  if (n === 0 && isDirectiveOpen(lines[0].text)?.name !== "table") return null;
  const read = parseBody(value);
  if (n > 0 && n < lines.length && read.issues.some((i) => !VALIDITY_ONLY.has(i.code))) {
    return null;
  }
  return read.refs;
}

/**
 * Does a raw block of definition lines read as definitions wherever it is
 * written? Its lines keep the indentation they had inside a quote or an item,
 * where a leading tab can be under four columns; only four leading spaces
 * make code everywhere.
 */
export function readsAsDefinitions(value: string): boolean {
  const lines = value.split("\n").map((text) => ({ text }));
  return definitionLines(lines) === lines.length && !/^ {4}/.test(value);
}

/** The definitions of definition lines, read as the reader does: each line unindented. */
function definitionsOf(lines: { text: string }[]): RefMap {
  const out = new Map<string, RefDef>();
  const flat = lines.map((l) => l.text.replace(/^[ \t]+/, "")).join("\n");
  for (const d of parseDefinitions(flat).defs) if (!out.has(d.key)) out.set(d.key, d.def);
  return out;
}

/**
 * Is a raw block one the reader keeps unread, too deep: in `MAX_DEPTH`
 * containers, a line that would open one more (a quote, a list item or a
 * directive) is kept as raw text. Leaves there are still read.
 */
export function keptUnread(value: string, depth: number): boolean {
  if (depth < MAX_DEPTH) return false;
  const first = value.split("\n", 1)[0];
  const t = unindented(first);
  return t !== null && (t.startsWith(">") || listMarkerOf(t) !== null || !!isDirectiveOpen(first));
}

/** Is this node, as the reader made it, a run of link reference definitions? */
export function isDefinitionsNode(node: unknown): boolean {
  return typeof node === "object" && node !== null && definitionNodes.has(node);
}

/** The raw block of a paragraph's first `n` lines, which are definitions. */
function definitionsLeaf(lines: SrcLine[], n: number, heads: boolean): LeafBlock[] {
  if (n === 0) return [];
  const own = lines.slice(0, n);
  const node = rawNode(own);
  definitionNodes.add(node);
  const leaf: LeafBlock = { kind: "leaf", node, lines: own, gap: 0, definitions: true };
  return [heads ? { ...leaf, heads: true } : leaf];
}

function setextLeaf(ctx: Ctx, leaf: PLeaf): LeafBlock[] {
  const textLines = leaf.lines.slice(0, -1);
  // The block parser made no heading of definitions alone, so text is left.
  const n = leaf.afterBox ? 0 : definitionLines(textLines);
  const rest = textLines.slice(n);
  const heading = headingLeaf(
    ctx,
    leaf.lines.slice(n),
    leaf.setext as number,
    splitAttrs(inlineSource(rest)),
    rest,
  );
  return [...definitionsLeaf(leaf.lines, n, true), heading];
}

function paraLeaf(ctx: Ctx, leaf: PLeaf): LeafBlock[] {
  const n = leafDefinitionLines(leaf);
  const lines = leaf.lines.slice(n);
  if (lines.length === 0) return definitionsLeaf(leaf.lines, n, false);
  const source = inlineSource(lines);
  const inl = inlines(ctx, source);
  htmlIssues(ctx, lines, source, inl.html);
  const node: BlockContent = { type: "paragraph", children: inl.nodes };
  return [
    ...definitionsLeaf(leaf.lines, n, true),
    { kind: "leaf", node, lines, gap: 0, text: inl.text, ids: inl.ids },
  ];
}

function fenceLeaf(ctx: Ctx, leaf: PLeaf): LeafBlock {
  const first = leaf.lines[0];
  const run = leaf.fence as string;
  const opener = unindented(first.text, first.col) ?? "";
  const info = unescapeString(trimBlanks(opener.slice(run.length)));
  ctx.reads.push(info);
  const end = leaf.closed ? leaf.lines.length - 1 : leaf.lines.length;
  const body = leaf.lines.slice(1, end).map((l) =>
    // SPEC 3.1: `\%PMD:` in a fenced code block is the line `%PMD:` (one backslash fewer).
    dropColumns(l.text, l.col, leaf.fenceIndent ?? 0).replace(/^\\(\\*%PMD:)/, "$1"),
  );
  // Split at any whitespace, as the editor's mapping and `normalize` do.
  const space = info.search(/\s/);
  const lang = info ? (space === -1 ? info : info.slice(0, space)) : null;
  const meta = space === -1 ? null : info.slice(space + 1).trim() || null;
  const node: BlockContent = { type: "code", lang, meta, value: body.join("\n") };
  return { kind: "leaf", node, lines: leaf.lines, gap: 0, fence: run, closed: leaf.closed };
}

function indentedCodeLeaf(leaf: PLeaf): LeafBlock {
  const value = leaf.lines.map((l) => dropColumns(l.text, l.col, 4)).join("\n");
  const node: BlockContent = { type: "code", lang: null, meta: null, value };
  return { kind: "leaf", node, lines: leaf.lines, gap: 0 };
}

function tableLeaf(ctx: Ctx, leaf: PLeaf): LeafBlock {
  const table = parseTableLines(
    leaf.lines.map((l) => unindented(l.text, l.col) ?? l.text),
    ctx.refs,
  );
  for (const k of table.refsUsed) ctx.used.add(k);
  pushAll(ctx.reads, table.reads);
  for (const k of table.htmlRows) ctx.issues.push({ line: leaf.lines[k].abs, code: "raw-html" });
  for (const k of table.badRows) ctx.issues.push({ line: leaf.lines[k].abs, code: "bad-table" });
  const asOnce = (c: string) => parseInlines(c.trim(), ctx.refs);
  const node = tableToMdast(table, ctx.asBefore8 ? asOnce : undefined) ?? rawNode(leaf.lines);
  return { kind: "leaf", node, lines: leaf.lines, gap: 0, cells: table.cellTexts, ids: table.ids };
}

function rawLeaf(ctx: Ctx, leaf: PLeaf, marker?: LeafBlock["marker"]): LeafBlock {
  const out: LeafBlock = { kind: "leaf", node: rawNode(leaf.lines), lines: leaf.lines, gap: 0 };
  if (marker) {
    out.marker = marker;
    out.ids = directiveIds(ctx, leaf.lines[0]);
  }
  return out;
}

function toLeaf(ctx: Ctx, leaf: PLeaf): LeafBlock | LeafBlock[] {
  switch (leaf.kind) {
    case "para":
      return paraLeaf(ctx, leaf);
    case "atx":
      return atxLeaf(ctx, leaf);
    case "setext":
      return setextLeaf(ctx, leaf);
    case "fence":
      return fenceLeaf(ctx, leaf);
    case "icode":
      return indentedCodeLeaf(leaf);
    case "table":
      return tableLeaf(ctx, leaf);
    case "rule":
      return { kind: "leaf", node: { type: "thematicBreak" }, lines: leaf.lines, gap: 0 };
    case "leaf":
      return rawLeaf(ctx, leaf, "leaf");
    default:
      return rawLeaf(ctx, leaf);
  }
}

// -- Containers -------------------------------------------------------------------

function firstAbs(b: { lines: SrcLine[] }): number {
  return b.lines[0].abs;
}

function endAbs(b: { lines: SrcLine[] }): number {
  return b.lines[b.lines.length - 1].abs;
}

/** Blank lines before each block, from the line numbers (`start`: the container's first line). */
function setGaps(blocks: { lines: SrcLine[]; gap: number }[], start: number): void {
  let prev = start - 1;
  for (const b of blocks) {
    b.gap = Math.max(0, firstAbs(b) - prev - 1);
    prev = endAbs(b);
  }
}

function hasInnerBlank(children: PmdBlock[]): boolean {
  return children.slice(1).some((c) => c.gap > 0);
}

function itemOf(ctx: Ctx, it: PCont, frame: Line[]): PmdItem {
  const children = toBlocks(ctx, it, it.startAbs);
  const node: ListItem = {
    type: "listItem",
    spread: hasInnerBlank(children),
    children: children.map((c) => c.node) as ListItem["children"],
  };
  if (it.box) node.checked = it.box.checked;
  return {
    box: it.box,
    marker: it.marker as string,
    contentCol: it.contentCol as number,
    lines: frameSlice(frame, it.startAbs, it.endAbs),
    content: frameSlice(it.frame, it.startAbs, it.endAbs),
    gap: 0,
    children,
    node,
  };
}

function listOf(ctx: Ctx, list: PCont, frame: Line[]): ListBlock {
  const items = list.children.map((it) => itemOf(ctx, it as PCont, frame));
  setGaps(items, list.startAbs);
  const spread = items.some((it, k) => (k > 0 && it.gap > 0) || it.node.spread === true);
  const node: List = {
    type: "list",
    ordered: list.ordered === true,
    start: list.ordered ? (list.start ?? 1) : null,
    spread,
    children: items.map((it) => it.node),
  };
  return {
    kind: "list",
    node,
    lines: frameSlice(frame, list.startAbs, list.endAbs),
    gap: 0,
    items,
  };
}

function quoteOf(ctx: Ctx, q: PCont, frame: Line[]): QuoteBlock {
  const children = toBlocks(ctx, q, q.startAbs);
  const node = { type: "blockquote", children: children.map((c) => c.node) } as BlockContent;
  return { kind: "quote", node, lines: frameSlice(frame, q.startAbs, q.endAbs), gap: 0, children };
}

/** Ids the blocks declare, at any depth (a quote or list holds its blocks' ids). */
function collectIds(blocks: PmdBlock[]): string[] {
  return blocks.flatMap((b): string[] => {
    if (b.kind === "quote") return [...(b.ids ?? []), ...collectIds(b.children)];
    if (b.kind === "list")
      return [...(b.ids ?? []), ...b.items.flatMap((it) => collectIds(it.children))];
    return b.ids ?? [];
  });
}

/** A `table` directive's own table, of its inner blocks: the first one. */
export function ownTable(inner: readonly PmdBlock[]): LeafBlock | undefined {
  return inner.find((c): c is LeafBlock => c.kind === "leaf" && c.cells !== undefined);
}

/**
 * A `:::` directive. A `table` directive is carried whole as one raw block; any
 * other directive's marker lines are raw blocks and its content is read as
 * ordinary blocks in the same container (directive content is not indented),
 * so a note's prose stays editable.
 */
function directiveOf(ctx: Ctx, d: PCont, frame: Line[]): PmdBlock[] {
  const open = d.openLine as Line;
  const children = toBlocks(ctx, d, d.startAbs + 1);
  const close = d.closeLine ?? null;
  if (d.name === "table") {
    const lines = frameSlice(frame, d.startAbs, d.endAbs);
    return [
      {
        kind: "leaf",
        node: rawNode(lines),
        lines,
        gap: 0,
        cells: ownTable(children)?.cells,
        ids: [...directiveIds(ctx, open), ...collectIds(children)],
        inner: children,
      },
    ];
  }
  const out: PmdBlock[] = [
    {
      kind: "leaf",
      node: rawNode([open]),
      lines: [open],
      gap: 0,
      marker: "open",
      ids: directiveIds(ctx, open),
    },
  ];
  pushAll(out, children);
  if (close)
    out.push({ kind: "leaf", node: rawNode([close]), lines: [close], gap: 0, marker: "close" });
  return out;
}

function blocksOf(ctx: Ctx, n: PNode, frame: Line[]): PmdBlock[] {
  if (n.t === "leaf") return ([] as LeafBlock[]).concat(toLeaf(ctx, n));
  if (n.kind === "quote") return [quoteOf(ctx, n, frame)];
  if (n.kind === "list") return [listOf(ctx, n, frame)];
  return directiveOf(ctx, n, frame);
}

function toBlocks(ctx: Ctx, c: PCont, start: number): PmdBlock[] {
  const out = c.children.flatMap((n) => blocksOf(ctx, n, c.frame));
  setGaps(out, start);
  return out;
}

/** The string fields each mdast node type carries text in (scoped by type, not by name at any depth). */
const NUL_FIELDS: Record<string, readonly string[]> = {
  text: ["value"],
  inlineCode: ["value"],
  html: ["value"],
  code: ["value", "lang", "meta"],
  image: ["alt", "url", "title"],
  link: ["url", "title"],
};

/**
 * CommonMark 2.3: U+0000 reads as U+FFFD. Done on what was read, not the
 * source, so lines a save copies from disk keep their bytes.
 */
function replaceNulIn(b: PmdBlock): void {
  replaceNul(b.node);
  if (b.kind === "leaf") {
    if (b.text !== undefined) b.text = b.text.replace(/\0/g, "\uFFFD");
    if (b.cells) b.cells = b.cells.map((c) => c.replace(/\0/g, "\uFFFD"));
    b.inner?.forEach(replaceNulIn);
  } else if (b.kind === "list") {
    for (const it of b.items) it.children.forEach(replaceNulIn);
  } else b.children.forEach(replaceNulIn);
}

function replaceNul(node: unknown): void {
  const n = node as Record<string, unknown>;
  for (const f of NUL_FIELDS[n.type as string] ?? []) {
    if (typeof n[f] === "string") n[f] = (n[f] as string).replace(/\0/g, "\uFFFD");
  }
  if (Array.isArray(n.children)) for (const c of n.children) replaceNul(c);
}

interface FoundDefinition {
  key: string;
  def: RefDef;
  line: number;
}

/** A paragraph's (or setext heading's text's) definitions, with their lines. */
function leafDefinitions(leaf: PLeaf): FoundDefinition[] {
  const lines = leaf.kind === "setext" ? leaf.lines.slice(0, -1) : leaf.lines;
  if (leaf.afterBox || definitionLines(lines) === 0) return [];
  const content = lines.map((l) => l.text.replace(/^[ \t]+/, "")).join("\n");
  let at = 0;
  let line = 0;
  return parseDefinitions(content).defs.map((d) => {
    const found = { key: d.key, def: d.def, line: lines[line].abs };
    for (; at < d.end; at++) if (content[at] === "\n") line++;
    return found;
  });
}

/** Every definition of the body, in document order. */
function collectDefinitions(c: PCont, out: FoundDefinition[]): void {
  for (const n of c.children) {
    if (n.t === "cont") collectDefinitions(n, out);
    else if (n.kind === "para" || n.kind === "setext") pushAll(out, leafDefinitions(n));
  }
}

/** Parse a body section's text into blocks. Line 1 is the first body line. */
export function parseBody(body: string, opts: ParseBodyOptions = {}): ParseBodyResult {
  const { root, issues } = parseTree(body);
  const found: FoundDefinition[] = [];
  collectDefinitions(root, found);
  const own = new Map<string, RefDef>();
  const defIssues: PmdIssue[] = [];
  const firstLine = new Map<string, number>();
  for (const f of found) {
    if (own.has(f.key)) defIssues.push({ line: f.line, code: "duplicate-definition" });
    else {
      own.set(f.key, f.def);
      firstLine.set(f.key, f.line);
    }
  }
  const ctx: Ctx = {
    issues: [],
    refs: opts.refs ?? own,
    used: new Set(),
    reads: [],
    asBefore8: opts.asBefore8,
  };
  const blocks = toBlocks(ctx, root, 1);
  if (body.includes("\0")) blocks.forEach(replaceNulIn);
  if (opts.refs === undefined) {
    for (const [key, line] of firstLine) {
      if (!ctx.used.has(key)) defIssues.push({ line, code: "unused-definition" });
    }
  } else defIssues.length = 0;
  const all = [...issues, ...ctx.issues, ...defIssues].sort((a, b) => a.line - b.line);
  return { blocks, issues: all, refs: ctx.refs, used: ctx.used, reads: ctx.reads };
}
