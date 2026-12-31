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
import { attrId, attrValue } from "../../../shared/pmd/attrs.js";
import { type BodyIndex, type IndexedBlock, indexBody } from "./anchor.js";
import { ownTable, type PmdBlock } from "./blocks.js";
import { canonicalize, keyOf } from "./canon.js";
import { attrsOf, topLevelCommentLines } from "./comments.js";
import { bodyText, getSection, type PmdContainer } from "./container.js";
import { trimEnds } from "./pair.js";
import type { TreePlace } from "./save-error.js";
import { lacksQuote, staleHolderAt } from "./stale-at.js";

export const MAX_LISTED_COMMENTS = 1_000;
export const MAX_COMMENT_CHARS = 10_000;
export const MAX_NAME_CHARS = 128;

export interface FileComment {
  /**
   * The same comment on every read: its `#id`, or for one without, `~` (which
   * no id holds) and a hash of who, when and what. A repeat gets `~2`, `~3`.
   */
  key: string;
  writer: string;
  date?: string;
  text: string;
  /** The comment this one answers, always one with no `re` of its own. */
  root?: string;
  place?: TreePlace;
  /**
   * The block `at` names lacks the quote (`stale-at.ts`): `holder`, the place is
   * the quote's one holder elsewhere; `lacking`, it is that block all the same.
   * Either way only a guess, which never moves a note that has a place of its own.
   */
  guessed?: "holder" | "lacking";
}

export interface FileComments {
  comments: FileComment[];
  /** Comments past the caps, or that can't be read. */
  skipped: number;
}

interface Read extends FileComment {
  /** Its line in the section, from 1. */
  line: number;
  re?: string;
  at?: number;
  quote?: string;
}

/**
 * A comment with no id gets one when Tandem writes an answer to it. That id
 * holds the comment's key, so it is the same comment before and after.
 */
export const idForKey = (key: string): string | undefined => {
  const m = /^~([0-9a-f]{16})(?:~(\d+))?$/.exec(key);
  return m ? `${GIVEN_ID}${m[1]}${m[2] ? `-${m[2]}` : ""}` : undefined;
};
const GIVEN_ID = "tandem-c-";
function keyOfId(id: string): string {
  const m = /^tandem-c-([0-9a-f]{16})(?:-(\d+))?$/.exec(id);
  return m ? `~${m[1]}${m[2] ? `~${m[2]}` : ""}` : id;
}

/** The section's top-level comments, in file order. */
export function readSection(lines: string[]): { read: Read[]; skipped: number } {
  const read: Read[] = [];
  const used = new Set<string>();
  let skipped = 0;
  for (const [line, end] of topLevelCommentLines(lines)) {
    const c =
      read.length < MAX_LISTED_COMMENTS
        ? readComment(lines[line - 1], lines.slice(line, end - 1))
        : null;
    if (!c) {
      skipped++;
      continue;
    }
    let key = c.key;
    for (let n = 2; used.has(key); n++) key = `${c.key}~${n}`;
    used.add(key);
    read.push({ ...c, key, line });
  }
  return { read, skipped };
}

function readComment(line: string, content: string[]): Omit<Read, "line"> | null {
  const attrs = attrsOf(line);
  if (!attrs) return null;
  const text = content.join("\n").trim();
  if (text.length > MAX_COMMENT_CHARS) return null;
  const value = (key: string) => attrValue(attrs, key);
  const [by, date, quote, at] = [value("by") ?? "", value("date"), value("quote"), value("at")];
  // A highlight has no text, so what it marks is what tells it from the next.
  const what = [by, date ?? "", text, text === "" ? (quote ?? "") : ""];
  const hash = createHash("sha256").update(JSON.stringify(what)).digest("hex").slice(0, 16);
  const id = attrId(attrs);
  const re = value("re");
  return {
    key: id !== undefined && id.length <= MAX_NAME_CHARS ? keyOfId(id) : `~${hash}`,
    writer: by.trim().slice(0, MAX_NAME_CHARS),
    date,
    text,
    re: re === undefined ? undefined : keyOfId(re),
    at: at !== undefined && /^\d{1,9}$/.test(at) ? Number(at) : undefined,
    quote,
  };
}

