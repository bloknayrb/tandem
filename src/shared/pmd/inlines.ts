/**
 * PMD inline reader (SPEC 3.3): CommonMark 0.31.2's inlines, with inline
 * directives added. Written by hand so that PMD's directives and its passage
 * text sit in the same pass. A link or an image by reference reads only when
 * the body defines its name (SPEC 3.1), so the caller passes the body's
 * definitions; one that names none is text.
 *
 * Output is mdast phrasing content in the shapes `mdastToYDoc` takes. Images,
 * links and images by reference, inline directives and HTML become `html`
 * nodes holding their exact source,
 * which Tandem stores as a raw run (ADR-042) and writes back byte for byte.
 *
 * Alongside the nodes it computes the passage text SPEC 2.4 defines for
 * comment quotes: markup removed, whitespace collapsed, a hard break as U+000A
 * and an image, form field or page reference as U+FFFC. HTML is markup, so it
 * adds nothing; a character written by name or number adds itself.
 *
 * Linear apart from bracket matching, which is bounded by nesting depth 32
 * (SPEC 5) and by the line it scans.
 */
import type { PhrasingContent } from "mdast";
import { attrId, parseAttrBlock } from "./attrs.js";
import { ASCII_PUNCT, matchEntity } from "./entities.js";
import { holdsInvisible } from "./hidden.js";
import { clearHtmlCache, matchAutolink, matchInlineHtml } from "./html.js";
import {
  clearSpanCache,
  codeSpanValue,
  findCodeClose,
  matchBracket,
  matchTarget,
  runEnd,
} from "./inline-spans.js";
import {
  isLabelText,
  matchLabel,
  NO_REFS,
  normalizeLabel,
  type RefDef,
  type RefMap,
} from "./refs.js";
import { absentMarkChar, isSpaceOrTab, trimEndBy, trimLineEnds } from "./space.js";

export const OBJECT_CHAR = "\uFFFC";
/**
 * Stands for a hard break in passage text until normalization makes it a line
 * feed. It must not occur in the source itself, or a literal one would read
 * as a break: `parseInlines` takes the first private-use character the source
 * lacks.
 */
let hardBreakMark = "\u0000";

const MAX_NESTING = 32;
const OBJECT_DIRECTIVES = new Set(["field", "check", "choice", "page"]);
/** A directive name, matched where it starts (no length limit, as in blocks.ts). */
const DIRECTIVE_NAME = /[a-z][a-z0-9-]*/y;
/** Unicode whitespace and punctuation as SPEC 3.3 counts them for emphasis. */
const UNICODE_WS = /^[\t\n\f\r\p{Zs}]$/u;
const UNICODE_PUNCT = /^[\p{P}\p{S}]$/u;

interface Delim {
  kind: "delim";
  ch: "*" | "_" | "~";
  count: number;
  orig: number;
  canOpen: boolean;
  canClose: boolean;
}
interface Leaf {
  kind: "node";
  node: PhrasingContent;
  text: string;
  /** Emphasis levels this node holds, itself included (SPEC 5 caps them). */
  nest?: number;
}
type Item = Delim | Leaf;

export interface InlineResult {
  nodes: PhrasingContent[];
  /** SPEC 2.4 passage text, already normalized. */
  text: string;
  /** Offsets in the source where HTML starts (SPEC 4, `raw-html`). */
  html: number[];
  /** Normalized names of the definitions the links and images by reference here use. */
  refsUsed: string[];
  /**
   * Everything read here: `text`, each link's and image's target and title, and
   * each image's description. A definition's are there once for each use.
   */
  reads: string[];
}

/** The start and the end of the text count as whitespace. */
function isWs(c: string | undefined): boolean {
  return c === undefined || UNICODE_WS.test(c);
}

function isPunct(c: string | undefined): boolean {
  // U+0000 reads as U+FFFD (CommonMark 2.3), a symbol, after the inline read.
  return c !== undefined && (c === "\0" || UNICODE_PUNCT.test(c));
}

function charBefore(s: string, i: number): string | undefined {
  if (i <= 0) return undefined;
  const low = s.charCodeAt(i - 1);
  const high = i >= 2 ? s.charCodeAt(i - 2) : 0;
  // A pair only when a high surrogate leads it: a lone low one is its own character.
  if (low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff) return s.slice(i - 2, i);
  return s[i - 1];
}

