/**
 * Write Tandem's comments into a `.pmd`'s comments section (SPEC 2.4).
 *
 * It runs on the file a save has already made and checked, and changes that
 * file's comments section only (a recorded layout goes too: it holds the
 * places of the comments). Tandem's own comments are known by their ids. One
 * written elsewhere is never changed, but for the id it needs when an answer
 * names it. If the result doesn't read back as exactly what was meant, the
 * caller keeps the file as the save made it: a comment never costs an edit.
 *
 * What it reports is counts, since a save's notices can reach Claude.
 */
import type { PhrasingContent, Root, RootContent, TableCell, TableRow } from "mdast";
import { attrId, attrValue, formatAttrValue } from "../../../shared/pmd/attrs.js";
import { holdsHiddenText, withoutHiddenText } from "../../../shared/pmd/hidden.js";
import { toLf } from "../line-endings.js";
import { mdParser } from "../md-parser.js";
import { type BodyIndex, declaredIds, type IndexedBlock, indexBody } from "./anchor.js";
import { canonicalize, keyOf } from "./canon.js";
import {
  idForKey,
  MAX_COMMENT_CHARS,
  MAX_LISTED_COMMENTS,
  MAX_NAME_CHARS,
  passageOf,
  readSection,
} from "./comment-list.js";
import { attrsOf, commentLine, topLevelCommentLines } from "./comments.js";
import {
  bodyText,
  getSection,
  type PmdContainer,
  parseContainer,
  type StaleNotice,
  serializeContainer,
  withoutStale,
  withSection,
} from "./container.js";
import { readsHidden } from "./hidden-text.js";
import { trimEnds } from "./pair.js";
import { mergeBody } from "./save.js";
import { PmdSaveError, type TreePlace } from "./save-error.js";

/** One comment or answer of Tandem's, as the file should hold it. */
export interface OutComment {
  id: string;
  writer: string;
  /** Not there when the comment has no readable time. */
  date?: string;
  /** Markdown, as the margin shows it. */
  text: string;
  /** Text to put in the passage's place, shown as it is. Empty: delete the passage. */
  suggestion?: string;
  /** What it answers: an `id` of this list, or the key of a comment of the file. */
  root?: string;
  place?: TreePlace;
}

export interface CommentsOut {
  put: OutComment[];
  /** Ids to take out, if the file has them: comments resolved or removed here. */
  remove: string[];
}

export interface CommentsWritten {
  text: string;
  changed: boolean;
  /** Comments that could not be written and are not in the file. */
  left: number;
  /** What the change did to the sections that vouch for the whole file. */
  notices: StaleNotice[];
}

/** Longer than this, a passage is no use as a highlight: the comment names its block. */
const MAX_QUOTE_CHARS = 1_000;

/** Past this the comments not yet written are left: the save is waiting. */
const MAX_WRITE_MS = 8_000;

/** Lines of the section that are one comment, or that stand between two. */
interface Chunk {
  lines: string[];
  comment: boolean;
  /** The line it was read from, from 1. */
  line?: number;
  id?: string;
  re?: string;
}

class Unwritable extends Error {}

/** The section cut into its comments and what stands between them. */
function chunksOf(lines: string[]): Chunk[] {
  const out: Chunk[] = [];
  let at = 0;
  for (const [line, end] of topLevelCommentLines(lines)) {
    const first = line - 1;
    const isLeaf = commentLine(lines[first]) === "mark";
    // The line its content ends before is its closing one.
    const next = isLeaf ? line : end;
    // One that never ends would take in whatever is written after it.
    if (next > lines.length) throw new Unwritable();
    if (first > at) out.push({ lines: lines.slice(at, first), comment: false });
    const attrs = attrsOf(lines[first]);
    out.push({
      lines: lines.slice(first, next),
      comment: true,
      line,
      id: attrs ? attrId(attrs) : undefined,
      re: attrs ? attrValue(attrs, "re") : undefined,
    });
    at = next;
  }
  if (at < lines.length) out.push({ lines: lines.slice(at), comment: false });
  return out;
}

