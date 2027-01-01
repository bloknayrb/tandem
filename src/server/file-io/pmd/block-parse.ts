/**
 * The block structure of a PMD body (SPEC 3.1), read line by line as
 * CommonMark 0.31.2 reads its blocks: a stack of open containers (quotes,
 * lists, items, directives), each line matched against them outermost first,
 * then new blocks started where the matching stopped. A line that matches
 * fewer containers than are open can go on with an open paragraph (a lazy
 * line). Tables, attribute blocks and directives are PMD's own.
 *
 * Every line keeps the column its text starts at in the container that holds
 * it, so tab stops stay where CommonMark puts them; a tab that a container's
 * prefix takes part of leaves its other columns as spaces.
 *
 * The result is a tree of parse nodes whose leaves keep their lines; `blocks.ts`
 * turns it into mdast and the save's block records.
 *
 * Linear: each line is matched once per open container; a run of `|` lines is
 * looked ahead once per container.
 */
import {
  atxOf,
  boxOf,
  closesFence,
  directiveLine,
  fenceOpenOf,
  isCloserLine,
  isDirectiveOpen,
  isRule,
  itemIsText,
  type ListMarker,
  listMarkerOf,
  setextLevel,
  startsBlock,
  unindented,
} from "../../../shared/pmd/block-starts.js";
import { dropColumns, isBlankText, leadingSpace } from "../../../shared/pmd/columns.js";
import { htmlBlockEnds, htmlBlockStart } from "../../../shared/pmd/html.js";
import { parseDefinitions } from "../../../shared/pmd/refs.js";
import { headerStart } from "../../../shared/pmd/table.js";

export interface Line {
  text: string;
  /** 1-based line number within the body section. */
  abs: number;
  /** The column the text starts at (tab stops are absolute). */
  col: number;
}

export type IssueCode =
  | "bad-directive"
  | "too-deep"
  | "unclosed-directive"
  | "unclosed-fence"
  | "raw-html";

export interface Issue {
  line: number;
  code: IssueCode;
}

export type LeafKind =
  | "para"
  | "atx"
  | "setext"
  | "fence"
  | "icode"
  | "html"
  | "table"
  | "rule"
  | "raw"
  | "open"
  | "close"
  | "leaf"
  | "rawdir";

export interface PLeaf {
  t: "leaf";
  kind: LeafKind;
  lines: Line[];
  open: boolean;
  /** fence: the opening run; rawdir: the fence it is inside, if any. */
  fence?: string;
  fenceIndent?: number;
  closed?: boolean;
  htmlType?: number;
  /** rawdir: directives still open inside it. */
  rawOpen?: number;
  setext?: 1 | 2;
  /** para: the text after a list item's box, which holds no definitions (SPEC 3.1). */
  afterBox?: boolean;
}

export type ContKind = "root" | "quote" | "list" | "item" | "directive";

export interface PCont {
  t: "cont";
  kind: ContKind;
  parent: PCont | null;
  children: PNode[];
  /** Lines as this container's content sees them (a list or directive shares its parent's). */
  frame: Line[];
  /** Quotes, items and directives around it, itself included (SPEC 5). */
  depth: number;
  startAbs: number;
  endAbs: number;
  /** item: the marker as written, from the line start up to the content. */
  marker?: string;
  /** item: the content's column, counted from where the marker line starts in its container. */
  contentCol?: number;
  startedBlank?: boolean;
  /**
   * item: its box (SPEC 3.1, Boxes): the box as written with the spaces and
   * tabs after it, whether it is ticked, and whether nothing followed it.
   */
  box?: ItemBox;
  /** list */
  ordered?: boolean;
  listKind?: string;
  start?: number | null;
  /** directive */
  name?: string;
  openLine?: Line;
  closeLine?: Line | null;
}

export type PNode = PLeaf | PCont;

export interface ItemBox {
  text: string;
  checked: boolean;
  alone: boolean;
}

export const MAX_DEPTH = 32;

interface State {
  chain: PCont[];
  issues: Issue[];
  lines: string[];
  /** Per container: for a line index, 0 if no table starts there, else its delimiter row's. */
  tables: WeakMap<PCont, Map<number, number>>;
}

