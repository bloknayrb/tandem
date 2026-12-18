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
import { attrId, parseAttrBlock } from "../../../shared/pmd/attrs.js";
import {
  atxOf,
  isDirectiveOpen,
  isLeafDirective,
  unindented,
} from "../../../shared/pmd/block-starts.js";
import { dropColumns } from "../../../shared/pmd/columns.js";
import { unescapeString } from "../../../shared/pmd/entities.js";
import { inlineDirectiveIds, parseInlines } from "../../../shared/pmd/inlines.js";
import { isSpaceOrTab, trimBy, trimEndBy } from "../../../shared/pmd/space.js";
import {
  type Issue,
  type Line,
  type PCont,
  type PLeaf,
  type PNode,
  parseTree,
} from "./block-parse.js";
import { parseTableLines, tableToMdast } from "./table.js";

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
  code: Issue["code"];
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
  /**
   * A raw `table` directive's content, parsed. Only the comment index walks
   * it (an `at` may name the inner table's first line); every other walker
   * treats the directive as the one raw block it is.
   */
  inner?: PmdBlock[];
  /** A fenced code block: its opening run (e.g. "```" or "~~~~"), and whether a line closed it. */
  fence?: string;
  closed?: boolean;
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
function directiveIds(line: SrcLine): string[] {
  const col = line.col ?? 0;
  const src = (isDirectiveOpen(line.text, col) ?? isLeafDirective(line.text, col))?.[2];
  const block = src === undefined ? null : parseAttrBlock(src, 0);
  const id = block ? attrId(block) : undefined;
  return id ? [id] : [];
}

// -- Leaves -----------------------------------------------------------------------