/** Does the section read as these chunks and nothing else? */
function readsAs(chunks: Chunk[]): boolean {
  const lines = chunks.flatMap((c) => c.lines);
  const read = topLevelCommentLines(lines);
  let at = 0;
  let n = 0;
  for (const c of chunks) {
    if (c.comment) {
      const end = read.get(at + 1);
      if (end === undefined || end !== at + Math.max(2, c.lines.length)) return false;
      n++;
    }
    at += c.lines.length;
  }
  return n === read.size;
}

const ids = (chunks: Chunk[]) => chunks.flatMap((c) => (c.id === undefined ? [] : [c.id]));
const isBlank = (line: string) => line.trim() === "";

/**
 * `file` with Tandem's comments in it, or as it was if that can't be done.
 * `edited` is the tree the save ran on, which the places are of.
 */
export function writeComments(file: string, edited: Root, want: CommentsOut): CommentsWritten {
  const asItWas = { text: file, changed: false, left: want.put.length, notices: [] };
  try {
    const parsed = parseContainer(file);
    if (!parsed.ok) return asItWas;
    return write(file, parsed.container, edited, want);
  } catch (err) {
    if (err instanceof Unwritable || err instanceof PmdSaveError) return asItWas;
    throw err;
  }
}

function write(
  file: string,
  container: PmdContainer,
  edited: Root,
  want: CommentsOut,
): CommentsWritten {
  const until = performance.now() + MAX_WRITE_MS;
  const lines = getSection(container, "comments")?.lines ?? [];
  let chunks = takeOut(chunksOf(lines), new Set(want.remove));
  const idOf = idGiver(lines);
  const index = lazy(() => indexBody(bodyText(container)));
  const placer = lazy(() => placerOf(index(), edited));
  const linkable = lazy(() => new Set(declaredIds(index().blocks)));
  let room = MAX_LISTED_COMMENTS - chunks.filter((c) => c.comment).length;
  let left = 0;
  const ours = new Set(want.put.map((c) => c.id));
  for (const given of want.put) {
    const c = wellFormed(given);
    const old = chunks.find((x) => x.id === c.id);
    const answers = answered(c, chunks, ours, idOf);
    if (answers === "gone") continue;
    const fits = (old !== undefined || room > 0) && performance.now() < until;
    const next = fits ? attempt(() => chunkFor(c, old, answers, placer, linkable)) : undefined;
    // The id an answer needs goes onto someone else's comment only with the answer.
    if (next) answers?.give();
    if (!next) left++;
    else if (old) old.lines = next.lines;
    else {
      chunks = append(chunks, next);
      room--;
    }
  }
  if (!readsAs(chunks)) throw new Unwritable();
  const now = chunks.flatMap((c) => c.lines);
  if (now.join("\n") === lines.join("\n")) return { text: file, changed: false, left, notices: [] };
  const empty = !chunks.some((c) => c.comment) && now.every(isBlank);
  return { ...withComments(container, now, empty), changed: true, left };
}

function lazy<T>(make: () => T): () => T {
  let made: { value: T } | undefined;
  return () => {
    made ??= { value: make() };
    return made.value;
  };
}

/** One comment that can't be written, for whatever reason, costs only itself. */
function attempt<T>(make: () => T): T | undefined {
  try {
    return make();
  } catch {
    return undefined;
  }
}

/**
 * What an answer answers, as the file names it. "gone" for a comment someone
 * took out of the file: the answer has nothing to answer there, stays in
 * Tandem with that comment, and is not a failure to tell of at every save.
 */
function answered(
  c: OutComment,
  chunks: Chunk[],
  ours: Set<string>,
  idOf: ReturnType<typeof idGiver>,
): ReturnType<ReturnType<typeof idGiver>> | "gone" {
  const { root } = c;
  if (root === undefined) return undefined;
  const found = attempt(() => idOf(chunks, root));
  return found === undefined && !ours.has(root) ? "gone" : found;
}

