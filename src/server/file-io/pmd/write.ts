/**
 * PMD writer: mdast → PMD body lines, for blocks the user or Claude changed.
 * Unchanged blocks never come through here; `save.ts` writes them from their
 * original source.
 *
 * Written by hand rather than through remark-stringify, whose output PMD reads
 * differently: it emits character references (`&#x20;`), which PMD reads as
 * literal text; `*` and `1)` list markers, which PMD rejects or reads as text;
 * and it leaves `::: x`, `:name[`, `{.x}` and `%PMD:` unescaped where PMD reads
 * them as constructs.
 *
 * Marks PMD has no syntax for (strikethrough and the like) are written as their
 * text; the caller reports that once.
 */
import type {
  BlockContent,
  Code,
  Heading,
  Image,
  List,
  ListItem,
  PhrasingContent,
  Table,
} from "mdast";
import {
  absentMarkChar,
  isAnySpace,
  isLineSpace,
  isSpaceOrTab,
  replaceBreakRuns,
  trimBy,
  trimEndBy,
  trimStartBy,
} from "./space.js";

export interface WriteReport {
  /** Text whose formatting PMD cannot express was written plain. */
  droppedMarks: boolean;
}

interface Ctx {
  report: WriteReport;
  inTable: boolean;
  /** In heading text a `{` could start an attribute block (SPEC 3.2). */
  inHeading?: boolean;
  /** In a paragraph: a raw run's line ends are written as this marker (`rawBreakFor`). */
  rawBreak?: string;
}

/**
 * A character to stand for a line end inside a raw run while a paragraph is
 * written, so the line-start escape and whitespace tidying leave the run's
 * later lines byte for byte (the reader lets a run span lines such as
 * `2. second`). It is restored before the lines are returned, so it must not
 * occur in the paragraph itself: the first private-use character that does
 * not is taken (text may hold one, an icon-font glyph say), else another
 * absent character.
 */
function rawBreakFor(children: PhrasingContent[]): string {
  const mark = absentMarkChar(JSON.stringify(children));
  if (mark !== null) return mark;
  // Every BMP character in one paragraph: no marker left,
  // so raw runs are written as-is (a later line may then be escaped).
  return "\n";
}

const ALWAYS_ESCAPE = /[\\*`[\]]/;

function escapeChar(value: string, i: number, ctx: Ctx): boolean {
  const c = value[i];
  if (ALWAYS_ESCAPE.test(c)) return true;
  if (c === "|") return ctx.inTable;
  if (c === "{") return ctx.inHeading === true;
  if (c === ":") {
    // An inline directive starts at a colon not preceded by a letter, digit
    // or colon and followed by a lowercase name (SPEC 3.3).
    const prev = i === 0 ? "" : value[i - 1];
    return !/[A-Za-z0-9:]/.test(prev) && /[a-z]/.test(value[i + 1] ?? "");
  }
  return false;
}

function escapeText(value: string, ctx: Ctx): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    out += escapeChar(value, i, ctx) ? `\\${value[i]}` : value[i];
  }
  return out;
}

function codeSpan(value: string): string {
  let n = 1;
  for (const m of value.matchAll(/`+/g)) n = Math.max(n, m[0].length + 1);
  const fence = "`".repeat(n);
  return `${fence}${value.replace(/\n/g, " ")}${fence}`;
}

function escapeUrl(url: string): string {
  return url.replace(/[\\()]/g, (c) => `\\${c}`).replace(/\s/g, "%20");
}

/** An image as PMD source; the reader keeps it as this exact raw run. */
export function imageSource(node: Image, inTable = false): string {
  const alt = escapeText(node.alt ?? "", { report: newReport(), inTable });
  const url = inTable ? escapeUrl(node.url).replace(/\|/g, "%7C") : escapeUrl(node.url);
  return `![${alt}](${url})`;
}

