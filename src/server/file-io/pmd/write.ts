/**
 * PMD writer: mdast → PMD body lines, for blocks the user or Claude changed.
 * Unchanged blocks never come through here; `save.ts` writes them from their
 * original source.
 *
 * Written by hand rather than through remark-stringify, which leaves
 * `::: x`, `:name[`, `{.x}`, `|` rows and `%PMD:` unescaped where PMD reads
 * them as constructs. Everything written is read back by the same reader
 * before a save goes through (`save.ts`), so an escape missed here costs a
 * refused save, never a file that reads otherwise.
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
import { isCloserLine, isDirectiveOpen, isLeafDirective } from "./block-starts.js";
import { matchEntity } from "./entities.js";
import { htmlBlockStart } from "./html.js";
import { parseInlines } from "./inlines.js";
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
  /** Bullets or delimiters of the lists beside the next list, which it must not reuse. */
  listAvoid?: string;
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

const ALWAYS_ESCAPE = /[\\*_`[\]]/;

/** Would a `&` here be read as a character written by name or number? */
function startsEntity(value: string, i: number): boolean {
  return value[i] === "&" && matchEntity(value, i) !== null;
}

function escapeChar(value: string, i: number, ctx: Ctx): boolean {
  const c = value[i];
  if (ALWAYS_ESCAPE.test(c)) return true;
  if (c === "&") return startsEntity(value, i);
  // A `<` before anything but whitespace could start an address or HTML.
  if (c === "<") return !/^[ \t\n]?$/.test(value[i + 1] ?? "");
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
  const v = value.replace(/\n/g, " ");
  // A span that starts and ends with a space loses one of each when read:
  // one more is written on each side. So is one that starts or ends with a
  // backtick, which would otherwise join the fence's run.
  const spaced = v.length >= 2 && v.startsWith(" ") && v.endsWith(" ") && /[^ ]/.test(v);
  const pad = spaced || v.startsWith("`") || v.endsWith("`") ? " " : "";
  return `${fence}${pad}${v}${pad}${fence}`;
}

/** Whitespace and control characters in a target, as they are written (percent-encoded). */
function encodeUrlChars(url: string): string {
  return url.replace(/[\s\x00-\x1f\x7f]/g, (c) =>
    c === " " || (/\s/.test(c) && c.charCodeAt(0) > 0x7f)
      ? encodeURIComponent(c)
      : `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
}

function escapeUrl(url: string): string {
  // An empty target is written between `<` and `>`.
  if (url === "") return "<>";
  let out = "";
  const enc = encodeUrlChars(url);
  for (let i = 0; i < enc.length; i++) {
    const c = enc[i];
    out += /[\\()<>]/.test(c) || startsEntity(enc, i) ? `\\${c}` : c;
  }
  return out;
}

/**
 * A link title as written: between double quotes, `"` and `\` and `&`
 * escaped, and in a table cell `|` too, which would otherwise end the cell.
 */