/** One comment's chunk: an answer's under what it answers, any other at its place. */
function chunkFor(
  c: OutComment,
  old: Chunk | undefined,
  answers: { id: string } | undefined,
  placer: Parameters<typeof anchorFor>[2],
  linkable: Parameters<typeof contentLines>[1],
): Chunk | undefined {
  const content = contentLines(c, linkable);
  if (!content) return undefined;
  const where = c.root === undefined ? anchorFor(c, old, placer) : { re: answers?.id };
  return commentChunk(c, where, content);
}

/** One comment's lines, or undefined when they wouldn't read back as one comment. */
function commentChunk(c: OutComment, where: Where, content: string[]): Chunk | undefined {
  // What it answers isn't in the file.
  if (c.root !== undefined && where.re === undefined) return undefined;
  const lines = [`::: comment ${attrLine(c, where)}`, ...content, ":::"];
  const chunk = { lines, comment: true, id: c.id, re: where.re };
  // A line whose attributes can't be read is taken for a comment's too.
  return attrsOf(lines[0]) && readsAs([chunk]) ? chunk : undefined;
}

/**
 * Finds the id an answer names. For a comment in `chunks` that has none,
 * `give()` writes it there: call it only once the answer is written too.
 */
function idGiver(lines: string[]) {
  const lineOf = lazy(() => new Map(readSection(lines).read.map((c) => [c.key, c.line])));
  const nothing = () => {};
  return (chunks: Chunk[], root: string): { id: string; give: () => void } | undefined => {
    if (chunks.some((c) => c.id === root)) return { id: root, give: nothing };
    const line = lineOf().get(root);
    const now = line === undefined ? undefined : chunks.find((c) => c.line === line);
    if (!now) return undefined;
    if (now.id !== undefined) return { id: now.id, give: nothing };
    const id = idForKey(root);
    if (id === undefined) return undefined;
    const give = () => {
      if (now.id !== undefined) return;
      const brace = now.lines[0].indexOf("{") + 1;
      const first = `${now.lines[0].slice(0, brace)}#${id} ${now.lines[0].slice(brace).trimStart()}`;
      now.lines = [first, ...now.lines.slice(1)];
      now.id = id;
    };
    return { id, give };
  };
}

/** The file with this comments section, checked, and what that did to the rest of it. */
function withComments(container: PmdContainer, now: string[], empty: boolean) {
  if (now.some((l) => l.startsWith("%PMD:"))) throw new Unwritable();
  const next = withoutStale(withSection(container, "comments", empty ? null : now));
  const text = serializeContainer(next.container);
  if (!onlyComments(container, text, now)) throw new Unwritable();
  return { text, notices: next.notices };
}

/** Does the written file hold every other section as it was, and these comments? */
function onlyComments(was: PmdContainer, text: string, comments: string[]): boolean {
  const parsed = parseContainer(text);
  if (!parsed.ok || Object.values(parsed.conditions).some(Boolean)) return false;
  const rest = (c: PmdContainer) =>
    JSON.stringify(
      c.sections
        .filter((s) => s.name !== "comments" && s.name !== "layout")
        .map((s) => [s.marker, s.lines]),
    );
  const lines = getSection(parsed.container, "comments")?.lines;
  return (
    rest(was) === rest(parsed.container) &&
    (lines === undefined ? comments.every(isBlank) : lines.join("\n") === comments.join("\n"))
  );
}

/** The ids to take out: those resolved or removed here, but not what someone else has answered. */
function removable(chunks: Chunk[], remove: Set<string>): Set<string> {
  const gone = new Set(ids(chunks).filter((id) => remove.has(id)));
  for (let again = true; again; ) {
    again = false;
    for (const c of chunks) {
      const kept = c.comment && (c.id === undefined || !gone.has(c.id));
      if (kept && c.re !== undefined && gone.delete(c.re)) again = true;
    }
  }
  return gone;
}