/**
 * A link with no visible text (`text` is blank) as PMD source: the reader
 * keeps it as this exact raw run, since the editor's link mark has nothing to
 * sit on.
 */
export function blankLinkSource(url: string, text: string, inTable = false): string {
  const target = inTable ? escapeUrl(url).replace(/\|/g, "%7C") : escapeUrl(url);
  return `[${text.replace(/\s/g, " ")}](${target})`;
}

/** A URL as it reads back once written (`escapeUrl` encodes whitespace). */
export function pmdUrl(url: string): string {
  return url.replace(/\s/g, "%20");
}

/**
 * Do the written parts end in a `!` that no backslash escapes? An even run of
 * backslashes before it escapes only itself. Reads back from the end of the
 * parts only (a joined string would be flattened at every check), so checking
 * before every link stays linear in the paragraph.
 */
function endsWithBareBang(parts: string[]): boolean {
  let p = parts.length - 1;
  while (p >= 0 && parts[p] === "") p--;
  if (p < 0 || !parts[p].endsWith("!")) return false;
  let slashes = 0;
  let k = parts[p].length - 2;
  while (p >= 0) {
    const part = parts[p];
    while (k >= 0 && part[k] === "\\") {
      slashes++;
      k--;
    }
    if (k >= 0) break;
    p--;
    k = p >= 0 ? parts[p].length - 1 : -1;
  }
  return slashes % 2 === 0;
}

/** `*x*` with any edge whitespace moved outside the delimiters. */
function wrapMark(inner: string, delim: string): string {
  const end = trimEndBy(inner, isAnySpace).length;
  const core = trimStartBy(inner.slice(0, end), isAnySpace);
  if (core === "") return inner;
  const start = end - core.length;
  return `${inner.slice(0, start)}${delim}${core}${delim}${inner.slice(end)}`;
}

/**
 * Adjacent text nodes (left when a mark PMD has no form for was dropped) as
 * one, so an escape that depends on the next character (a colon before a
 * lowercase name) sees across the seam.
 */
function joinText(nodes: PhrasingContent[]): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  for (const n of nodes) {
    const prev = out[out.length - 1];
    if (prev?.type === "text" && n.type === "text") {
      out[out.length - 1] = { type: "text", value: prev.value + n.value };
    } else {
      out.push(n);
    }
  }
  return out;
}

/**
 * Join written siblings, escaping where two would run together: a `!` right
 * before a link would make it an image, and a `{` right after an inline
 * directive would become its attribute block.
 */
function writeChildren(children: PhrasingContent[], ctx: Ctx): string {
  const out: string[] = [];
  const nodes = joinText(children);
  nodes.forEach((n, k) => {
    let w = writeInline(n, ctx);
    const prev = nodes[k - 1];
    // A `!` before a link, or before a raw run that starts as one, would
    // make it an image.
    const linkLike = n.type === "link" || (n.type === "html" && n.value.startsWith("["));
    if (linkLike && endsWithBareBang(out)) {
      let p = out.length - 1;
      while (out[p] === "") p--;
      out[p] = `${out[p].slice(0, -1)}\\!`;
    }
    if (
      n.type === "text" &&
      prev?.type === "html" &&
      prev.value.startsWith(":") &&
      w.startsWith("{")
    ) {
      w = `\\${w}`;
    }
    out.push(w);
  });
  return out.join("");
}

function writeInline(node: PhrasingContent, ctx: Ctx): string {
  switch (node.type) {
    case "text":
      return escapeText(node.value, ctx);
    case "emphasis":
      return wrapMark(writeChildren(node.children, ctx), "*");
    case "strong":
      return wrapMark(writeChildren(node.children, ctx), "**");
    case "inlineCode":
      return codeSpan(node.value);
    case "link":
      return `[${writeChildren(node.children, ctx)}](${escapeUrl(node.url)})`;
    case "break":
      return ctx.inTable ? " " : "\\\n";
    case "html":
      return ctx.rawBreak ? node.value.split("\n").join(ctx.rawBreak) : node.value;
    case "image":
      return imageSource(node, ctx.inTable);
    default:
      return writeOther(node, ctx);
  }
}