function titleSource(title: string | null | undefined, inTable: boolean): string {
  if (!title) return "";
  let out = "";
  for (let i = 0; i < title.length; i++) {
    const c = title[i];
    const escaped = c === '"' || c === "\\" || (inTable && c === "|") || startsEntity(title, i);
    out += escaped ? `\\${c}` : c;
  }
  return ` "${out.replace(/[ \t]*\n[ \t]*/g, " ")}"`;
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

/** A URL as it reads back once written (`escapeUrl` encodes whitespace and control characters). */
export function pmdUrl(url: string): string {
  return encodeUrlChars(url);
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

const WS = /^[\t\n\f\r\p{Zs}]$/u;
const PUNCT = /^[\p{P}\p{S}]$/u;

/** Can a run of `*` between `before` and `after` open (or, with the sides swapped, close)? */
function flanks(before: string | undefined, after: string | undefined): boolean {
  const ws = (c: string | undefined) => c === undefined || WS.test(c);
  const punct = (c: string | undefined) => c !== undefined && PUNCT.test(c);
  return !ws(after) && (!punct(after) || ws(before) || punct(before));
}

function lastChar(s: string): string | undefined {
  if (s === "") return undefined;
  // A surrogate pair is one character: take both halves.
  const pair = s.length > 1 && /[\uDC00-\uDFFF]/.test(s[s.length - 1]);
  const at = pair && /[\uD800-\uDBFF]/.test(s[s.length - 2]) ? s.length - 2 : s.length - 1;
  return String.fromCodePoint(s.codePointAt(at) as number);
}

function firstChar(s: string): string | undefined {
  return s === "" ? undefined : String.fromCodePoint(s.codePointAt(0) as number);
}

/**
 * Emphasis whose `*` runs would not open or close where they stand (SPEC 3.3:
 * `a*"b"*` holds none) is written as its text, and the loss reported.
 */
function unflankedMarks(
  out: string[],
  inners: (string | null)[],
  nodes: PhrasingContent[],
  ctx: Ctx,
  edges?: Edges,
): void {
  // The text on either side of each piece, as far as flanking looks: the
  // last few characters before it (as already decided) and the first after
  // it. Kept as they go, since joining the rest per piece is quadratic.
  const after = edgesAfter(out, edges?.after);
  let tail = edges?.before ?? "";
  out.forEach((w, k) => {
    const inner = inners[k];
    if (inner !== null && inner !== w && !markFlanks(w, tail, after[k])) {
      out[k] = escapeJoins(inner, nodes, k);
      escapeBangBefore(out, k);
      ctx.report.droppedMarks = true;
    }
    // Three characters judge the last one and any escape before it.
    if (out[k] !== "") tail = (tail + out[k]).slice(-3);
  });
}

/**
 * Do a mark's `*` runs open and close where they stand, with `tail` the text
 * before it and `next` the first character after it?
 */
function markFlanks(w: string, tail: string, next: string | undefined): boolean {
  // Flanking is judged on whole delimiter runs: a mark around a mark
  // (`***x***`) is one run of three on each side.
  const lead = w.indexOf("*");
  let open = lead;
  while (w[open] === "*") open++;
  const end = w.lastIndexOf("*");
  let close = end;
  while (close > open && w[close] === "*") close--;
  // Characters are judged whole, as the reader does: an emoji is one.
  const before = lead === 0 ? lastChar(tail) : lastChar(w.slice(0, lead));
  const after = end === w.length - 1 ? next : firstChar(w.slice(end + 1));
  // A run that touches a neighbour's run (`*a***b**`) is one run with it.
  const joinsBefore = lead === 0 && /(^|[^\\])\*$/.test(tail);
  const joinsAfter = end === w.length - 1 && next === "*";
  const inside = firstChar(w.slice(open));
  const insideEnd = lastChar(w.slice(0, close + 1));
  return !joinsBefore && !joinsAfter && flanks(before, inside) && flanks(after, insideEnd);
}

/**
 * A mark's text written in its place, with the escapes `writeChildren` gives
 * a piece where it meets its neighbours: the marks around it no longer stand
 * between it and a link after it, or an inline directive before it.
 */
function escapeJoins(inner: string, nodes: PhrasingContent[], k: number): string {
  let w = inner;
  const next = nodes[k + 1];
  if (next && isLinkLike(next) && endsWithBareBang([w])) w = `${w.slice(0, -1)}\\!`;
  if (isInlineDirective(nodes[k - 1]) && w.startsWith("{")) w = `\\${w}`;
  return w;
}

/**
 * A dropped mark whose text starts as a link (`[`) now meets a `!` written
 * just before the mark, which would make that link an image: escape the `!`.
 */
function escapeBangBefore(out: string[], k: number): void {
  if (!out[k].startsWith("[")) return;
  let p = k - 1;
  while (p >= 0 && out[p] === "") p--;
  if (p >= 0 && endsWithBareBang([out[p]])) out[p] = `${out[p].slice(0, -1)}\\!`;
}

/** A link, or a raw run that starts as one: a `!` before it makes an image. */
function isLinkLike(n: PhrasingContent): boolean {
  return n.type === "link" || (n.type === "html" && n.value.startsWith("["));
}

/** An inline directive, which a `{` right after takes as its attribute block. */
function isInlineDirective(n: PhrasingContent | undefined): boolean {
  return n?.type === "html" && n.value.startsWith(":");
}

/** The characters just outside a run of pieces, which flanking at its edges sees. */
interface Edges {
  before?: string;
  after?: string;
}

/** Link text sits between `[` and `]`. */
const BRACKETS: Edges = { before: "[", after: "]" };

/** For each piece, the first character of all the pieces after it. */
function edgesAfter(out: string[], end = ""): (string | undefined)[] {
  const res: (string | undefined)[] = new Array(out.length);
  let head = end;
  for (let k = out.length - 1; k >= 0; k--) {
    res[k] = firstChar(head);
    if (out[k] !== "") head = (out[k] + head).slice(0, 2);
  }
  return res;
}

/**
 * Join written siblings, escaping where two would run together: a `!` right
 * before a link would make it an image, and a `{` right after an inline
 * directive would become its attribute block.
 */
function writeChildren(children: PhrasingContent[], ctx: Ctx, edges?: Edges): string {
  const out: string[] = [];
  const inners: (string | null)[] = [];
  const nodes = joinText(children);
  nodes.forEach((n, k) => {
    const marked = n.type === "emphasis" || n.type === "strong";
    const inner = marked ? writeChildren(n.children, ctx) : null;
    inners.push(inner);
    let w =
      inner === null ? writeInline(n, ctx) : wrapMark(inner, n.type === "strong" ? "**" : "*");
    const prev = nodes[k - 1];
    // A `!` before a link, or before a raw run that starts as one, would
    // make it an image.
    if (isLinkLike(n) && endsWithBareBang(out)) {
      let p = out.length - 1;
      while (out[p] === "") p--;
      out[p] = `${out[p].slice(0, -1)}\\!`;
    }
    if (n.type === "text" && isInlineDirective(prev) && w.startsWith("{")) {
      w = `\\${w}`;
    }
    out.push(w);
  });
  unflankedMarks(out, inners, nodes, ctx, edges);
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
      return `[${writeChildren(node.children, ctx, BRACKETS)}](${escapeUrl(node.url)}${titleSource(node.title, ctx.inTable)})`;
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
 * What would start a block, or underline the line above as a heading, at the
 * beginning of a paragraph line: a heading, a quote, a bullet, a table row, a
 * directive, a section marker, a `~~~` fence, a line of `=` or of `-`.
 */
const LINE_START = /^(#{1,6}([ \t]|$)|>|[-+*]([ \t]|$)|\||:{2,}|%PMD:|~{3,}|=+[ \t]*$|-[- \t]*$)/;

/**
 * Escape what would start a block at the beginning of a paragraph line, and
 * drop indentation (four columns of it would start a code block).
 */
function escapeLineStart(line: string): string {
  const t = line.replace(/^[ \t]+/, "");
  if (LINE_START.test(t)) return `\\${t}`;
  const ord = /^(\d{1,9})[.)]([ \t]|$)/.exec(t);
  if (ord) return `${ord[1]}\\${t.slice(ord[1].length)}`;
  return t;
}

/**
 * The text of inline content with the marks on each stretch of it, as the
 * editor holds them (marks per character, so `***x***` read as emphasis in
 * strong or strong in emphasis is the same). Other nodes count by their
 * text, so only a mark that moved or vanished differs.
 */
function markShape(nodes: readonly PhrasingContent[]): string {
  const runs: [string, string][] = [];
  const walk = (list: readonly PhrasingContent[], em: boolean, strong: boolean) => {
    for (const n of list) {
      if (n.type === "emphasis" || n.type === "strong") {
        walk(n.children, em || n.type === "emphasis", strong || n.type === "strong");
        continue;
      }
      if ("children" in n) {
        walk(n.children as PhrasingContent[], em, strong);
        continue;
      }
      const text = "value" in n && typeof n.value === "string" ? n.value : " ";
      const marks = `${em ? "e" : ""}${strong ? "s" : ""}`;
      const last = runs[runs.length - 1];
      if (last && last[1] === marks) last[0] += text;
      else runs.push([text, marks]);
    }
  };
  walk(nodes, false, false);
  return runs
    .map(([text, marks]) => `${text.replace(/\s+/g, " ")}\u0002${marks}\u0003`)
    .join("")
    .trim();
}

/** Inline content with every emphasis and strong mark taken off. */
function withoutMarks(nodes: readonly PhrasingContent[]): PhrasingContent[] {
  return nodes.flatMap((n): PhrasingContent[] => {
    if (n.type === "emphasis" || n.type === "strong") return withoutMarks(n.children);
    if (n.type === "link") return [{ ...n, children: withoutMarks(n.children) }];
    return [n];
  });
}

/**
 * A paragraph whose `*` runs would pair up other than as written (a mark
 * nested against a neighbour's run, `***x*a*b*`) is written without its
 * emphasis, and the loss reported, rather than read back with marks moved.
 */
function writeParagraph(children: PhrasingContent[], ctx: Ctx): string[] {
  const lines = paragraphLines(children, ctx);
  if (lines.length === 0) return lines;
  const back = parseInlines(lines.map((l) => trimStartBy(l, isSpaceOrTab)).join("\n")).nodes;
  if (markShape(back) === markShape(children)) return lines;
  const plain = withoutMarks(children);
  if (markShape(plain) === markShape(children)) return lines;
  ctx.report.droppedMarks = true;
  return paragraphLines(plain, ctx);
}

function paragraphLines(children: PhrasingContent[], ctx: Ctx): string[] {
  const rawBreak = rawBreakFor(children);
  // Only spaces, tabs and line ends: the reader keeps a no-break space at a
  // block's edge.
  const text = trimBy(
    replaceBreakRuns(writeChildren(children, { ...ctx, rawBreak }), isLineSpace, "\n"),
    isLineSpace,
  );
  if (text === "") return [];
  // Two spaces at the end of a line would be a hard break. Only the text's
  // own line ends are trimmed: a raw run's inner lines (split at
  // `rawBreak`) are kept byte for byte.
  const lines = text.split("\n");
  return lines.flatMap((line, k) => {
    const end = k < lines.length - 1 ? trimEndBy(line, isSpaceOrTab) : line;
    return escapeLineStart(end).split(rawBreak);
  });
}

/** A heading's text: a run of `#` at its end (after a space, or alone) would close the heading. */
function escapeClosingRun(text: string): string {
  const m = /(^|[ \t])(#+)$/.exec(text);
  if (!m) return text;
  const at = m.index + m[1].length;
  return `${text.slice(0, at)}\\${text.slice(at)}`;
}

function writeHeading(node: Heading, ctx: Ctx): string[] {
  // A trailing attribute block (`{#id}`) is a raw run; text typed after it
  // would turn it into heading text (SPEC 3.2), so it is always written last.
  const attrs = node.children.filter((c) => c.type === "html" && c.value.startsWith("{"));
  const prose = node.children.filter((c) => !attrs.includes(c));
  const text = escapeClosingRun(
    trimBy(
      replaceBreakRuns(writeChildren(prose, { ...ctx, inHeading: true }), isLineSpace, " "),
      isSpaceOrTab,
    ),
  );
  const tail = attrs.map((a) => (a as { value: string }).value).join(" ");
  const parts = [text, tail].filter((p) => p !== "");
  return [`${"#".repeat(node.depth)} ${parts.join(" ")}`];
}

/** An info string as written: backslashes and character references escaped. */
function escapeInfo(info: string): string {
  let out = "";
  for (let i = 0; i < info.length; i++) {
    const c = info[i];
    out += c === "\\" || startsEntity(info, i) ? `\\${c}` : c;
  }
  return out;
}

function writeCode(node: Code): string[] {
  const lines = node.value === "" ? [] : node.value.split("\n");
  // Meta without a language would be read as the language: it is dropped in
  // normalization, so only a language leads the info string. An info string
  // after backticks holds no backtick, so one that does takes a tilde fence.
  const info = node.lang ? escapeInfo([node.lang, node.meta].filter((x) => x).join(" ")) : "";
  const ch = info.includes("`") ? "~" : "`";
  // A line of at least as many fence characters (indented up to three
  // spaces, with spaces after) would close the fence: it is made longer.
  const closing = ch === "`" ? /^ {0,3}(`+)[ \t]*$/ : /^ {0,3}(~+)[ \t]*$/;
  let n = 3;
  for (const l of lines) {
    const m = closing.exec(l);
    if (m) n = Math.max(n, m[1].length + 1);
  }
  const fence = ch.repeat(n);
  // SPEC 3.1: a code line that begins with backslashes then `%PMD:` holds one
  // backslash fewer, so one more is written.
  const body = lines.map((l) => (/^\\*%PMD:/.test(l) ? `\\${l}` : l));
  return [`${fence}${info}`, ...body, fence];
}

function prefixLines(lines: string[], first: string, rest: string): string[] {
  return lines.map((l, k) => {
    // A list marker keeps its trailing space even on an empty first line.
    // That is style: a bare `-` or `1.` reads as an empty item too.
    if (k === 0) return first + l;
    return l === "" ? rest.trimEnd() : rest + l;
  });
}

/**
 * Must a blank line part these two blocks even in a tight item? A block of
 * HTML takes in the lines after it up to a blank line; two tables (raw or
 * not), or two quotes, run together into one. A paragraph goes on with, or
 * is made a heading by, what cannot interrupt it: a rule, a list that starts
 * empty or at a number other than 1, raw HTML of type 7 or another raw run,
 * another paragraph. After a list or quote only a lazy line joins the
 * paragraph inside it: another paragraph, or a raw run that starts no block.
 * normalize.ts makes an item loose wherever this holds, so the two read back
 * alike.
 */
export function needsBlank(prev: BlockContent | undefined, next: BlockContent): boolean {
  if (!prev) return false;
  // The reader keeps up to three columns of indent in a block's value.
  if (prev.type === "html" && /^ {0,3}</.test(prev.value)) return true;
  if (isTableLike(prev) && isTableLike(next)) return true;
  if (prev.type === "blockquote" && next.type === "blockquote") return true;
  if (prev.type === "paragraph") return continuesParagraph(next);
  if (prev.type !== "list" && prev.type !== "blockquote") return false;
  return next.type === "paragraph" || (next.type === "html" && !interruptsParagraph(next.value));
}

/** A table, or a raw run of table rows (a table the editor holds as text). */
function isTableLike(n: BlockContent): boolean {
  return n.type === "table" || (n.type === "html" && /^ {0,3}\|/.test(n.value));
}

/** Would `next`, written straight after a paragraph, go on with it (or make it a heading)? */
function continuesParagraph(next: BlockContent): boolean {
  if (next.type === "list") {
    const first = next.children[0];
    const empty = !first || first.children.length === 0;
    return empty || (next.ordered === true && (next.start ?? 1) !== 1);
  }
  if (next.type === "html") return !interruptsParagraph(next.value);
  return next.type === "thematicBreak" || next.type === "paragraph";
}

/** Does a raw block's first line end a paragraph above it: a directive marker or HTML of type 1 to 6? */
function interruptsParagraph(value: string): boolean {
  const line = value.split("\n", 1)[0];
  return (
    isDirectiveOpen(line) !== null ||
    isLeafDirective(line) !== null ||
    isCloserLine(line) ||
    htmlBlockStart(line, true) > 0
  );
}

function joinBlocks(groups: string[][], blank: boolean, nodes?: BlockContent[]): string[] {
  const out: string[] = [];
  let prev: BlockContent | undefined;
  groups.forEach((g, k) => {
    if (g.length === 0) return;
    const node = nodes?.[k];
    const sep = blank || (node !== undefined && needsBlank(prev, node));
    if (out.length > 0 && sep) out.push("");
    out.push(...g);
    prev = node;
  });
  return out;
}

export function listMarker(list: List, index: number, char = listChar(list)): string {
  return list.ordered ? `${(list.start ?? 1) + index}${char} ` : `${char} `;
}

/**
 * A list's bullet (`-`) or number delimiter (`.`), or the other one when the
 * list just before used it: CommonMark joins two lists of one kind that only
 * blank lines part, unless the bullet or delimiter changes.
 */
export function listChar(list: List, avoid = ""): string {
  const options = list.ordered ? [".", ")"] : ["-", "*", "+"];
  return options.find((c) => !avoid.includes(c)) ?? options[0];
}

/** Sibling blocks written in order, each list told the marker of a list just before it. */
function writeSiblings(nodes: BlockContent[], ctx: Ctx): string[][] {
  let prev: BlockContent | undefined;
  let prevChar: string | undefined;
  return nodes.map((node) => {
    const avoid =
      node.type === "list" && prev?.type === "list" && prev.ordered === node.ordered
        ? prevChar
        : undefined;
    const lines = writeBlockCtx(node, { ...ctx, listAvoid: avoid });
    prevChar = node.type === "list" ? listChar(node, avoid) : undefined;
    prev = node;
    return lines;
  });
}

function writeItemContent(item: ListItem, ctx: Ctx): string[] {
  const nodes = item.children as BlockContent[];
  return joinBlocks(writeSiblings(nodes, ctx), item.spread === true, nodes);
}

/**
 * Lay an item's content lines under its marker, indented by `width` columns
 * (the marker's length unless given). A first line that is a rule would make
 * the marker line a rule: the marker then stands alone, the content below it.
 */
export function itemLines(marker: string, content: string[], width = marker.length): string[] {
  // An empty item keeps its marker's trailing space (style: a bare `-` reads
  // as an empty item too).
  if (content.length === 0) return [marker];
  const pad = " ".repeat(width);
  // A first line that makes the marker line a rule with it (`- - -`, an
  // item holding an item holding an empty item) goes below a bare marker.
  const rule = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
  if (rule.test(content[0]) || rule.test(marker + content[0])) {
    return [marker.trimEnd(), ...prefixLines(content, pad, pad)];
  }
  return prefixLines(content, marker, pad);
}

function writeList(node: List, ctx: Ctx): string[] {
  const char = listChar(node, ctx.listAvoid);
  const inner = { ...ctx, listAvoid: undefined };
  const groups = node.children.map((item, k) =>
    itemLines(listMarker(node, k, char), writeItemContent(item, inner)),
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
  const inner = joinBlocks(writeSiblings(children, ctx), true);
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
    return joinBlocks(writeSiblings(node.children as BlockContent[], ctx), true);
  }
  if ("value" in node && typeof node.value === "string")
    return writeParagraph([{ type: "text", value: node.value }], ctx);
  return [];
}

/** Write one block as PMD lines (relative to its container). */
export function writeBlock(node: BlockContent, report: WriteReport, listAvoid?: string): string[] {
  return writeBlockCtx(node, { report, inTable: false, listAvoid });
}

export function newReport(): WriteReport {
  return { droppedMarks: false };
}

/** For callers that write an item's content outside a whole-list write. */
export function writeItemBlocks(item: ListItem, report: WriteReport): string[] {
  return writeItemContent(item, { report, inTable: false });
}
