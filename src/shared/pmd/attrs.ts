/**
 * PMD attribute blocks (SPEC 3.2): `{#id .class key=value key="quoted value"}`
 * on one line.
 *
 * At most one id, keys unique, an unquoted value has no spaces, quotes or
 * braces, and a quoted value takes `\"` and `\\` as escapes. The block ends at
 * the first closing brace outside a quoted value.
 *
 * Every item keeps its source span, so a caller can rewrite one value (a
 * comment's `at` or `quote`) and leave every other byte of the block alone.
 * Linear in the input: one forward scan, no regular expression over the block.
 */
import { isSpaceOrTab, trimEndBy } from "./space.js";

export interface AttrItem {
  kind: "id" | "class" | "pair";
  /** The key for a pair, the name for an id or class. */
  key: string;
  /** The decoded value for a pair; empty for an id or class. */
  value: string;
  /** Source span of the whole item, `[start, end)` into the scanned string. */
  start: number;
  end: number;
}

export interface AttrBlock {
  items: AttrItem[];
  /** Offset of the opening `{`. */
  start: number;
  /** Offset just past the closing `}`. */
  end: number;
}

const NAME_CHAR = /[A-Za-z0-9_.:-]/;

function isSpace(c: string | undefined): boolean {
  return c === " " || c === "\t";
}

/** An attribute block sits on one line (SPEC 3.2), so a line end ends a bare value. */
function isBareValueChar(c: string): boolean {
  if (c === "\n" || c === "\r") return false;
  return c !== " " && c !== "\t" && c !== '"' && c !== "'" && c !== "{" && c !== "}";
}

/** Read a run of name characters from `i`; returns its end. */
function readName(s: string, i: number): number {
  let j = i;
  while (j < s.length && NAME_CHAR.test(s[j])) j++;
  return j;
}

/** Read a quoted value starting at the opening quote. */
function readQuoted(s: string, i: number): { value: string; end: number } | null {
  let out = "";
  let j = i + 1;
  while (j < s.length) {
    const c = s[j];
    if (c === "\\" && (s[j + 1] === '"' || s[j + 1] === "\\")) {
      out += s[j + 1];
      j += 2;
      continue;
    }
    if (c === '"') return { value: out, end: j + 1 };
    if (c === "\n") return null;
    out += c;
    j++;
  }
  return null;
}

function readBare(s: string, i: number): { value: string; end: number } | null {
  let j = i;
  while (j < s.length && isBareValueChar(s[j])) j++;
  if (j === i) return null;
  return { value: s.slice(i, j), end: j };
}

function readItem(s: string, i: number): AttrItem | null {
  const c = s[i];
  if (c === "#" || c === ".") {
    const end = readName(s, i + 1);
    if (end === i + 1) return null;
    return { kind: c === "#" ? "id" : "class", key: s.slice(i + 1, end), value: "", start: i, end };
  }
  const keyEnd = readName(s, i);
  if (keyEnd === i || s[keyEnd] !== "=") return null;
  const v = s[keyEnd + 1] === '"' ? readQuoted(s, keyEnd + 1) : readBare(s, keyEnd + 1);
  if (!v) return null;
  return { kind: "pair", key: s.slice(i, keyEnd), value: v.value, start: i, end: v.end };
}

/**
 * One id and each key once per block. `seen` holds the keys read so far, and
 * `#` for an id (not a key character), so the check is constant time: a scan
 * of the earlier items made a long block quadratic.
 */
function violatesUniqueness(seen: Set<string>, item: AttrItem): boolean {
  if (item.kind === "class") return false;
  const key = item.kind === "id" ? "#" : item.key;
  if (seen.has(key)) return true;
  seen.add(key);
  return false;
}

/**
 * Parse an attribute block whose `{` is at `start`. Returns null when the text
 * there is not valid attribute syntax (the caller then treats it as text).
 */
export function parseAttrBlock(s: string, start: number): AttrBlock | null {
  if (s[start] !== "{") return null;
  const items: AttrItem[] = [];
  const seen = new Set<string>();
  let i = start + 1;
  while (i < s.length) {
    while (isSpace(s[i])) i++;
    if (s[i] === "}") return { items, start, end: i + 1 };
    const item = readItem(s, i);
    if (!item || violatesUniqueness(seen, item)) return null;
    items.push(item);
    i = item.end;
    if (!isSpace(s[i]) && s[i] !== "}") return null;
  }
  return null;
}

/** The value of `key` in a block, or undefined. */
export function attrValue(block: AttrBlock, key: string): string | undefined {
  return block.items.find((x) => x.kind === "pair" && x.key === key)?.value;
}

/** The id of a block, or undefined. */
export function attrId(block: AttrBlock): string | undefined {
  return block.items.find((x) => x.kind === "id")?.key;
}

/**
 * Write one attribute value. Quoted whenever it holds anything a bare value
 * cannot, and always with the two escapes the spec defines; a newline cannot be
 * written at all (an attribute block is one line), so it becomes a space.
 */
export function formatAttrValue(value: string): string {
  const flat = value.replace(/[\r\n]+/g, " ");
  if (flat.length > 0 && [...flat].every(isBareValueChar)) return flat;
  return `"${flat.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Rewrite a block's pairs: `set` gives keys to set (or, with `null`, to remove).
 * Keys already present are rewritten in place; new keys are appended before the
 * closing brace. Every other byte of the block is kept.
 */
export function rewriteAttrBlock(
  source: string,
  block: AttrBlock,
  set: Record<string, string | null>,
): string {
  let out = source.slice(0, block.start);
  let cursor = block.start;
  const pending = new Map(Object.entries(set));
  for (const item of block.items) {
    if (item.kind !== "pair" || !pending.has(item.key)) continue;
    const next = pending.get(item.key);
    pending.delete(item.key);
    out += source.slice(cursor, item.start);
    if (next === null || next === undefined) {
      // Drop the item and one separating space: the one before it, or for
      // the block's first item the one after it.
      if (/[ \t]$/.test(out)) out = out.slice(0, -1);
      else if (out.endsWith("{") && /[ \t]/.test(source[item.end] ?? "")) {
        cursor = item.end + 1;
        continue;
      }
    } else {
      out += `${item.key}=${formatAttrValue(next)}`;
    }
    cursor = item.end;
  }
  const closing = block.end - 1;
  out += source.slice(cursor, closing);
  for (const [key, value] of pending) {
    if (value === null) continue;
    out += `${out.endsWith("{") ? "" : " "}${key}=${formatAttrValue(value)}`;
  }
  // A block left with nothing but whitespace in it goes, with the space
  // before it.
  if (out.slice(block.start + 1).trim() === "") {
    return trimEndBy(source.slice(0, block.start), isSpaceOrTab) + source.slice(block.end);
  }
  return out + source.slice(closing);
}