function takeOut(chunks: Chunk[], remove: Set<string>): Chunk[] {
  const gone = removable(chunks, remove);
  if (gone.size === 0) return chunks;
  const out: Chunk[] = [];
  let skipBlank = false;
  for (const c of chunks) {
    if (c.id !== undefined && gone.has(c.id)) {
      skipBlank = true;
      continue;
    }
    // The gap after it goes with it, but for text that stands there.
    const lines = skipBlank && c.lines.every(isBlank) ? [] : c.lines;
    skipBlank = false;
    if (lines.length > 0) out.push({ ...c, lines });
  }
  // The last one leaves no gap before it either.
  if (skipBlank && out.at(-1)?.lines.every(isBlank)) out.pop();
  return out;
}

/** The section with one more comment at its end, a blank line before it. */
function append(chunks: Chunk[], c: Chunk): Chunk[] {
  const last = chunks.at(-1);
  if (!last) return [c];
  if (last.comment) return [...chunks, { lines: [""], comment: false }, c];
  // Blank lines that ended the section still do.
  let text = last.lines.length;
  while (text > 0 && isBlank(last.lines[text - 1])) text--;
  const tail = last.lines.slice(text);
  const before = [...last.lines.slice(0, text), ""];
  return [
    ...chunks.slice(0, -1),
    ...(chunks.length === 1 && text === 0 ? [] : [{ lines: before, comment: false }]),
    c,
    ...(tail.length > 0 ? [{ lines: tail, comment: false }] : []),
  ];
}

/** A lone half of a two-unit character can't be written in a file, and hidden text makes one invalid. */
const wellFormed = (c: OutComment): OutComment => {
  const fix = (s: string) => withoutHiddenText(toLf(s).replace(/\p{Surrogate}/gu, "\ufffd"));
  const { suggestion } = c;
  return {
    ...c,
    text: fix(c.text),
    writer: fix(c.writer),
    ...(suggestion === undefined ? {} : { suggestion: fix(suggestion) }),
  };
};

interface Where {
  at?: string;
  quote?: string;
  re?: string;
}

/** One line of attributes; control characters can't stand in one. */
function attrLine(c: OutComment, { at, quote, re }: Where): string {
  const clean = (s: string) => s.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
  const pairs: [string, string | undefined][] = [
    ["re", re],
    ["at", at],
    ["quote", quote],
    // The cut may not leave half of a two-unit character, nor of a flag. Every
    // comment has a name (SPEC 2.4), one of nothing but hidden text too.
    [
      "by",
      withoutHiddenText(
        clean(c.writer)
          .slice(0, MAX_NAME_CHARS)
          .replace(/[\ud800-\udbff]$/, ""),
      ) || "Someone",
    ],
    ["date", c.date],
  ];
  const set = pairs.flatMap(([k, v]) => (v ? [`${k}=${formatAttrValue(v)}`] : []));
  return `{#${c.id} ${set.join(" ")}}`;
}

/** Where a comment points. One whose text is gone here keeps the place it has in the file. */
function anchorFor(c: OutComment, old: Chunk | undefined, placer: () => Placer): Where {
  const { place } = c;
  const found = place && attempt(() => placer()(place));
  if (found) return found;
  const attrs = old && attrsOf(old.lines[0]);
  return attrs ? { at: attrValue(attrs, "at"), quote: attrValue(attrs, "quote") } : {};
}

// ---------------------------------------------------------------------------
// The text
// ---------------------------------------------------------------------------

/** The ids a link in a comment can name. */
type Linkable = () => ReadonlySet<string>;

function contentLines(c: OutComment, linkable: Linkable): string[] | undefined {
  // Before it is parsed: nothing this long can be written.
  if (c.text.length + (c.suggestion?.length ?? 0) > MAX_COMMENT_CHARS) return undefined;
  const extra: RootContent[] =
    c.suggestion === undefined
      ? []
      : plain(`Suggested change: ${c.suggestion.trim() || "delete this text."}`);
  const written = (blocks: RootContent[]) => linesOf([...blocks, ...extra]);
  const rich = () => {
    const lines = written(blocksOf(mdParser.parse(c.text, { math: false }).children, linkable));
    return lines && readsHidden(lines.join("\n")) ? undefined : lines;
  };
  return attempt(rich) ?? written(plain(c.text));
}