function charAt(s: string, i: number): string | undefined {
  if (i >= s.length) return undefined;
  return String.fromCodePoint(s.codePointAt(i) as number);
}

function textLeaf(value: string): Leaf {
  return { kind: "node", node: { type: "text", value }, text: value };
}

interface Scan {
  s: string;
  i: number;
  items: Item[];
  buf: string;
  depth: number;
  /** Offset of `s` in the source `parseInlines` was given. */
  base: number;
  /** Offsets of HTML found, shared by the nested scans of one parse. */
  html: number[];
  /** The body's definitions (SPEC 3.1). */
  refs: RefMap;
  /** Names the links and images by reference used, shared like `html`. */
  used: Set<string>;
  /** `InlineResult.reads`, shared like `html`. */
  reads: string[];
  /**
   * The text around `s` in its source, for flanking at its edges: link text
   * sits between `[` and `]`. Absent: the start or end of the source.
   */
  edges?: Edges;
}

interface Edges {
  before?: string;
  after?: string;
}

/** Link or directive text sits between brackets, which flanking sees. */
const BRACKETS: Edges = { before: "[", after: "]" };

function flush(st: Scan): void {
  // Spaces before a soft break are dropped here, once, rather than at each
  // break: trimming the buffer per line made a paragraph quadratic.
  if (st.buf.length > 0) st.items.push(textLeaf(trimLineEnds(st.buf)));
  st.buf = "";
}

function push(st: Scan, leaf: Leaf): void {
  flush(st);
  st.items.push(leaf);
}

function scanBackslash(st: Scan): void {
  const next = st.s[st.i + 1];
  if (next === "\n") {
    st.buf = trimEndBy(st.buf, isSpaceOrTab);
    push(st, { kind: "node", node: { type: "break" }, text: hardBreakMark });
    st.i += 2;
    while (st.s[st.i] === " " || st.s[st.i] === "\t") st.i++;
    return;
  }
  if (next !== undefined && ASCII_PUNCT.test(next)) {
    st.buf += next;
    st.i += 2;
    return;
  }
  st.buf += "\\";
  st.i++;
}

function scanBacktick(st: Scan): void {
  const e = runEnd(st.s, st.i, "`");
  const n = e - st.i;
  const close = findCodeClose(st.s, e, n);
  if (close === -1) {
    st.buf += st.s.slice(st.i, e);
    st.i = e;
    return;
  }
  const value = codeSpanValue(st.s.slice(e, close));
  push(st, { kind: "node", node: { type: "inlineCode", value }, text: value });
  st.i = close + n;
}

/** The character before `i`, or the one outside the scanned text at its start. */
function charBeforeIn(st: Scan, i: number): string | undefined {
  return i === 0 ? st.edges?.before : charBefore(st.s, i);
}

/** The character at `i`, or the one outside the scanned text at its end. */
function charAtIn(st: Scan, i: number): string | undefined {
  return i >= st.s.length ? st.edges?.after : charAt(st.s, i);
}

/**
 * A run of `*`, `_` or `~`, and whether it can open or close (SPEC 3.3,
 * Emphasis, Struck text). A run of three tildes or more is text.
 */
function scanDelim(st: Scan, ch: "*" | "_" | "~"): void {
  const e = runEnd(st.s, st.i, ch);
  if (ch === "~" && e - st.i > 2) {
    st.buf += st.s.slice(st.i, e);
    st.i = e;
    return;
  }
  const before = charBeforeIn(st, st.i);
  const after = charAtIn(st, e);
  const left = !isWs(after) && (!isPunct(after) || isWs(before) || isPunct(before));
  const right = !isWs(before) && (!isPunct(before) || isWs(after) || isPunct(after));
  const under = ch === "_";
  flush(st);
  st.items.push({
    kind: "delim",
    ch,
    count: e - st.i,
    orig: e - st.i,
    canOpen: under ? left && (!right || isPunct(before)) : left,
    canClose: under ? right && (!left || isPunct(after)) : right,
  });
  st.i = e;
}

