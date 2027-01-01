/**
 * PMD attribute blocks (SPEC 3.2): `{#id .class key=value key="quoted value"}`
 * on one line.
 *
 * At most one `#id`, each key once. An id and a class are letters and digits of
 * any script, `_`, `:` and `-`; a key is ASCII. A value that isn't quoted ends at
 * a space, a tab or a brace. Escapes and characters by name or number are read
 * in every value. Anything else makes the whole block text.
 *
 * Every item keeps its source span, so a caller can rewrite one value (a
 * comment's `at` or `quote`) and leave every other byte of the block alone.
 */
import { matchEntity, unescapeString } from "./entities.js";
import { pastBlanks } from "./inline-spans.js";
import { isIdChar, isIdName, runWhile } from "./letters.js";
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

const KEY = /[A-Za-z][A-Za-z0-9_-]*/y;
const BARE = /[^ \t}"{\n]+/y;

/** An item as written: its span, its key's end, and for a pair its value's span. */
interface Span {
  start: number;
  end: number;
  keyEnd: number;
  from: number;
  to: number;
}

/** The end (at the closing quote) of the quoted value whose opening quote is at `i`, or -1. */
function quotedEnd(s: string, i: number): number {
  const quote = s[i];
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j];
    if (c === quote) return j;
    if (c === "\n") return -1;
    if (c === "\\" && (s[j + 1] === '"' || s[j + 1] === "'" || s[j + 1] === "\\")) j++;
  }
  return -1;
}

/** The end of the sticky match at `i`, or -1. */
function matchEnd(re: RegExp, s: string, i: number): number {
  re.lastIndex = i;
  return re.test(s) ? re.lastIndex : -1;
}

/** The item at `i`, which a space, a tab or the closing brace must follow. */
function readSpan(s: string, i: number): Span | null {
  const span = spanAt(s, i);
  if (!span) return null;
  const after = s[span.end];
  return after === " " || after === "\t" || after === "}" ? span : null;
}

function spanAt(s: string, i: number): Span | null {
  if (s[i] === "#" || s[i] === ".") {
    const end = runWhile(s, i + 1, isIdChar);
    return end === i + 1 ? null : { start: i, end, keyEnd: end, from: end, to: end };
  }
  const keyEnd = matchEnd(KEY, s, i);
  if (keyEnd === -1 || s[keyEnd] !== "=") return null;
  const v = keyEnd + 1;
  if (s[v] === '"' || s[v] === "'") {
    const close = quotedEnd(s, v);
    return close === -1 ? null : { start: i, end: close + 1, keyEnd, from: v + 1, to: close };
  }
  const end = matchEnd(BARE, s, v);
  return end === -1 ? null : { start: i, end, keyEnd, from: v, to: end };
}

/** What may be in a block once: a key, `#` for an id, or nothing for a class. */
function onceKey(s: string, span: Span): string | null {
  if (s[span.start] === ".") return null;
  return s[span.start] === "#" ? "#" : s.slice(span.start, span.keyEnd);
}

function itemOf(s: string, span: Span): AttrItem {
  const { start, end } = span;
  const c = s[start];
  if (c === "#" || c === ".") {
    return {
      kind: c === "#" ? "id" : "class",
      key: s.slice(start + 1, end),
      value: "",
      start,
      end,
    };
  }
  // A line end written by its number is a space: a value is one line.
  const value = unescapeString(s.slice(span.from, span.to)).replaceAll("\n", " ");
  return { kind: "pair", key: s.slice(start, span.keyEnd), value, start, end };
}

/**
 * Parse an attribute block whose `{` is at `start`. Returns null when the text
 * there is not valid attribute syntax (the caller then treats it as text).
 * Where one text is asked about at many of its `{`, use `AttrScan`.
 */
export function parseAttrBlock(s: string, start: number): AttrBlock | null {
  if (s[start] !== "{") return null;
  const items: AttrItem[] = [];
  const seen = new Set<string>();
  let i = pastBlanks(s, start + 1);
  while (s[i] !== "}") {
    const span = readSpan(s, i);
    if (!span) return null;
    const once = onceKey(s, span);
    if (once !== null && seen.has(once)) return null;
    if (once !== null) seen.add(once);
    items.push(itemOf(s, span));
    i = pastBlanks(s, span.end);
  }
  return { items, start, end: i + 1 };
}

/** An item and the place past the blanks after it, where the next one or the `}` is. */
interface Step {
  span: Span;
  next: number;
}

/**
 * The attribute blocks of one text, all found together in time linear in it. A
 * block tried at each `{` by itself takes quadratic time where the tries run
 * into one another, as in `{a=x' b='{c=x' d='{…`: here an item is read once for
 * every block that holds it.
 */
export class AttrScan {
  private readonly steps = new Map<number, Step | null>();
  /** Where an item starts from which the rest of a block is valid, and that block's end. */
  private readonly ends = new Map<number, number>();
  /** For each key asked about, its value in the rest of a block from each item on. */
  private readonly values = new Map<string, Map<number, string | undefined>>();
  private ready = false;

  constructor(readonly s: string) {}

  /** The end (past the `}`) of the block whose `{` is at `start`, or -1 if none is there. */
  endOf(start: number): number {
    if (this.s[start] !== "{") return -1;
    if (!this.ready) this.readAll();
    return this.ends.get(pastBlanks(this.s, start + 1)) ?? -1;
  }

  /** The block whose `{` is at `start`, or null. */
  at(start: number): AttrBlock | null {
    const end = this.endOf(start);
    if (end === -1) return null;
    return { items: this.itemsFrom(start), start, end };
  }