interface Ctx {
  issues: PmdIssue[];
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

/**
 * Heading text and its attribute block (SPEC 3.2): the block starts at the
 * first `{` that follows a space or opens the text, and runs to the end.
 */
function splitAttrs(content: string): { prose: string; attrs: string | null; id?: string } {
  let brace = content.indexOf("{");
  while (brace > 0 && content[brace - 1] !== " " && content[brace - 1] !== "\t") {
    brace = content.indexOf("{", brace + 1);
  }
  const block = brace === -1 ? null : parseAttrBlock(content, brace);
  if (!block || block.end !== content.length) return { prose: content, attrs: null };
  return { prose: content.slice(0, brace), attrs: content.slice(brace), id: attrId(block) };
}

function headingLeaf(
  ctx: Ctx,
  lines: SrcLine[],
  depth: number,
  source: string,
  sourceLines: SrcLine[],
): LeafBlock {
  const { prose, attrs, id } = splitAttrs(source);
  // The space before an attribute block stays the text's, as written, so a
  // heading made a paragraph keeps the two apart.
  const inl = parseInlines(attrs === null ? trimEndBy(prose, isSpaceOrTab) : prose);
  htmlIssues(ctx, sourceLines, prose, inl.html);
  const children = [...inl.nodes];
  if (attrs !== null) children.push({ type: "html", value: attrs });
  const node: Heading = { type: "heading", depth: depth as Heading["depth"], children };
  const ids = [...(id ? [id] : []), ...inlineDirectiveIds(node)];
  return { kind: "leaf", node, lines, gap: 0, text: inl.text, ids };
}

/** An ATX heading's text: the closing run of `#` (after a space or tab) is no part of it. */
function atxContent(content: string): string {
  // Spaces and tabs only: a no-break space at a heading's edge is its text.
  const { prose, attrs } = splitAttrs(trimBy(content, isSpaceOrTab));
  const closed = trimBy(trimEndBy(prose, isSpaceOrTab).replace(/(^|[ \t])#+$/, "$1"), isSpaceOrTab);
  return attrs === null ? closed : `${closed}${closed === "" ? "" : " "}${attrs}`;
}

function atxLeaf(ctx: Ctx, leaf: PLeaf): LeafBlock {
  const l = leaf.lines[0];
  const atx = atxOf(unindented(l.text, l.col) ?? "") as { depth: number; content: string };
  return headingLeaf(ctx, leaf.lines, atx.depth, atxContent(atx.content), leaf.lines);
}

function setextLeaf(ctx: Ctx, leaf: PLeaf): LeafBlock {
  const textLines = leaf.lines.slice(0, -1);
  return headingLeaf(ctx, leaf.lines, leaf.setext as number, inlineSource(textLines), textLines);
}

function paraLeaf(ctx: Ctx, leaf: PLeaf): LeafBlock {
  const source = inlineSource(leaf.lines);
  const inl = parseInlines(source);
  htmlIssues(ctx, leaf.lines, source, inl.html);
  const node: BlockContent = { type: "paragraph", children: inl.nodes };
  return {
    kind: "leaf",
    node,
    lines: leaf.lines,
    gap: 0,
    text: inl.text,
    ids: inlineDirectiveIds(node),
  };
}

function fenceLeaf(leaf: PLeaf): LeafBlock {
  const first = leaf.lines[0];
  const run = leaf.fence as string;
  const opener = unindented(first.text, first.col) ?? "";
  const info = unescapeString(opener.slice(run.length).trim());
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
  const table = parseTableLines(leaf.lines.map((l) => unindented(l.text, l.col) ?? l.text));
  for (const k of table.htmlRows) ctx.issues.push({ line: leaf.lines[k].abs, code: "raw-html" });
  const node = tableToMdast(table) ?? rawNode(leaf.lines);
  return { kind: "leaf", node, lines: leaf.lines, gap: 0, cells: table.cellTexts, ids: table.ids };
}

function rawLeaf(leaf: PLeaf, marker?: LeafBlock["marker"]): LeafBlock {
  const out: LeafBlock = { kind: "leaf", node: rawNode(leaf.lines), lines: leaf.lines, gap: 0 };
  if (marker) {
    out.marker = marker;
    out.ids = directiveIds(leaf.lines[0]);
  }
  return out;
}

function toLeaf(ctx: Ctx, leaf: PLeaf): LeafBlock {
  switch (leaf.kind) {
    case "para":
      return paraLeaf(ctx, leaf);
    case "atx":
      return atxLeaf(ctx, leaf);
    case "setext":
      return setextLeaf(ctx, leaf);
    case "fence":
      return fenceLeaf(leaf);
    case "icode":
      return indentedCodeLeaf(leaf);
    case "table":
      return tableLeaf(ctx, leaf);
    case "rule":
      return { kind: "leaf", node: { type: "thematicBreak" }, lines: leaf.lines, gap: 0 };
    case "leaf":
      return rawLeaf(leaf, "leaf");
    default:
      return rawLeaf(leaf);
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
  return {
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
    const tableBlock = children.find((c) => c.kind === "leaf" && c.cells !== undefined) as
      | LeafBlock
      | undefined;
    return [
      {
        kind: "leaf",
        node: rawNode(lines),
        lines,
        gap: 0,
        cells: tableBlock?.cells,
        ids: [...directiveIds(open), ...collectIds(children)],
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
      ids: directiveIds(open),
    },
  ];
  out.push(...children);
  if (close)
    out.push({ kind: "leaf", node: rawNode([close]), lines: [close], gap: 0, marker: "close" });
  return out;
}

function blocksOf(ctx: Ctx, n: PNode, frame: Line[]): PmdBlock[] {
  if (n.t === "leaf") return [toLeaf(ctx, n)];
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

/** Parse a body section's text into blocks. Line 1 is the first body line. */
export function parseBody(body: string): ParseBodyResult {
  const { root, issues } = parseTree(body);
  const ctx: Ctx = { issues: [] };
  const blocks = toBlocks(ctx, root, 1);
  if (body.includes("\0")) blocks.forEach(replaceNulIn);
  const all = [...issues, ...ctx.issues].sort((a, b) => a.line - b.line);
  return { blocks, issues: all };
}
