/**
 * Read a `.pmd`'s comments section (SPEC 2.4) for the editor's margin: who said
 * what, which comment answers which, and the place each one names, as a path
 * into the tree the editor holds.
 *
 * The section is a stranger's. Nothing here trusts an id to be unique, an `re`
 * to exist or to be free of loops, or an `at` to name a block: a comment that
 * can't be placed is a whole-document one, and past the caps comments are
 * counted and stay in the file.
 */
import { createHash } from "node:crypto";
import type { PhrasingContent, Root, RootContent, Table } from "mdast";
import { attrId, attrValue, parseAttrBlock } from "../../../shared/pmd/attrs.js";
import { type BodyIndex, type IndexedBlock, indexBody } from "./anchor.js";
import { type LeafBlock, type PmdBlock, parseBody } from "./blocks.js";
import { canonicalize, keyOf } from "./canon.js";
import { bodyText, getSection, type PmdContainer } from "./container.js";

export const MAX_LISTED_COMMENTS = 1_000;
export const MAX_COMMENT_CHARS = 10_000;
const MAX_NAME_CHARS = 128;

/** A place in the edited tree, as `PmdSaveSpot` gives one. */
export interface CommentPlace {
  /** Child indexes from the root to the block, row or cell. */
  path: number[];
  /** Characters inside it, when the passage is known; `length` is all of it. */
  range?: { from: number; to: number; length: number };
}

export interface FileComment {
  /**
   * The same comment on every read: its `#id`, or for one without, `~` (which
   * no id holds) and a hash of who, when and what. A repeat gets `~2`, `~3`.
   */
  key: string;
  by: string;
  date?: string;
  text: string;
  /** The comment this one answers, always one with no `re` of its own. */
  root?: string;
  place?: CommentPlace;
}

export interface FileComments {
  comments: FileComment[];
  /** Comments past the caps, or that can't be read. */
  skipped: number;
}

interface Read extends FileComment {
  re?: string;
  at?: number;
  quote?: string;
}

const COMMENT_OPENER = /^ {0,3}:::? comment(?= |$)/;

/** The section's top-level comments, in file order. */
function readSection(lines: readonly string[]): { read: Read[]; skipped: number } {
  const read: Read[] = [];
  const seen = new Map<string, number>();
  let skipped = 0;
  let depth = 0;
  let open: { line: string; from: number } | undefined;
  const add = (line: string, content: string[]) => {
    const c = read.length < MAX_LISTED_COMMENTS ? readComment(line, content) : null;
    if (!c) {
      skipped++;
      return;
    }
    const n = (seen.get(c.key) ?? 0) + 1;
    seen.set(c.key, n);
    read.push(n > 1 ? { ...c, key: `${c.key}~${n}` } : c);
  };
  for (const b of parseBody(lines.join("\n")).blocks) {
    if (b.kind !== "leaf" || !b.marker) continue;
    const at = b.lines[0].abs - 1;
    const line = lines[at];
    if (b.marker === "leaf") {
      if (depth === 0 && COMMENT_OPENER.test(line)) add(line, []);
    } else if (b.marker === "open") {
      if (depth++ === 0 && COMMENT_OPENER.test(line)) open = { line, from: at + 1 };
    } else if (depth > 0 && --depth === 0 && open) {
      add(open.line, lines.slice(open.from, at));
      open = undefined;
    }
  }
  if (open) add(open.line, lines.slice(open.from));
  return { read, skipped };
}

function readComment(line: string, content: string[]): Read | null {
  const brace = line.indexOf("{");
  const attrs = brace === -1 ? null : parseAttrBlock(line, brace);
  if (!attrs) return null;
  const text = content.join("\n").trim();
  if (text.length > MAX_COMMENT_CHARS) return null;
  const value = (key: string) => attrValue(attrs, key);
  const [by, date, quote, at] = [value("by") ?? "", value("date"), value("quote"), value("at")];
  // A highlight has no text, so what it marks is what tells it from the next.
  const what = [by, date ?? "", text, text === "" ? (quote ?? "") : ""];
  const hash = createHash("sha256").update(JSON.stringify(what)).digest("hex").slice(0, 16);
  const id = attrId(attrs);
  return {
    key: id !== undefined && id.length <= MAX_NAME_CHARS ? id : `~${hash}`,
    by: by.trim().slice(0, MAX_NAME_CHARS),
    date,
    text,
    re: value("re"),
    at: at !== undefined && /^\d{1,9}$/.test(at) ? Number(at) : undefined,
    quote,
  };
}