function deepest(st: State): PCont {
  return st.chain[st.chain.length - 1];
}

function tipOf(c: PCont): PLeaf | null {
  const last = c.children[c.children.length - 1];
  return last && last.t === "leaf" && last.open ? last : null;
}

function newCont(kind: ContKind, parent: PCont, abs: number, extra: Partial<PCont> = {}): PCont {
  const shares = kind === "list" || kind === "directive";
  const depth = parent.depth + (kind === "list" ? 0 : 1);
  return {
    t: "cont",
    kind,
    parent,
    children: [],
    frame: shares ? parent.frame : [],
    depth,
    startAbs: abs,
    endAbs: abs,
    ...extra,
  };
}

function addLeaf(c: PCont, kind: LeafKind, line: Line, open: boolean, extra: Partial<PLeaf> = {}) {
  const leaf: PLeaf = { t: "leaf", kind, lines: [line], open, ...extra };
  c.children.push(leaf);
  return leaf;
}

// -- Closing -------------------------------------------------------------------

function closeLeaf(st: State, leaf: PLeaf): void {
  if (!leaf.open) return;
  leaf.open = false;
  if (leaf.kind === "fence" && !leaf.closed) {
    st.issues.push({ line: leaf.lines[0].abs, code: "unclosed-fence" });
  }
  // An indented code block, and an HTML block that runs to the end of its
  // container, hold no blank lines at their end.
  if (leaf.kind === "icode" || leaf.kind === "html") {
    while (leaf.lines.length > 1 && isBlankText(leaf.lines[leaf.lines.length - 1].text)) {
      leaf.lines.pop();
    }
  }
}

function closeTip(st: State, c: PCont): void {
  const tip = tipOf(c);
  if (tip) closeLeaf(st, tip);
}

function lastAbs(n: PNode): number {
  if (n.t === "leaf") return n.lines[n.lines.length - 1].abs;
  return n.endAbs;
}

function closeCont(st: State, c: PCont): void {
  closeTip(st, c);
  const last = c.children[c.children.length - 1];
  if (c.kind === "item" || c.kind === "list") {
    c.endAbs = Math.max(c.startAbs, last ? lastAbs(last) : c.startAbs);
  }
  if (c.kind === "directive" && c.closeLine === undefined) {
    c.closeLine = null;
    st.issues.push({ line: c.startAbs, code: "unclosed-directive" });
    c.endAbs = last ? lastAbs(last) : c.startAbs;
  }
}

/** Close the chain down to (not including) index `keep`. */
function closeFrom(st: State, keep: number): void {
  while (st.chain.length - 1 > keep) {
    const c = st.chain.pop() as PCont;
    closeCont(st, c);
  }
}

// -- Continuation --------------------------------------------------------------

/** The line inside a quote's `>`, or null. */
function quoteInner(v: Line): Line | null {
  const lead = leadingSpace(v.text, v.col);
  if (lead.cols > 3 || v.text[lead.chars] !== ">") return null;
  const col = v.col + lead.cols + 1;
  const rest = v.text.slice(lead.chars + 1);
  if (rest[0] === " ") return { text: rest.slice(1), abs: v.abs, col: col + 1 };
  if (rest[0] === "\t") return { text: dropColumns(rest, col, 1), abs: v.abs, col: col + 1 };
  return { text: rest, abs: v.abs, col };
}

/** The line inside an item, or null when it does not go on with the item. */
function itemInner(c: PCont, v: Line): Line | null {
  const w = c.contentCol as number;
  if (isBlankText(v.text)) {
    // An item starts with one blank line at most.
    if (c.children.length === 0 && c.startedBlank) return null;
    return { text: dropColumns(v.text, v.col, w), abs: v.abs, col: v.col + w };
  }
  if (leadingSpace(v.text, v.col).cols < w) return null;
  return { text: dropColumns(v.text, v.col, w), abs: v.abs, col: v.col + w };
}