  /**
   * The value of `key` in the block whose `{` is at `start`, or undefined. Where
   * blocks run into one another, every item is looked at once for each key.
   */
  value(start: number, key: string): string | undefined {
    if (this.endOf(start) === -1) return undefined;
    const known = this.values.get(key) ?? new Map<number, string | undefined>();
    this.values.set(key, known);
    const passed: number[] = [];
    let found: string | undefined;
    for (let i = pastBlanks(this.s, start + 1); ; ) {
      if (known.has(i)) {
        found = known.get(i);
        break;
      }
      passed.push(i);
      const step = this.steps.get(i);
      if (!step) break;
      if (onceKey(this.s, step.span) === key) {
        found = itemOf(this.s, step.span).value;
        break;
      }
      i = step.next;
    }
    for (const i of passed) known.set(i, found);
    return found;
  }

  /** The items after the `{` at `start`, up to the first thing that is none. */
  private itemsFrom(start: number): AttrItem[] {
    const items: AttrItem[] = [];
    let i = pastBlanks(this.s, start + 1);
    for (let step = this.steps.get(i); step; step = this.steps.get(i)) {
      items.push(itemOf(this.s, step.span));
      i = step.next;
    }
    return items;
  }

  private readAll(): void {
    this.ready = true;
    const { s, steps } = this;
    /** For each place, the starts of the items that lead to it. */
    const from = new Map<number, number[]>();
    const closes: number[] = [];
    for (let at = s.indexOf("{"); at !== -1; at = s.indexOf("{", at + 1)) {
      let i = pastBlanks(s, at + 1);
      while (!steps.has(i)) {
        if (s[i] === "}") {
          steps.set(i, null);
          closes.push(i);
          break;
        }
        const span = readSpan(s, i);
        const step = span && { span, next: pastBlanks(s, span.end) };
        steps.set(i, step);
        if (!step) break;
        const list = from.get(step.next);
        if (list) list.push(i);
        else from.set(step.next, [i]);
        i = step.next;
      }
    }
    for (const close of closes) this.validFrom(close, from);
  }

  /** Walk back from a `}` over every chain of items that ends there and repeats no key. */
  private validFrom(close: number, from: ReadonlyMap<number, number[]>): void {
    const seen = new Set<string>();
    this.ends.set(close, close + 1);
    const todo: (number | string)[] = [...(from.get(close) ?? [])];
    for (let top = todo.pop(); top !== undefined; top = todo.pop()) {
      // A key, pushed under what comes before its item: that is all done.
      if (typeof top === "string") {
        seen.delete(top);
        continue;
      }
      const once = onceKey(this.s, (this.steps.get(top) as Step).span);
      if (once !== null && seen.has(once)) continue;
      if (once !== null) {
        seen.add(once);
        todo.push(once);
      }
      this.ends.set(top, close + 1);
      for (const at of from.get(top) ?? []) todo.push(at);
    }
  }
}

/** Where the whole of `s` from some `{` on, after a blank or at its start, is one block; or -1. */
export function trailingBlock(s: string): number {
  if (!s.endsWith("}")) return -1;
  const scan = new AttrScan(s);
  for (let at = s.indexOf("{"); at !== -1; at = s.indexOf("{", at + 1)) {
    if ((at === 0 || isSpaceOrTab(s[at - 1])) && scan.endOf(at) === s.length) return at;
  }
  return -1;
}

/** The value of `key` in a block, or undefined. */
export function attrValue(block: AttrBlock, key: string): string | undefined {
  return block.items.find((x) => x.kind === "pair" && x.key === key)?.value;
}

/** The id of a block, `#x` or else `id=x`, or undefined. */
export function attrId(block: AttrBlock): string | undefined {
  const own = block.items.find((x) => x.kind === "id")?.key;
  if (own !== undefined) return own;
  const pair = attrValue(block, "id");
  return pair !== undefined && isIdName(pair) ? pair : undefined;
}

/** The classes of a block, `.a .b` and `class="a b"`, in the order they are written. */
export function attrClasses(block: AttrBlock): string[] {
  return block.items.flatMap(({ kind, key, value }) => {
    if (kind === "class") return [key];
    if (kind !== "pair" || key !== "class") return [];
    const names = value.split(/[ \t]+/).filter((name) => name !== "");
    return names.every(isIdName) ? names : [];
  });
}

/** What a value can't hold unless it is quoted, apart from an `&` that starts a character's name. */
const NEEDS_QUOTES = /[ \t"'{}\\]/;

/**
 * Write one attribute value, as it reads back: quoted whenever it holds
 * anything a bare value cannot. A line end can't be written (an attribute
 * block is one line), so it becomes a space.
 */
export function formatAttrValue(value: string): string {
  const flat = value.replace(/[\r\n]+/g, " ");
  const named = namedChars(flat);
  if (flat !== "" && !NEEDS_QUOTES.test(flat) && named.size === 0) return flat;
  let out = "";
  for (let i = 0; i < flat.length; i++) {
    if (flat[i] === "\\" || flat[i] === '"' || named.has(i)) out += "\\";
    out += flat[i];
  }
  return `"${out}"`;
}

/** Where in `s` a character is written by name or number, which a value would read. */
function namedChars(s: string): Set<number> {
  const at = new Set<number>();
  for (let i = s.indexOf("&"); i !== -1; i = s.indexOf("&", i + 1)) {
    if (matchEntity(s, i)) at.add(i);
  }
  return at;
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