function linesOf(blocks: RootContent[]): string[] | undefined {
  if (blocks.length === 0) return undefined;
  const text = mergeBody("", { type: "root", children: blocks }).body.trimEnd();
  return text === "" || text.length > MAX_COMMENT_CHARS ? undefined : text.split("\n");
}

/** Text as paragraphs that say it and nothing more. */
function plain(text: string): RootContent[] {
  return text
    .split(/\n+/)
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .map((value) => ({ type: "paragraph", children: [{ type: "text", value }] }));
}

/**
 * Markdown as PMD can hold it in a comment. In the editor's tree an `html` node
 * is PMD source, so one typed in a comment has to become text here, or it would
 * be written as markup. A target the file doesn't have is no link.
 */
function blocksOf(nodes: RootContent[], linkable: Linkable): RootContent[] {
  return nodes.flatMap((n): RootContent[] => {
    switch (n.type) {
      case "paragraph":
      case "heading": {
        const children = inlinesOf(n.children, linkable);
        return children.length > 0 ? [{ type: "paragraph", children }] : [];
      }
      case "blockquote":
      case "list":
      case "listItem": {
        const children = blocksOf(n.children as RootContent[], linkable);
        return children.length > 0 ? [{ ...n, children } as RootContent] : [];
      }
      case "table":
        return n.children.map((row) => rowAsText(row, linkable));
      case "code":
      case "thematicBreak":
        return [n];
      case "footnoteDefinition":
        return blocksOf(n.children, linkable);
      default:
        return "value" in n && typeof n.value === "string" ? plain(n.value) : [];
    }
  });
}

/** A table has no place in a comment: each row becomes a line of it. */
function rowAsText(row: TableRow, linkable: Linkable): RootContent {
  const children = row.children.flatMap((cell, k): PhrasingContent[] => [
    ...(k > 0 ? [{ type: "text", value: " | " } as const] : []),
    ...inlinesOf(cell.children, linkable),
  ]);
  return { type: "paragraph", children };
}

/** Can a comment link there? */
function canLink(url: string, linkable: Linkable): boolean {
  return url.startsWith("#") ? linkable().has(url.slice(1)) : /^(?:https?|mailto):/i.test(url);
}

function inlinesOf(nodes: PhrasingContent[], linkable: Linkable): PhrasingContent[] {
  return nodes.flatMap((n): PhrasingContent[] => {
    if (!("children" in n)) return leafOf(n);
    const children = inlinesOf(n.children as PhrasingContent[], linkable);
    switch (n.type) {
      case "emphasis":
      case "strong":
      case "delete":
        return [{ ...n, children }];
      case "link":
        return canLink(n.url, linkable) ? [{ ...n, children } as PhrasingContent] : children;
      default:
        return children;
    }
  });
}

/** An inline without children, or the text that stands for one PMD has no place for. */
function leafOf(n: Exclude<PhrasingContent, { children: unknown }>): PhrasingContent[] {
  const text = (value: string): PhrasingContent[] => (value ? [{ type: "text", value }] : []);
  switch (n.type) {
    case "text":
    case "inlineCode":
    case "break":
      return [n];
    case "image":
    case "imageReference":
      return text(n.alt ?? "");
    case "footnoteReference":
      return text(`[^${n.identifier}]`);
    default:
      return "value" in n ? text(String(n.value)) : [];
  }
}

// ---------------------------------------------------------------------------
// The place
// ---------------------------------------------------------------------------

type Placer = (place: TreePlace) => Where | undefined;

const isClosing = ({ block }: IndexedBlock) => block.kind === "leaf" && block.marker === "close";