/** Match the line against the open containers; the last index it matched, and its line there. */
function matchChain(chain: PCont[], v0: Line): { idx: number; v: Line } {
  let v = v0;
  for (let k = 1; k < chain.length; k++) {
    const c = chain[k];
    let next: Line | null = v;
    if (c.kind === "quote") next = quoteInner(v);
    else if (c.kind === "item") next = itemInner(c, v);
    if (next === null) return { idx: k - 1, v };
    v = next;
  }
  return { idx: chain.length - 1, v };
}

/** Record a line in the frames of the containers it reached. */
function recordFrames(st: State, upTo: number, views: Line[]): void {
  for (let k = 0; k <= upTo; k++) {
    const c = st.chain[k];
    if (c.kind === "root" || c.kind === "quote" || c.kind === "item") c.frame.push(views[k]);
    c.endAbs = views[k].abs;
  }
}

function viewsOf(st: State, v0: Line, idx: number): Line[] {
  const views: Line[] = [v0];
  let v = v0;
  for (let k = 1; k <= idx; k++) {
    const c = st.chain[k];
    if (c.kind === "quote") v = quoteInner(v) as Line;
    else if (c.kind === "item") v = itemInner(c, v) as Line;
    views.push(v);
  }
  return views;
}

// -- Tables ----------------------------------------------------------------------

/**
 * Does a table start at line `i` in container `c` (the chain up to it)? Line `i`
 * may read like a block alone (`2. a | b` under a paragraph: GFM takes a paragraph's
 * last line as a header); the lines after it hold a pipe and start no block. The first
 * delimiter row that has a row with as many cells straight above it makes the table,
 * which starts at that row, or higher at the rows above it that start and end with a
 * pipe and have as many cells (its header rows). What is above them is a paragraph
 * (SPEC 3.1). A lazy line is never in the run. A run is scanned once per container.
 */
function tableStartsAt(st: State, upTo: number, i: number, first: string): boolean {
  const c = st.chain[upTo];
  const memo = st.tables.get(c) ?? new Map<number, number>();
  st.tables.set(c, memo);
  if (memo.has(i)) return memo.get(i) !== 0;
  const texts = [{ text: first, deep: false }, ...rowRun(st, upTo, i)];
  const { start, delimiter } = headerStart(texts);
  // Lines before the table's first header row start none. The table takes
  // the lines after it as rows, so none of them is asked again.
  const asked = start === -1 ? texts.length : start + 1;
  for (let k = 0; k < asked; k++) memo.set(i + k, k === start ? i + delimiter : 0);
  return start === 0;
}

/** The lines after `i` in container `upTo` that could be rows above or at a delimiter row. */
function rowRun(st: State, upTo: number, i: number): { text: string; deep: boolean }[] {
  const chain = st.chain.slice(0, upTo + 1);
  const texts: { text: string; deep: boolean }[] = [];
  for (let j = i + 1; j < st.lines.length; j++) {
    const m = matchChain(chain, { text: st.lines[j], abs: j + 1, col: 0 });
    if (m.idx !== upTo) break;
    const t = unindented(m.v.text, m.v.col);
    if (!m.v.text.includes("|") || (t !== null && startsBlock(t, true))) break;
    texts.push({ text: t ?? m.v.text, deep: t === null });
  }
  return texts;
}

/** Does the line end a table: a blank line, an indented one, or one that starts another block? */
function endsTable(v: Line): boolean {
  const t = unindented(v.text, v.col);
  return t === null || isBlankText(t) || startsBlock(t);
}

// -- Starts --------------------------------------------------------------------

interface Ctx {
  st: State;
  /** Index in the chain of the container new blocks go into. */
  at: number;
  v: Line;
  /** Index of the body line. */
  i: number;
}

/** The line index of the delimiter row of the table in `tip`. */
const delimiterLine = (ctx: Ctx, tip: PLeaf): number =>
  ctx.st.tables.get(cont(ctx))?.get(tip.lines[0].abs - 1) ?? 0;

function startsTable(ctx: Ctx, t: string): boolean {
  return t.includes("|") && tableStartsAt(ctx.st, ctx.at, ctx.i, t);
}

/**
 * Does this line start a block where a paragraph could otherwise go on
 * lazily? Any list item and any HTML block may start there; an indented line
 * never does, and a setext underline does not apply. A table does not: a row
 * of a table is not written lazily (SPEC 3.1), so the line goes on with the
 * paragraph, as GitHub Flavored Markdown reads it.
 */