function writeOther(node: PhrasingContent, ctx: Ctx): string {
  ctx.report.droppedMarks = true;
  if ("children" in node) return writeChildren(node.children as PhrasingContent[], ctx);
  if ("value" in node && typeof node.value === "string") return escapeText(node.value, ctx);
  return "";
}

/**
 * Escape what would start a block at the beginning of a paragraph line, and
 * drop indentation (an indented line is an error in PMD).
 */
function escapeLineStart(line: string): string {
  const t = line.replace(/^[ \t]+/, "");
  if (/^(#{1,6}( |$)|>|- |-$|---$|\||:{2,}|%PMD:|\+ )/.test(t)) return `\\${t}`;
  const ord = /^(\d{1,9})\.( |$)/.exec(t);
  if (ord) return `${ord[1]}\\${t.slice(ord[1].length)}`;
  return t;
}

function writeParagraph(children: PhrasingContent[], ctx: Ctx): string[] {
  const rawBreak = rawBreakFor(children);
  // Only spaces, tabs and line ends: the reader keeps a no-break space at a
  // block's edge.
  const text = trimBy(
    replaceBreakRuns(writeChildren(children, { ...ctx, rawBreak }), isLineSpace, "\n"),
    isLineSpace,
  );
  if (text === "") return [];
  return text.split("\n").flatMap((line) => escapeLineStart(line).split(rawBreak));
}

function writeHeading(node: Heading, ctx: Ctx): string[] {
  // A trailing attribute block (`{#id}`) is a raw run; text typed after it
  // would turn it into heading text (SPEC 3.2), so it is always written last.
  const attrs = node.children.filter((c) => c.type === "html" && c.value.startsWith("{"));
  const prose = node.children.filter((c) => !attrs.includes(c));
  const text = trimBy(
    replaceBreakRuns(writeChildren(prose, { ...ctx, inHeading: true }), isLineSpace, " "),
    isSpaceOrTab,
  );
  const tail = attrs.map((a) => (a as { value: string }).value).join(" ");
  const parts = [text, tail].filter((p) => p !== "");
  return [`${"#".repeat(node.depth)} ${parts.join(" ")}`];
}

function writeCode(node: Code): string[] {
  const lines = node.value === "" ? [] : node.value.split("\n");
  let n = 3;
  while (lines.some((l) => l === "`".repeat(n))) n++;
  const fence = "`".repeat(n);
  // Meta without a language would be read as the language: it is dropped in
  // normalization, so only a language leads the info string.
  const info = node.lang ? [node.lang, node.meta].filter((x) => x).join(" ") : "";
  // SPEC 3.1: a code line that begins with backslashes then `%PMD:` holds one
  // backslash fewer, so one more is written.
  const body = lines.map((l) => (/^\\*%PMD:/.test(l) ? `\\${l}` : l));
  return [`${fence}${info}`, ...body, fence];
}

function prefixLines(lines: string[], first: string, rest: string): string[] {
  return lines.map((l, k) => {
    // A list marker keeps its trailing space even on an empty first line: a
    // bare `-` or `1.` is a paragraph, not an item.
    if (k === 0) return first + l;
    return l === "" ? rest.trimEnd() : rest + l;
  });
}

function joinBlocks(groups: string[][], blank: boolean): string[] {
  const out: string[] = [];
  for (const g of groups) {
    if (g.length === 0) continue;
    if (out.length > 0 && blank) out.push("");
    out.push(...g);
  }
  return out;
}

export function listMarker(list: List, index: number): string {
  return list.ordered ? `${(list.start ?? 1) + index}. ` : "- ";
}

function writeItemContent(item: ListItem, ctx: Ctx): string[] {
  const groups = item.children.map((c) => writeBlockCtx(c as BlockContent, ctx));
  return joinBlocks(groups, item.spread === true);
}

/** Lay an item's content lines under its marker, indented by its width. */
export function itemLines(marker: string, content: string[]): string[] {
  // An empty item keeps its marker's trailing space: a bare `-` is a paragraph.
  if (content.length === 0) return [marker];
  return prefixLines(content, marker, " ".repeat(marker.length));
}

function writeList(node: List, ctx: Ctx): string[] {
  const groups = node.children.map((item, k) =>
    itemLines(listMarker(node, k), writeItemContent(item, ctx)),
  );
  return joinBlocks(groups, node.spread === true);
}

/** A cell of dashes (`-`, `:-:`) would make its row read as the delimiter row. */
function escapeDelimiterCell(cell: string): string {
  return /^:?-+:?$/.test(cell) ? `\\${cell}` : cell;
}

function writeTable(node: Table, ctx: Ctx): string[] {
  const cellCtx = { ...ctx, inTable: true };
  const row = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const cells = (r: Table["children"][number]) =>
    r.children.map((c) =>
      escapeDelimiterCell(
        replaceBreakRuns(writeChildren(c.children, cellCtx), isAnySpace, " ").trim(),
      ),
    );
  const width = node.children[0]?.children.length ?? 0;
  const align = Array.from({ length: width }, (_, k) => node.align?.[k] ?? null);
  const delim = align.map((a) =>
    a === "left" ? ":--" : a === "right" ? "--:" : a === "center" ? ":-:" : "--",
  );
  const [head, ...body] = node.children;
  if (!head) return [];
  return [row(cells(head)), `|${delim.join("|")}|`, ...body.map((r) => row(cells(r)))];
}

function writeQuote(children: BlockContent[], ctx: Ctx): string[] {
  const inner = joinBlocks(
    children.map((c) => writeBlockCtx(c, ctx)),
    true,
  );
  // A quote with nothing in it is a lone `>`, as the reader reads one.
  return inner.length === 0 ? [">"] : quoteLines(inner);
}

export function quoteLines(inner: string[]): string[] {
  return inner.map((l) => (l === "" ? ">" : `> ${l}`));
}

function writeBlockCtx(node: BlockContent, ctx: Ctx): string[] {
  switch (node.type) {
    case "paragraph":
      return writeParagraph(node.children, ctx);
    case "heading":
      return writeHeading(node, ctx);
    case "code":
      return writeCode(node);
    case "blockquote":
      return writeQuote(node.children as BlockContent[], ctx);
    case "list":
      return writeList(node, ctx);
    case "table":
      return writeTable(node, ctx);
    case "thematicBreak":
      return ["---"];
    case "html":
      return node.value.split("\n");
    default:
      return writeOtherBlock(node, ctx);
  }
}

function writeOtherBlock(node: BlockContent, ctx: Ctx): string[] {
  ctx.report.droppedMarks = true;
  if ((node.type as string) === "image") {
    return writeParagraph([node as unknown as PhrasingContent], ctx);
  }
  if ("children" in node) {
    return joinBlocks(
      (node.children as BlockContent[]).map((c) => writeBlockCtx(c, ctx)),
      true,
    );
  }
  if ("value" in node && typeof node.value === "string")
    return writeParagraph([{ type: "text", value: node.value }], ctx);
  return [];
}

/** Write one block as PMD lines (relative to its container). */
export function writeBlock(node: BlockContent, report: WriteReport): string[] {
  return writeBlockCtx(node, { report, inTable: false });
}

export function newReport(): WriteReport {
  return { droppedMarks: false };
}

/** For callers that write an item's content outside a whole-list write. */
export function writeItemBlocks(item: ListItem, report: WriteReport): string[] {
  return writeItemContent(item, { report, inTable: false });
}