const isEmpty = (n: RootContent) => n.type === "paragraph" && n.children.length === 0;

/**
 * Where each top-level block of the edited tree is in the written body. The
 * same blocks from the start and from the end are the same ones; between them
 * only one that each side has once. The rest, the save wrote another way.
 */
function writtenBlocks(edited: RootContent[], written: RootContent[]) {
  const from = edited.flatMap((n, k) => (isEmpty(n) ? [] : [k]));
  const a = canonicalize(from.map((k) => edited[k])).map(keyOf);
  const b = canonicalize(written).map(keyOf);
  const { prefix, suffix } = trimEnds(a, b);
  const out = new Map<number, number>();
  for (let k = 0; k < prefix; k++) out.set(from[k], k);
  for (let k = 1; k <= suffix; k++) out.set(from[a.length - k], b.length - k);
  const once = (keys: string[]) => {
    const at = new Map<string, number>();
    for (let k = prefix; k < keys.length - suffix; k++) {
      at.set(keys[k], at.has(keys[k]) ? -1 : k);
    }
    return at;
  };
  const inB = once(b);
  for (const [key, k] of once(a)) {
    const to = inB.get(key);
    if (k >= 0 && to !== undefined && to >= 0) out.set(from[k], to);
  }
  return out;
}

const inlineText = (nodes: PhrasingContent[]) =>
  passageOf(nodes)
    .chars.map((c) => c.ch)
    .join("");

function placerOf(ix: BodyIndex, edited: Root): Placer {
  const blocks = writtenBlocks(edited.children, ix.blocks.map((b) => b.node) as RootContent[]);
  const byPath = new Map<string, IndexedBlock>();
  for (const e of ix.starts.values()) if (!e.raw) byPath.set(e.path.join("."), e);

  const quoteOf = quoter();
  /** The block, when the save wrote its part of the document another way: by its text, if once. */
  const byText = (text: string) => {
    const same = text === "" ? [] : ix.passages.filter((e) => e.text === text);
    return same.length === 1 ? same[0] : undefined;
  };

  const blockOf = ([first, ...rest]: number[], node: RootContent) => {
    const top = blocks.get(first);
    return top === undefined ? byText(blockText(node)) : byPath.get([top, ...rest].join("."));
  };

  return ({ path, range }) => {
    const found = walk(edited, path);
    if (!found) return undefined;
    const { node, cell } = found;
    const e = blockOf(path.slice(0, found.depth), node);
    if (!e) return undefined;
    // The line that closes a directive starts no block: the last one before it.
    if (isClosing(e)) {
      let before = 0;
      for (const l of ix.starts.keys()) if (l < e.start && l > before) before = l;
      return before > 0 ? { at: String(before) } : undefined;
    }
    const at = String(e.start);
    if (node.type === "html") return inSource(node.value, e, ix, range);
    return { at, quote: quoteOf(node, cell, range, e.text) };
  };
}

type Passage = ReturnType<typeof passageOf> & { text: string };

/**
 * Finds the quote that names a passage of a block whose text in the file is
 * `written`, or undefined when only the block can be named. It reads a block's
 * text once, however many comments are on it.
 */
function quoter() {
  const passages = new Map<PhrasingContent[], Passage>();
  const texts = new Map<RootContent, string>();
  const passage = (children: PhrasingContent[]) =>
    getOrMake(passages, children, () => {
      const p = passageOf(children);
      return { ...p, text: p.chars.map((c) => c.ch).join("") };
    });
  return (
    node: RootContent,
    cell: TableCell | undefined,
    range: TreePlace["range"],
    written?: string,
  ): string | undefined => {
    const holder = cell ?? node;
    if (!range || !("children" in holder)) return undefined;
    if (getOrMake(texts, node, () => blockText(node)) !== written) return undefined;
    const quote = quoteIn(passage(holder.children as PhrasingContent[]), range);
    if (quote === undefined || !cell) return quote;
    // In a table it is the first cell with those characters.
    const first = cellsOf(node).find((c) => passage(c.children).text.includes(quote));
    return first === cell ? quote : undefined;
  };
}