function startsBlockLazily(ctx: Ctx): boolean {
  const t = unindented(ctx.v.text, ctx.v.col);
  if (t === null || t === "") return false;
  // A paragraph is open, so a type 7 line cannot interrupt it: it is lazy text.
  return startsBlock(t, true) || listMarkerOf(t) !== null;
}

/**
 * A line of text that is no directive but starts as one. The format refuses it
 * (`bad-directive`), and so has no pages for the file, until it is written right.
 */
function noteBadDirective(st: State, v: Line): void {
  if (directiveLine(v.text, v.col)?.kind === "bad") {
    st.issues.push({ line: v.abs, code: "bad-directive" });
  }
}

function cont(ctx: Ctx): PCont {
  return ctx.st.chain[ctx.at];
}

/** Open a container here; `inner` is the line as its content sees it. */
function pushCont(ctx: Ctx, c: PCont, inner: Line): void {
  closeFrom(ctx.st, ctx.at);
  closeTip(ctx.st, cont(ctx));
  cont(ctx).children.push(c);
  ctx.st.chain.push(c);
  ctx.at = ctx.st.chain.length - 1;
  if (c.kind === "quote" || c.kind === "item") c.frame.push(inner);
  ctx.v = inner;
}

function leafHere(ctx: Ctx, kind: LeafKind, open: boolean, extra: Partial<PLeaf> = {}): PLeaf {
  closeFrom(ctx.st, ctx.at);
  closeTip(ctx.st, cont(ctx));
  return addLeaf(cont(ctx), kind, ctx.v, open, extra);
}

function tooDeep(ctx: Ctx): void {
  ctx.st.issues.push({ line: ctx.v.abs, code: "too-deep" });
  leafHere(ctx, "raw", false);
}

function startQuote(ctx: Ctx): boolean {
  if (cont(ctx).depth >= MAX_DEPTH) {
    tooDeep(ctx);
    return false;
  }
  pushCont(ctx, newCont("quote", cont(ctx), ctx.v.abs), quoteInner(ctx.v) as Line);
  return true;
}

function startDirective(ctx: Ctx, name: string): void {
  if (cont(ctx).depth >= MAX_DEPTH) {
    ctx.st.issues.push({ line: ctx.v.abs, code: "too-deep" });
    leafHere(ctx, "rawdir", true, { rawOpen: 1 });
    return;
  }
  const d = newCont("directive", cont(ctx), ctx.v.abs, { openLine: ctx.v, name });
  closeFrom(ctx.st, ctx.at);
  closeTip(ctx.st, cont(ctx));
  cont(ctx).children.push(d);
  ctx.st.chain.push(d);
}

function closeDirective(ctx: Ctx): void {
  const d = cont(ctx);
  closeFrom(ctx.st, ctx.at);
  closeTip(ctx.st, d);
  d.closeLine = ctx.v;
  d.endAbs = ctx.v.abs;
  ctx.st.chain.pop();
}

/** An item's first line: its marker, content column and content; `base` is the column after the marker itself. */
type FirstLine = { marker: string; w: number; base: number; content: Line };
function itemFirstLine(ctx: Ctx, m: ListMarker): FirstLine {
  const v = ctx.v;
  const lead = leadingSpace(v.text, v.col);
  const afterAt = lead.chars + m.length;
  const after = v.text.slice(afterAt);
  const markerCol = v.col + lead.cols + m.length;
  const base = lead.cols + m.length;
  if (isBlankText(after)) {
    return {
      marker: v.text.slice(0, afterAt),
      w: base + 1,
      base,
      content: { text: "", abs: v.abs, col: v.col + base + 1 },
    };
  }
  const sp = leadingSpace(after, markerCol);
  if (sp.cols <= 4) {
    return {
      marker: v.text.slice(0, afterAt + sp.chars),
      w: base + sp.cols,
      base,
      content: { text: after.slice(sp.chars), abs: v.abs, col: markerCol + sp.cols },
    };
  }
  // Five or more: the content starts one column after the marker, as indented code.
  const text = dropColumns(after, markerCol, 1);
  const marker =
    text.length < after.length ? v.text.slice(0, afterAt + 1) : v.text.slice(0, afterAt);
  return { marker, w: base + 1, base, content: { text, abs: v.abs, col: markerCol + 1 } };
}