/** Give each reply the comment its thread starts with. */
function thread(read: Read[]): void {
  const byKey = new Map(read.map((c) => [c.key, c]));
  const order = new Map(read.map((c, i) => [c, i]));
  const at = (c: Read) => order.get(c) as number;
  for (const c of read) {
    const passed: Read[] = [c];
    let up = c.re === undefined ? undefined : byKey.get(c.re);
    while (up && !passed.includes(up)) {
      passed.push(up);
      up = up.re === undefined ? undefined : byKey.get(up.re);
    }
    // An answer to a comment that isn't there starts its own thread. A loop's
    // is the first of its members in the file.
    const loop = up ? passed.slice(passed.indexOf(up)) : passed.slice(-1);
    const top = loop.reduce((a, b) => (at(b) < at(a) ? b : a));
    if (top !== c) c.root = top.key;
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
export function passageOf(children: PhrasingContent[]): { chars: PassageChar[]; length: number } {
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
): TreePlace["range"] {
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
function cellPlace(table: Table, cells: string[], path: number[], quote: string): TreePlace {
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

const innerOf = (b: PmdBlock) => (b.kind === "leaf" ? (b.inner ?? []) : []);

/** A place in a block the editor shows as its source lines. */
function sourcePlace(e: IndexedBlock, ix: BodyIndex, quote?: string): TreePlace {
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
  const own = e.raw || quote === undefined ? e.block : (ownTable(innerOf(e.block)) ?? e.block);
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

type Placed = { place?: TreePlace; guessed?: FileComment["guessed"] };

/** Where `c` is, and whether that is a guess: its `at` went stale (`stale-at.ts`). */
function placeOf(c: Read, ix: BodyIndex): Placed {
  if (c.at === undefined) return {};
  const holder = staleHolderAt(ix, String(c.at), c.quote);
  if (holder) return { place: placeIn(holder, c, ix), guessed: "holder" };
  const e = ix.starts.get(c.at);
  if (!e) return {};
  const lacking = c.quote !== undefined && lacksQuote(e, c.quote);
  return { place: placeIn(e, c, ix), ...(lacking ? { guessed: "lacking" as const } : {}) };
}

function placeIn(e: IndexedBlock, c: Read, ix: BodyIndex): TreePlace {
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
  const { prefix, suffix } = trimEnds(
    canonicalize(disk).map(keyOf),
    canonicalize(edited).map(keyOf),
  );
  return (k) => {
    if (k < prefix) return k;
    return k >= disk.length - suffix ? k + edited.length - disk.length : undefined;
  };
}

/** The file's comments, placed in `edited`, the tree the editor holds now. */
export function listComments(container: PmdContainer, edited: Root): FileComments {
  const section = getSection(container, "comments");
  if (!section) return { comments: [], skipped: 0 };
  const { read, skipped } = readSection(section.lines);
  thread(read);
  if (read.some((c) => c.at !== undefined && c.root === undefined)) {
    const ix = indexBody(bodyText(container));
    const moved = movedBlocks(ix.blocks.map((b) => b.node) as RootContent[], edited.children);
    for (const c of read) {
      const { place, guessed } = c.root === undefined ? placeOf(c, ix) : {};
      const top = place && moved(place.path[0]);
      if (!place || top === undefined) continue;
      c.place = { ...place, path: [top, ...place.path.slice(1)] };
      if (guessed) c.guessed = guessed;
    }
  }
  const comments = read.map(({ key, writer, date, text, root, place, guessed }) => ({
    key,
    writer,
    date,
    text,
    root,
    place,
    ...(guessed ? { guessed } : {}),
  }));
  return { comments, skipped };
}