function getOrMake<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  const old = map.get(key);
  if (old !== undefined) return old;
  const made = make();
  map.set(key, made);
  return made;
}

const cellsOf = (n: RootContent) =>
  n.type === "table" ? n.children.flatMap((row) => row.children) : [];

/** SPEC 2.4's text of a paragraph, heading or table, or none. */
function blockText(n: RootContent): string {
  if (n.type === "paragraph" || n.type === "heading") return inlineText(n.children);
  return cellsOf(n)
    .map((c) => inlineText(c.children))
    .join("\n");
}

/** The block a path names, how far down the path it is, and its cell when the path goes on to one. */
function walk(edited: Root, path: number[]) {
  let node: RootContent | undefined = edited.children[path[0]];
  for (let depth = 1; node; depth++) {
    if (node.type === "table" || depth >= path.length) {
      const cell =
        node.type === "table" ? node.children[path[depth]]?.children[path[depth + 1]] : undefined;
      return { node, depth, cell };
    }
    node = "children" in node ? (node.children as RootContent[])[path[depth]] : undefined;
  }
  return undefined;
}

/**
 * SPEC 2.4's quote for a passage: its own characters, from the first to the
 * last that show. None when it can have none, or when they are in the block
 * before it too, since a quote names the first place its characters are.
 */
function quoteIn({ chars, length, text }: Passage, range: NonNullable<TreePlace["range"]>) {
  if (length !== range.length) return undefined;
  const inside = (c: Passage["chars"][number]) =>
    c.to > range.from && c.from < range.to && !/[ \n]/.test(c.ch);
  let first = chars.findIndex(inside);
  if (first === -1) return undefined;
  let last = chars.length - 1;
  while (!inside(chars[last])) last--;
  // Never half of a character of two units.
  if (/[\udc00-\udfff]/.test(chars[first].ch) && first > 0) first--;
  if (/[\ud800-\udbff]/.test(chars[last].ch) && last + 1 < chars.length) last++;
  const quote = text.slice(first, last + 1);
  if (quote.length > MAX_QUOTE_CHARS || /[\n\ufffc]/.test(quote)) return undefined;
  return text.indexOf(quote) === first && !holdsHiddenText(quote) ? quote : undefined;
}

/** A place in a block the editor shows as source: the block of it on that line. */
function inSource(value: string, e: IndexedBlock, ix: BodyIndex, range: TreePlace["range"]): Where {
  const at = { at: String(e.start) };
  if (!range || range.length !== value.length) return at;
  const line = e.start + (value.slice(0, range.from).match(/\n/g)?.length ?? 0);
  const inner = ix.starts.get(ix.owners.get(line) ?? -1);
  if (!inner || (inner !== e && inner.raw?.start !== e.start)) return at;
  if (isClosing(inner)) return at;
  // A quote is of the table itself, not of the line that opens its directive.
  if (inner.block.kind === "leaf" && inner.block.inner) return { at: String(inner.start) };
  const quote = sourceQuote(value, range, inner.text ?? "");
  return { at: String(inner.start), ...(quote === undefined ? {} : { quote }) };
}

/** The passage of a source block as a quote of `text`, if it is there once. */
function sourceQuote(value: string, range: { from: number; to: number }, text: string) {
  const half = (at: number) => /^[\ud800-\udbff][\udc00-\udfff]$/.test(value.slice(at - 1, at + 1));
  const [from, to] = [range.from - +half(range.from), range.to + +half(range.to)];
  const quote = value.slice(from, to).trim();
  if (quote === "" || quote.length > MAX_QUOTE_CHARS || /[\n\ufffc]/.test(quote)) return undefined;
  const first = text.indexOf(quote);
  const once = first !== -1 && first === text.lastIndexOf(quote);
  return once && !holdsHiddenText(quote) ? quote : undefined;
}