function scanImage(st: Scan): boolean {
  const close = matchBracket(st.s, st.i + 1);
  if (close === -1) return false;
  const target = matchTarget(st.s, close + 1);
  const ref = target ? null : resolveRef(st, st.i + 1, close);
  const end = target ? target.end : ref?.end;
  if (end === undefined) return false;
  const node: PhrasingContent = { type: "html", value: st.s.slice(st.i, end) };
  if (ref) {
    referenceRuns.set(node, { ...ref.def, image: true });
    st.used.add(ref.key);
  }
  // The description is kept raw, but HTML in it still makes the file not
  // valid, and a link in it makes a link around the image text (SPEC 3.3).
  let desc = st.s.slice(st.i + 2, close);
  if (/[<[&]/.test(desc) || holdsInvisible(desc)) {
    // A target in the description is no target of the document.
    const own: Scan = { ...st, reads: [] };
    const inner = parseInlinesAt(desc, st.depth + 1, own, st.i + 2, BRACKETS);
    if (holdsLink(inner.nodes)) linkRuns.add(node);
    desc = inner.rawText;
  }
  st.reads.push(desc);
  readTarget(st, target ?? ref?.def);
  push(st, { kind: "node", node, text: OBJECT_CHAR });
  st.i = end;
  return true;
}

/** Note the target and title of a link or an image as read (`InlineResult.reads`). */
function readTarget(st: Scan, target: { url: string; title?: string | null } | undefined): void {
  if (target) st.reads.push(target.url, target.title ?? "");
}

/** What a link or an image by reference reads as: its definition's target and title. */
export interface ReferenceRead extends RefDef {
  image?: true;
  /** A link's text, as read. */
  children?: PhrasingContent[];
}

/**
 * The raw runs that are links or images by reference, with what they read as.
 * The editor holds such a run as written (so its definition stays used); the
 * reading is kept here for the tests and for a renderer that asks for it.
 */
const referenceRuns = new WeakMap<PhrasingContent, ReferenceRead>();

export function referenceOf(node: unknown): ReferenceRead | undefined {
  return referenceRuns.get(node as PhrasingContent);
}

/**
 * The definition a link or an image by reference names, after the bracket
 * pair `open`..`close` (SPEC 3.3, as commonmark.js `parseCloseBracket` reads
 * it): `[name]` straight after (a name that names nothing makes the brackets
 * text), else `[]` or nothing with the text itself as the name.
 */
function resolveRef(
  st: Scan,
  open: number,
  close: number,
): { key: string; def: RefDef; end: number } | null {
  if (st.refs.size === 0) return null;
  const s = st.s;
  const labelEnd = matchLabel(s, close + 1);
  let key: string;
  let end: number;
  if (labelEnd !== -1 && labelEnd - close - 1 > 2) {
    key = normalizeLabel(s.slice(close + 1, labelEnd));
    end = labelEnd;
  } else {
    if (!isLabelText(s, open, close)) return null;
    key = normalizeLabel(s.slice(open, close + 1));
    end = labelEnd !== -1 ? labelEnd : close + 1;
  }
  const def = st.refs.get(key);
  return def ? { key, def, end } : null;
}

/**
 * Read an object directive's content, kept raw, only for the HTML in it. It
 * holds no links, so it resolves no names and uses no definitions, whether or
 * not it holds HTML.
 */
function collectHtml(st: Scan, text: string, at: number): void {
  if (!text.includes("<")) return;
  const plain: Scan = { ...st, refs: NO_REFS, used: new Set(), reads: [] };
  parseInlinesAt(text, st.depth + 1, plain, at, BRACKETS);
}

/**
 * Does any of these nodes hold a link? A link holds no link (SPEC 3.3), and
 * an autolink counts: commonmark.js would nest `<http://a.b>` inside link
 * text, but SPEC 3.3 forbids it and the editor cannot hold a link in a link.
 */
function holdsLink(nodes: PhrasingContent[]): boolean {
  return nodes.some(
    (n) =>
      n.type === "link" ||
      linkRuns.has(n) ||
      ("children" in n && holdsLink(n.children as PhrasingContent[])),
  );
}

/** Raw runs that are or hold a link: one with blank text (`[](u)`), an image whose description holds one. */
const linkRuns = new WeakSet<PhrasingContent>();

/**
 * Does raw source, read with these definitions, hold a link: a link by
 * reference, or a raw run that is or holds a link? Inside another link it
 * would be the link, and the outer one text (SPEC 3.3).
 */
export function readsAsLink(source: string, refs: RefMap): boolean {
  return parseInlines(source, refs).nodes.some((n) => {
    const ref = referenceOf(n);
    return (ref !== undefined && !ref.image) || linkRuns.has(n);
  });
}

/**
 * Source offsets (of the whole parse) of `[`s already found to hold a link.
 * The scan goes on inside such a bracket, where each inner `[` would parse
 * its text again: without this, nested links take time doubling with depth.
 */
const holdingLink = new Set<number>();

function scanLink(st: Scan): boolean {
  if (holdingLink.has(st.base + st.i)) return false;
  const close = matchBracket(st.s, st.i);
  if (close === -1) return false;
  // A target in parentheses comes first, then a name (SPEC 3.3).
  const target = matchTarget(st.s, close + 1);
  const ref = target ? null : resolveRef(st, st.i, close);
  if (!target && !ref) return false;
  const inner = parseInlinesAt(st.s.slice(st.i + 1, close), st.depth + 1, st, st.i + 1, BRACKETS);
  // Of two links one in the other, the inner one is the link: the outer
  // bracket is text, and the scan goes on inside it.
  if (holdsLink(inner.nodes)) {
    holdingLink.add(st.base + st.i);
    return false;
  }
  if (ref) {
    // Carried as written, so the name stays and its definition stays used.
    const node: PhrasingContent = { type: "html", value: st.s.slice(st.i, ref.end) };
    linkRuns.add(node);
    referenceRuns.set(node, { ...ref.def, children: inner.nodes });
    st.used.add(ref.key);
    readTarget(st, ref.def);
    push(st, { kind: "node", node, text: inner.rawText });
    st.i = ref.end;
    return true;
  }
  if (!target) return false;
  readTarget(st, target);
  // A link with no visible text has nothing for the editor's link mark to sit
  // on, so the editor would lose it: it is carried as a raw run instead.
  const blank = inner.nodes.every((n) => n.type === "text" && n.value.trim() === "");
  if (blank) {
    const node: PhrasingContent = { type: "html", value: st.s.slice(st.i, target.end) };
    linkRuns.add(node);
    push(st, { kind: "node", node, text: inner.rawText });
    st.i = target.end;
    return true;
  }
  const node: PhrasingContent = {
    type: "link",
    url: target.url,
    title: target.title,
    children: inner.nodes as never,
  };
  // The link and the emphasis in it count toward the cap of emphasis around it.
  push(st, { kind: "node", node, text: inner.rawText, nest: nestOf(node) });
  st.i = target.end;
  return true;
}

function directiveStartsHere(s: string, i: number): boolean {
  const prev = i === 0 ? "" : s[i - 1];
  return !/[A-Za-z0-9:]/.test(prev);
}

/** The `#id` of an inline directive's source (`:name[content]{attrs}`), if it has one. */
function directiveId(value: string): string | undefined {
  const m = /^:([a-z][a-z0-9-]*)/.exec(value);
  if (!m) return undefined;
  let j = 1 + m[1].length;
  if (value[j] === "[") {
    // Called after a parse, so it empties the run cache it fills, as
    // `parseInlines` does.
    let close: number;
    try {
      close = matchBracket(value, j);
    } finally {
      clearSpanCache();
      clearHtmlCache();
    }
    if (close === -1) return undefined;
    j = close + 1;
  }
  const attrs = value[j] === "{" ? parseAttrBlock(value, j) : null;
  return attrs ? attrId(attrs) : undefined;
}

/** Ids declared by inline directives anywhere in these nodes. */
export function inlineDirectiveIds(node: unknown): string[] {
  const n = node as { type?: string; value?: string; children?: unknown[] };
  if (n.type === "html" && typeof n.value === "string") {
    // A link by reference is one run; a directive in its text is its own.
    const text = referenceRuns.get(node as PhrasingContent)?.children;
    if (text) return text.flatMap(inlineDirectiveIds);
    const id = directiveId(n.value);
    return id ? [id] : [];
  }
  return Array.isArray(n.children) ? n.children.flatMap(inlineDirectiveIds) : [];
}

/** Try `:name[content]{attrs}`, `:name[content]` or `:name{attrs}` at st.i. */
function scanDirective(st: Scan): boolean {
  const s = st.s;
  if (!directiveStartsHere(s, st.i)) return false;
  DIRECTIVE_NAME.lastIndex = st.i + 1;
  const m = DIRECTIVE_NAME.exec(s);
  if (!m) return false;
  const name = m[0];
  let j = st.i + 1 + name.length;
  let content: string | null = null;
  let contentAt = 0;
  if (s[j] === "[") {
    const close = matchBracket(s, j);
    if (close === -1) return false;
    contentAt = j + 1;
    content = s.slice(contentAt, close);
    j = close + 1;
  }
  const attrs = s[j] === "{" ? parseAttrBlock(s, j) : null;
  if (attrs) j = attrs.end;
  if (content === null && !attrs) return false;
  const value = s.slice(st.i, j);
  if (OBJECT_DIRECTIVES.has(name) && content !== null) collectHtml(st, content, contentAt);
  const text = OBJECT_DIRECTIVES.has(name)
    ? OBJECT_CHAR
    : content !== null
      ? parseInlinesAt(content, st.depth + 1, st, contentAt, BRACKETS).rawText
      : "";
  push(st, { kind: "node", node: { type: "html", value }, text });
  st.i = j;
  return true;
}

/** A line end: a hard break after two spaces or more, else a soft one. */
function scanSoftBreak(st: Scan): void {
  // Read from the source: asking the growing buffer would flatten it at every line.
  if (st.s[st.i - 1] === " " && st.s[st.i - 2] === " " && st.buf.length >= 2) {
    st.buf = trimEndBy(st.buf, isSpaceOrTab);
    push(st, { kind: "node", node: { type: "break" }, text: hardBreakMark });
  } else {
    st.buf += "\n";
  }
  st.i++;
  while (st.s[st.i] === " " || st.s[st.i] === "\t") st.i++;
}

/** A character written by name or number: text that opens and closes nothing. */
function scanEntity(st: Scan): boolean {
  const ent = matchEntity(st.s, st.i);
  if (!ent) return false;
  push(st, textLeaf(ent.value));
  st.i = ent.end;
  return true;
}

/** An address between `<` and `>` (a link), or HTML (a raw run). */
function scanAngle(st: Scan): boolean {
  const auto = matchAutolink(st.s, st.i);
  if (auto) {
    const node: PhrasingContent = {
      type: "link",
      url: auto.url,
      title: null,
      children: [{ type: "text", value: auto.text }],
    };
    push(st, { kind: "node", node, text: auto.text, nest: 1 });
    st.i = auto.end;
    return true;
  }
  const end = matchInlineHtml(st.s, st.i);
  if (end === -1) return false;
  st.html.push(st.base + st.i);
  push(st, { kind: "node", node: { type: "html", value: st.s.slice(st.i, end) }, text: "" });
  st.i = end;
  return true;
}

function tryConstruct(st: Scan, c: string): boolean {
  if (st.depth >= MAX_NESTING) return false;
  if (c === "!" && st.s[st.i + 1] === "[") return scanImage(st);
  if (c === "[") return scanLink(st);
  if (c === ":") return scanDirective(st);
  return false;
}

function scanOne(st: Scan): void {
  const c = st.s[st.i];
  if (c === "\\") return scanBackslash(st);
  if (c === "`") return scanBacktick(st);
  if (c === "*" || c === "_" || c === "~") return scanDelim(st, c);
  if (c === "\n") return scanSoftBreak(st);
  if (c === "&" && scanEntity(st)) return;
  if (c === "<" && scanAngle(st)) return;
  if (tryConstruct(st, c)) return;
  st.buf += c;
  st.i++;
}

// -- Emphasis: CommonMark's delimiter algorithm, PMD's flanking rule --------

function ruleOfThreeBlocks(opener: Delim, closer: Delim): boolean {
  // Struck text has no rule of three: a run pairs with one as long as itself.
  if (closer.ch === "~") return opener.orig !== closer.orig;
  if (!(opener.canClose || closer.canOpen)) return false;
  if ((opener.orig + closer.orig) % 3 !== 0) return false;
  return !(opener.orig % 3 === 0 && closer.orig % 3 === 0);
}

/**
 * Lowest index worth searching for an opener, per closer kind (its length
 * mod 3 and whether it can open, which is all the rule of three reads). A
 * failed search raises it, as CommonMark's openers_bottom does, so a run of
 * closers with no opener is linear rather than quadratic.
 */
type Floors = Map<string, number>;

function floorKey(closer: Delim): string {
  if (closer.ch === "~") return `~|${closer.orig}`;
  return `${closer.ch}|${closer.orig % 3}|${closer.canOpen}`;
}

/**
 * The items as a linked list during emphasis processing, so wrapping a run in
 * one node never shifts the items after it (splicing an array did, which made
 * a paragraph of many emphasis pairs quadratic). `pos` is the item's original
 * index, which floors compare against; a wrapped run's node takes its
 * opener's.
 */
interface Cell {
  it: Item;
  pos: number;
  prev: Cell | null;
  next: Cell | null;
}

function findOpener(closerCell: Cell, floors: Floors): Cell | null {
  const closer = closerCell.it as Delim;
  const floor = floors.get(floorKey(closer)) ?? 0;
  for (let k = closerCell.prev; k !== null && k.pos >= floor; k = k.prev) {
    const it = k.it;
    if (it.kind !== "delim" || !it.canOpen || it.count === 0 || it.ch !== closer.ch) continue;
    if (ruleOfThreeBlocks(it, closer)) continue;
    return k;
  }
  floors.set(floorKey(closer), closerCell.pos);
  return null;
}

/** Keep floors valid after `wrap` replaced the items between o and c with one node. */
function shiftFloors(floors: Floors, o: number, c: number): void {
  for (const [key, f] of floors) {
    if (f > o && f <= c) floors.set(key, o);
  }
}

function delimToText(d: Delim): Leaf {
  return textLeaf(d.ch.repeat(d.count));
}

const MARK_TYPES = new Set(["emphasis", "strong", "delete", "link"]);

/** Levels of emphasis, struck text and links a parsed node holds, itself included (SPEC 5). */
function nestOf(node: PhrasingContent): number {
  const own = MARK_TYPES.has(node.type) ? 1 : 0;
  const kids = "children" in node ? (node.children as PhrasingContent[]) : [];
  return own + kids.reduce((m, k) => Math.max(m, nestOf(k)), 0);
}

/** The deepest emphasis nesting among the cells between o and c. */
function innerNest(o: Cell, c: Cell): number {
  let max = 0;
  for (let k = o.next; k !== null && k !== c; k = k.next) {
    if (k.it.kind === "node") max = Math.max(max, k.it.nest ?? 0);
  }
  return max;
}

/** Wrap the cells between o and c (exclusive) into one emphasis, strong or struck text. */
function wrap(o: Cell, c: Cell): void {
  const opener = o.it as Delim;
  const closer = c.it as Delim;
  const strike = closer.ch === "~";
  // Struck text takes the whole run (the two are as long, `findOpener` saw to it).
  const use = strike ? closer.count : opener.count >= 2 && closer.count >= 2 ? 2 : 1;
  const inner: Leaf[] = [];
  for (let k = o.next; k !== null && k !== c; k = k.next) {
    // A delimiter used up by an inner pair leaves nothing, as at the top level.
    if (k.it.kind === "delim" && k.it.count === 0) continue;
    inner.push(k.it.kind === "delim" ? delimToText(k.it) : k.it);
  }
  const children = inner.map((it) => it.node);
  const type = strike ? "delete" : use === 2 ? "strong" : "emphasis";
  const node = { type, children } as PhrasingContent;
  const leaf: Leaf = {
    kind: "node",
    node,
    text: inner.map((it) => it.text).join(""),
    nest: innerNest(o, c) + 1,
  };
  opener.count -= use;
  closer.count -= use;
  const cell: Cell = { it: leaf, pos: o.pos, prev: o, next: c };
  o.next = cell;
  c.prev = cell;
}

function processEmphasis(items: Item[], depth: number): Item[] {
  if (items.length === 0) return items;
  const cells: Cell[] = items.map((it, pos) => ({ it, pos, prev: null, next: null }));
  cells.forEach((cell, k) => {
    cell.prev = cells[k - 1] ?? null;
    cell.next = cells[k + 1] ?? null;
  });
  const floors: Floors = new Map();
  let c: Cell | null = cells[0];
  while (c !== null) {
    const it: Item = c.it;
    if (it.kind !== "delim" || !it.canClose || it.count === 0) {
      c = c.next;
      continue;
    }
    const o = findOpener(c, floors);
    if (o === null) {
      c = c.next;
      continue;
    }
    // SPEC 5: emphasis nests at most 32 deep (with the links around it);
    // an opener that would go deeper stays text, and the closer looks on.
    // Every opener further left spans at least as much nesting, so none can
    // pair with this closer either: it moves the floor past itself, as an
    // unmatched closer does, which keeps the walk linear.
    if (depth + innerNest(o, c) + 1 > MAX_NESTING) {
      floors.set(floorKey(it), c.pos);
      c = c.next;
      continue;
    }
    shiftFloors(floors, o.pos, c.pos);
    // The closer stays current: what is left of it may close another opener.
    wrap(o, c);
  }
  const out: Item[] = [];
  for (let k: Cell | null = cells[0]; k !== null; k = k.next) out.push(k.it);
  return out;
}

function mergeText(items: Leaf[]): Leaf[] {
  const out: Leaf[] = [];
  for (const it of items) {
    const prev = out[out.length - 1];
    if (prev && prev.node.type === "text" && it.node.type === "text") {
      out[out.length - 1] = textLeaf(prev.node.value + it.node.value);
    } else {
      out.push(it);
    }
  }
  return out;
}

/** SPEC 2.4 text normalization: collapse whitespace, hard break (`mark`) → U+000A. */
function normalizePassageText(raw: string, mark: string): string {
  return raw
    .replace(/[ \t\n]+/g, " ")
    .split(mark)
    .map((part, k, all) => {
      let p = part;
      if (k > 0 && p.startsWith(" ")) p = p.slice(1);
      if (k < all.length - 1 && p.endsWith(" ")) p = p.slice(0, -1);
      return p;
    })
    .join(mark)
    .replace(/^[ \t\n]+|[ \t\n]+$/g, "")
    .split(mark)
    .join("\n");
}

interface RawInlineResult {
  nodes: PhrasingContent[];
  rawText: string;
  html: number[];
}

function parseInlinesAt(
  s: string,
  depth: number,
  outer: Scan | null = null,
  offset = 0,
  edges?: Edges,
  top?: { refs: RefMap; used: Set<string>; reads: string[] },
): RawInlineResult {
  const base = outer ? outer.base + offset : 0;
  const html = outer ? outer.html : [];
  const refs = outer ? outer.refs : (top?.refs ?? NO_REFS);
  const used = outer ? outer.used : (top?.used ?? new Set<string>());
  const reads = outer ? outer.reads : (top?.reads ?? []);
  const st: Scan = { s, i: 0, items: [], buf: "", depth, base, html, refs, used, reads, edges };
  while (st.i < s.length) scanOne(st);
  flush(st);
  const items = processEmphasis(st.items, depth);
  const leaves = mergeText(
    items
      .map((it) => (it.kind === "delim" ? (it.count > 0 ? delimToText(it) : null) : it))
      .filter((it): it is Leaf => it !== null),
  );
  return {
    nodes: leaves.map((l) => l.node),
    rawText: leaves.map((l) => l.text).join(""),
    html,
  };
}

/**
 * Parse a run of PMD inline source (lines joined by `\n`). `refs`: the
 * definitions of the body it is in, for links and images by reference.
 */
export function parseInlines(source: string, refs: RefMap = NO_REFS): InlineResult {
  clearSpanCache();
  clearHtmlCache();
  holdingLink.clear();
  hardBreakMark = absentMarkChar(source) ?? "\u0000";
  try {
    const used = new Set<string>();
    const reads: string[] = [];
    const r = parseInlinesAt(source, 0, null, 0, undefined, { refs, used, reads });
    // A link's text is scanned once for its own sake and again where its
    // outer bracket turned out to be text: each offset counts once.
    const html = [...new Set(r.html)].sort((x, y) => x - y);
    const text = normalizePassageText(r.rawText, hardBreakMark);
    reads.push(text);
    return {
      nodes: r.nodes,
      text,
      html,
      refsUsed: [...used],
      reads,
    };
  } finally {
    holdingLink.clear();
    clearSpanCache();
    clearHtmlCache();
  }
}