/** Give each reply the comment its thread starts with. */
function thread(read: Read[]): void {
  const byKey = new Map(read.map((c) => [c.key, c]));
  for (const c of read) {
    const passed = new Set([c]);
    let top = c;
    while (top.re !== undefined) {
      const up = byKey.get(top.re);
      // An answer to a comment that isn't there, or a loop, starts its own thread.
      if (!up || passed.has(up)) break;
      passed.add(up);
      top = up;
    }
    if (top !== c) c.root = top.key;
  }
  // A loop's members would each name another: the first of them is the root.
  for (const c of read) {
    const root = c.root === undefined ? undefined : byKey.get(c.root);
    if (root?.root !== undefined) c.root = root.root === c.key ? undefined : root.root;
  }
}

/** One character of a block's passage text, and the editor characters it stands for. */
interface PassageChar {
  ch: string;
  from: number;
  to: number;
}

/** The object characters of SPEC 2.4: an image, a form field or a page reference. */
const OBJECT = /^(?:!\[|:(?:page|field|check|choice)\{)/;
const NO_TEXT = /^(?:<|\{)/;

/**
 * SPEC 2.4 passage text of a block's inlines, each character with its place in
 * the editor's text for them. An inline the editor shows as source and this
 * doesn't know (`:mark[…]`) is read as that source, so the text then differs
 * from the file's own reading and the caller sees it.
 */
function passageOf(children: PhrasingContent[]): { chars: PassageChar[]; length: number } {
  const out: PassageChar[] = [];
  let at = 0;
  const push = (ch: string, size: number) => {
    const last = out.at(-1);
    const span = { ch, from: at, to: at + size };
    at += size;
    if (/[ \t\n]/.test(ch) && size === 1) {
      if (last && last.ch !== " " && last.ch !== "\r") out.push({ ...span, ch: " " });
    } else out.push(span);
  };
  const walk = (nodes: PhrasingContent[]) => {
    for (const n of nodes) {
      if ("children" in n) walk(n.children as PhrasingContent[]);
      else if (n.type === "break") {
        if (out.at(-1)?.ch === " ") out.pop();
        // `\r` marks a hard break until the end, so it isn't taken for a space.
        out.push({ ch: "\r", from: at, to: at + 1 });
        at += 1;
      } else if ("value" in n && n.type === "html" && OBJECT.test(n.value)) {
        push("\ufffc", n.value.length);
      } else if ("value" in n && n.type === "html" && NO_TEXT.test(n.value)) at += n.value.length;
      else if ("value" in n) for (const ch of n.value.split("")) push(ch, 1);
    }
  };
  walk(children);
  while (out.length > 0 && /[ \r]/.test(out[out.length - 1].ch)) out.pop();
  return { chars: out.map((c) => (c.ch === "\r" ? { ...c, ch: "\n" } : c)), length: at };
}

/** Where `quote` first is in a block, given `text`, the file's own reading of it. */
function passageRange(
  children: PhrasingContent[],
  text: string,
  quote: string,
): CommentPlace["range"] {
  const { chars, length } = passageOf(children);
  const read = chars.map((c) => c.ch).join("");
  const i = read.indexOf(quote);
  if (i === -1 || quote === "" || !text.includes(quote)) return undefined;
  // The two readings differ where source is shown: there only a quote that
  // each holds once is surely the same passage.
  const once = (t: string) => t.indexOf(quote) === t.lastIndexOf(quote);
  if (read !== text && !(once(read) && once(text))) return undefined;
  return { from: chars[i].from, to: chars[i + quote.length - 1].to, length };
}

/** The cell that holds `quote`: the first one, header rows first. */
function cellPlace(table: Table, cells: string[], path: number[], quote: string): CommentPlace {
  let left = cells.findIndex((c) => c.includes(quote));
  if (left === -1) return { path };
  const text = cells[left];
  for (const [r, row] of table.children.entries()) {
    const cell = row.children[left];
    if (cell) {
      return { path: [...path, r, left], range: passageRange(cell.children, text, quote) };
    }
    left -= row.children.length;
  }
  return { path };
}

/** A place in a block the editor shows as its source lines. */
function sourcePlace(e: IndexedBlock, ix: BodyIndex, quote?: string): CommentPlace {
  const holder = e.raw ? ix.starts.get(e.raw.start) : e;
  if (!holder) return { path: e.path };
  const lineAt = new Map<number, number>();
  let at = 0;
  for (const l of holder.block.lines) {
    lineAt.set(l.abs, at);
    at += l.text.length + 1;
  }
  const length = at - 1;
  // A passage of the directive is one of its own table (its first), not of a column line.
  const own = e.raw || quote === undefined ? e.block : (ownTable(e.block) ?? e.block);
  const [first, last] = [own.lines[0], own.lines[own.lines.length - 1]];
  for (const l of quote ? own.lines : []) {
    const i = l.text.indexOf(quote as string);
    const from = (lineAt.get(l.abs) ?? 0) + i;
    const to = from + (quote as string).length;
    if (i !== -1) return { path: e.path, range: { from, to, length } };
  }
  const range = {
    from: lineAt.get(first.abs) ?? 0,
    to: (lineAt.get(last.abs) ?? 0) + last.text.length,
    length,
  };
  return { path: e.path, range };
}

function ownTable(b: PmdBlock): LeafBlock | undefined {
  const inner = b.kind === "leaf" ? (b.inner ?? []) : [];
  return inner.find((c): c is LeafBlock => c.kind === "leaf" && c.cells !== undefined);
}

function placeOf(c: Read, ix: BodyIndex): CommentPlace | undefined {
  const e = c.at === undefined ? undefined : ix.starts.get(c.at);
  if (!e) return undefined;
  const { block, path } = e;
  if (block.kind !== "leaf") return { path };
  if (e.raw || block.node.type === "html") return sourcePlace(e, ix, c.quote);
  if (c.quote === undefined || e.text === undefined) return { path };
  if (block.node.type === "table") return cellPlace(block.node, block.cells ?? [], path, c.quote);
  if (block.node.type !== "paragraph" && block.node.type !== "heading") return { path };
  return { path, range: passageRange(block.node.children, e.text, c.quote) };
}

/**
 * Where each top-level block of the file is in the edited tree. The blocks
 * alike from the start and from the end are the same ones; between them the
 * text has changed, and a place there is left out.
 */
function movedBlocks(
  disk: RootContent[],
  edited: RootContent[],
): (k: number) => number | undefined {
  const a = canonicalize(disk).map(keyOf);
  const b = canonicalize(edited).map(keyOf);
  const min = Math.min(a.length, b.length);
  let start = 0;
  while (start < min && a[start] === b[start]) start++;
  let end = 0;
  while (end < min - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return (k) => {
    if (k < start) return k;
    return k >= a.length - end ? k + b.length - a.length : undefined;
  };
}

/** The file's comments, placed in `edited`, the tree the editor holds now. */
export function listComments(container: PmdContainer, edited: Root): FileComments {
  const section = getSection(container, "comments");
  if (!section) return { comments: [], skipped: 0 };
  const { read, skipped } = readSection(section.lines);
  thread(read);
  if (read.some((c) => c.at !== undefined && c.root === undefined)) {
    const body = bodyText(container);
    const ix = indexBody(body);
    const disk = parseBody(body).blocks.map((b) => b.node) as RootContent[];
    const moved = movedBlocks(disk, edited.children);
    for (const c of read) {
      const place = c.root === undefined ? placeOf(c, ix) : undefined;
      const top = place && moved(place.path[0]);
      if (place && top !== undefined) c.place = { ...place, path: [top, ...place.path.slice(1)] };
    }
  }
  const comments = read.map(({ key, by, date, text, root, place }) => ({
    key,
    by,
    date,
    text,
    root,
    place,
  }));
  return { comments, skipped };
}