function sameList(c: PCont, m: ListMarker): boolean {
  return c.kind === "list" && c.ordered === m.ordered && c.listKind === m.kind;
}

function startItem(ctx: Ctx, m: ListMarker): boolean {
  if (cont(ctx).depth >= MAX_DEPTH) {
    tooDeep(ctx);
    return false;
  }
  const first = itemFirstLine(ctx, m);
  if (!sameList(cont(ctx), m)) {
    pushCont(
      ctx,
      newCont("list", cont(ctx), ctx.v.abs, {
        ordered: m.ordered,
        listKind: m.kind,
        start: m.start,
      }),
      ctx.v,
    );
  } else {
    closeFrom(ctx.st, ctx.at);
  }
  const box = boxOf(first.content.text);
  const item = newCont("item", cont(ctx), ctx.v.abs, {
    marker: first.marker,
    contentCol: first.w,
    startedBlank: first.content.text === "",
  });
  pushCont(ctx, item, first.content);
  if (box) startBoxed(ctx, item, box, first);
  return box === null && first.content.text !== "";
}

/**
 * An item that starts with a box (SPEC 3.1, Boxes): the box leaves its text,
 * and what follows it on the line is a paragraph whatever it starts with,
 * though the line under it can still make it a heading or a table. With
 * nothing after it, the item holds the box, so a blank line does not end it,
 * and its blocks start on the next line one column after the marker, as an
 * item's with nothing after its marker do.
 */
function startBoxed(
  ctx: Ctx,
  item: PCont,
  box: { checked: boolean; length: number },
  first: { base: number; content: Line },
): void {
  const text = first.content.text;
  const rest = text.slice(box.length);
  const alone = isBlankText(rest);
  item.box = { text: text.slice(0, box.length), checked: box.checked, alone };
  item.startedBlank = false;
  if (alone) {
    // One column after the marker, counted in columns (a tab in the indent).
    item.contentCol = first.base + 1;
    return;
  }
  ctx.v = {
    text: rest,
    abs: first.content.abs,
    col: columnAfter(text, box.length, first.content.col),
  };
  if (startsTable(ctx, rest)) leafHere(ctx, "table", true);
  else leafHere(ctx, "para", true, { afterBox: true });
}

/** The column after the first `n` characters of `text`, which starts at `col`. */
function columnAfter(text: string, n: number, col: number): number {
  let c = col;
  for (let k = 0; k < n; k++) c = text[k] === "\t" ? c + 4 - (c % 4) : c + 1;
  return c;
}

function paraTip(ctx: Ctx): PLeaf | null {
  const tip = tipOf(cont(ctx));
  return tip && tip.kind === "para" && ctx.at === ctx.st.chain.length - 1 ? tip : null;
}

/** Container starts; true when the rest of the line is to be read again inside the new container. */
function tryContainer(ctx: Ctx, t: string, interrupting: boolean): boolean | null {
  if (t.startsWith(">")) return startQuote(ctx);
  const m = listMarkerOf(t);
  if (!m || isRule(t)) return null;
  if (interrupting && itemIsText(t, m)) return null;
  return startItem(ctx, m);
}

function tryHtml(ctx: Ctx, t: string, interrupting: boolean): boolean {
  const type = htmlBlockStart(t, interrupting);
  if (type === 0) return false;
  const leaf = leafHere(ctx, "html", true, { htmlType: type });
  ctx.st.issues.push({ line: ctx.v.abs, code: "raw-html" });
  if (htmlBlockEnds(type, t)) closeLeaf(ctx.st, leaf);
  return true;
}

function tryDirectiveLine(ctx: Ctx, t: string): boolean {
  const line = directiveLine(t);
  switch (line?.kind) {
    case "close":
      if (cont(ctx).kind === "directive") closeDirective(ctx);
      else leafHere(ctx, "raw", false);
      return true;
    case "open":
      startDirective(ctx, line.name);
      return true;
    case "leaf":
      leafHere(ctx, "leaf", false);
      return true;
    default:
      return false;
  }
}

function tryLeafStart(ctx: Ctx, t: string, interrupting: boolean): boolean {
  if (tryDirectiveLine(ctx, t)) return true;
  if (atxOf(t)) {
    leafHere(ctx, "atx", false);
    return true;
  }
  const fence = fenceOpenOf(t);
  if (fence) {
    const indent = leadingSpace(ctx.v.text, ctx.v.col).cols;
    leafHere(ctx, "fence", true, { fence: fence.run, fenceIndent: indent, closed: false });
    return true;
  }
  if (tryHtml(ctx, t, interrupting)) return true;
  const para = paraTip(ctx);
  // Under definitions alone a setext underline is no heading (it has no
  // text). At most two such checks per paragraph: one that finds definitions
  // alone adds the underline as text, which no definition can hold.
  const under = para ? setextLevel(t) : 0;
  const level = under !== 0 && leafDefinitionLines(para) < (para?.lines.length ?? 0) ? under : 0;
  if (para && level !== 0) {
    para.lines.push(ctx.v);
    para.kind = "setext";
    para.setext = level;
    closeLeaf(ctx.st, para);
    return true;
  }
  if (isRule(t)) {
    leafHere(ctx, "rule", false);
    return true;
  }
  return false;
}

/** How many of an open paragraph's first lines are definitions: none after a box. */
export function leafDefinitionLines(leaf: PLeaf | null): number {
  return !leaf || leaf.afterBox ? 0 : definitionLines(leaf.lines);
}

/**
 * How many of a paragraph's first lines are link reference definitions
 * (SPEC 3.1): they are no part of its text.
 */
export function definitionLines(lines: { text: string }[]): number {
  if (!lines[0]?.text.replace(/^[ \t]+/, "").startsWith("[")) return 0;
  return parseDefinitions(lines.map((l) => l.text.replace(/^[ \t]+/, "")).join("\n")).lines;
}

function lineContinuesParagraph(ctx: Ctx): void {
  const para = paraTip(ctx);
  if (para) para.lines.push(ctx.v);
  else leafHere(ctx, "para", true);
}

/** Does `t` (null when indented four or more) start an item of the open list? */
function itemOfList(ctx: Ctx, t: string | null): boolean {
  const m = t === null ? null : listMarkerOf(t);
  return m !== null && !isRule(t as string) && sameList(cont(ctx), m);
}

/** Read the line from `ctx.at` down: new containers, then one leaf (or a blank line). */
function startBlocks(ctx: Ctx): void {
  for (;;) {
    if (isBlankText(ctx.v.text)) {
      closeTip(ctx.st, deepest(ctx.st));
      return;
    }
    const interrupting = paraTip(ctx) !== null;
    const t = unindented(ctx.v.text, ctx.v.col);
    // In a list, only an item of its own kind goes on with it.
    if (cont(ctx).kind === "list" && !(t === null && interrupting) && !itemOfList(ctx, t)) {
      closeFrom(ctx.st, ctx.at - 1);
      ctx.at--;
      continue;
    }
    if (t === null) {
      if (!interrupting) leafHere(ctx, "icode", true);
      else if (startsTable(ctx, ctx.v.text)) leafHere(ctx, "table", true);
      else lineContinuesParagraph(ctx);
      return;
    }
    const c = tryContainer(ctx, t, interrupting);
    if (c === true) continue;
    if (c === false) return;
    if (tryLeafStart(ctx, t, interrupting)) return;
    noteBadDirective(ctx.st, ctx.v);
    if (startsTable(ctx, t)) {
      leafHere(ctx, "table", true);
      return;
    }
    lineContinuesParagraph(ctx);
    return;
  }
}

// -- Open leaves -----------------------------------------------------------------

/** Feed the line to the open leaf of a fully matched chain; true when it took it. */
function feedTip(ctx: Ctx, tip: PLeaf): boolean {
  const v = ctx.v;
  switch (tip.kind) {
    case "fence":
      if (closesFence(v.text, tip.fence as string, v.col)) {
        tip.closed = true;
        tip.lines.push(v);
        closeLeaf(ctx.st, tip);
      } else {
        tip.lines.push(v);
      }
      return true;
    case "html":
      return feedHtml(ctx, tip);
    case "icode":
      if (isBlankText(v.text) || unindented(v.text, v.col) === null) {
        tip.lines.push(v);
        return true;
      }
      closeLeaf(ctx.st, tip);
      return false;
    case "table":
      // A header row after the first can be indented as far as it likes.
      if (ctx.i <= delimiterLine(ctx, tip) || !endsTable(v)) {
        noteBadDirective(ctx.st, v);
        tip.lines.push(v);
        return true;
      }
      closeLeaf(ctx.st, tip);
      return false;
    case "rawdir":
      feedRawDirective(ctx.st, tip, v);
      return true;
    default:
      return false;
  }
}

function feedHtml(ctx: Ctx, tip: PLeaf): boolean {
  const v = ctx.v;
  // In a directive, a block of HTML ends before the directive's closing line.
  if (cont(ctx).kind === "directive" && isCloserLine(v.text, v.col)) {
    closeLeaf(ctx.st, tip);
    return false;
  }
  const type = tip.htmlType as number;
  if (type >= 6 && isBlankText(v.text)) {
    closeLeaf(ctx.st, tip);
    return false;
  }
  tip.lines.push(v);
  if (htmlBlockEnds(type, v.text)) closeLeaf(ctx.st, tip);
  return true;
}

/** A directive refused for depth runs raw through its matching closer. */
function feedRawDirective(st: State, tip: PLeaf, v: Line): void {
  tip.lines.push(v);
  const t = unindented(v.text, v.col) ?? "";
  if (tip.fence !== undefined) {
    if (closesFence(v.text, tip.fence, v.col)) tip.fence = undefined;
    return;
  }
  const fence = fenceOpenOf(t);
  if (fence) tip.fence = fence.run;
  else if (isDirectiveOpen(t)) tip.rawOpen = (tip.rawOpen ?? 0) + 1;
  else if (isCloserLine(t)) {
    tip.rawOpen = (tip.rawOpen ?? 1) - 1;
    if (tip.rawOpen === 0) closeLeaf(st, tip);
  }
}

// -- Lines -------------------------------------------------------------------------

function lazyContinue(st: State, idx: number, views: Line[], para: PLeaf): void {
  const v = views[idx];
  para.lines.push(v);
  noteBadDirective(st, v);
  for (let k = 0; k < st.chain.length; k++) {
    const c = st.chain[k];
    const view = views[Math.min(k, idx)];
    if (k > idx && (c.kind === "quote" || c.kind === "item")) c.frame.push(view);
    else if (k <= idx && (c.kind === "root" || c.kind === "quote" || c.kind === "item")) {
      c.frame.push(view);
    }
    c.endAbs = v.abs;
  }
}

function readLine(st: State, i: number): void {
  const v0: Line = { text: st.lines[i], abs: i + 1, col: 0 };
  const { idx } = matchChain(st.chain, v0);
  const views = viewsOf(st, v0, idx);
  const ctx: Ctx = { st, at: idx, v: views[idx], i };
  const last = st.chain.length - 1;
  const tip = tipOf(deepest(st));
  if (idx === last && tip && tip.kind !== "para") {
    recordFrames(st, idx, views);
    if (feedTip(ctx, tip)) return;
    startBlocks(ctx);
    return;
  }
  if (idx < last && tip?.kind === "para" && !isBlankText(ctx.v.text) && !startsBlockLazily(ctx)) {
    lazyContinue(st, idx, views, tip);
    return;
  }
  recordFrames(st, idx, views);
  closeFrom(st, idx);
  startBlocks(ctx);
}

export function parseTree(body: string): { root: PCont; issues: Issue[] } {
  const lines = body.split("\n");
  const root: PCont = {
    t: "cont",
    kind: "root",
    parent: null,
    children: [],
    frame: [],
    depth: 0,
    startAbs: 1,
    endAbs: 1,
  };
  const st: State = { chain: [root], issues: [], lines, tables: new WeakMap() };
  for (let i = 0; i < lines.length; i++) readLine(st, i);
  closeFrom(st, 0);
  closeCont(st, root);
  return { root, issues: st.issues };
}
