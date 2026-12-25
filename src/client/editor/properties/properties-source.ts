import {
  type Document,
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  Lexer,
  type Node,
  parseDocument,
  type Scalar,
  visit,
} from "yaml";
import { isFrontmatterSource } from "../../../shared/frontmatter";

/**
 * A note's YAML properties, read from its front matter source and edited in it.
 *
 * An edit replaces the source of the one value it is about; nothing is ever
 * written out again from the parsed form, so quotes, comments, order and
 * indentation that the edit isn't about stay as they were. Every edit is checked
 * before it is handed back (`verify`): the result has to read as exactly the
 * intended change. An edit that can't be made that way is refused, and the text
 * is still there to edit.
 *
 * Loaded only when a note has properties to show: the parser is 30 KB gzipped.
 */

export type PropertyKind =
  | "text"
  | "list"
  | "tags"
  | "number"
  | "checkbox"
  | "date"
  | "datetime"
  /** Shown, not edited here: nested values, text over several lines, and what only some programs read as text. */
  | "fixed";

/** How a text value is quoted. */
export type Quotes = "" | "'" | '"';

export interface Property {
  name: string;
  kind: PropertyKind;
  /** The text; for a number or a date, as written; for a checkbox, `true` or `false`. */
  value: string;
  /** A list's items. */
  items: string[];
  quotes: Quotes;
}

export type Unreadable = "toml" | "invalid" | "unsupported" | "large";

export type Reading = { ok: true; properties: Property[] } | { ok: false; reason: Unreadable };

export type PropertyEdit =
  /** `quotes`: how the value was quoted when the user started on it. */
  | { type: "set"; name: string; value: string; kind: PropertyKind; quotes?: Quotes }
  | { type: "add-item"; name: string; value: string; kind: "list" | "tags" }
  | { type: "remove-item"; name: string; index: number }
  | { type: "rename"; name: string; to: string }
  | { type: "add"; name: string; kind: PropertyKind }
  | { type: "remove"; name: string };

export type EditResult =
  | { ok: true; source: string }
  | { ok: false; reason: "invalid-value" | "invalid-name" | "name-taken" | "unsupported" };

const MAX_LENGTH = 8 * 1024;
const MAX_PROPERTIES = 200;

const NUMBER = /^[-+]?(?:\.\d+|\d+(?:\.\d*)?)(?:[eE][-+]?\d+)?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/;

/** What of `kind` `text` is a valid value for, by the forms the kinds are read by. */
export function isValidValue(kind: PropertyKind, text: string): boolean {
  if (kind === "number") return NUMBER.test(text);
  if (kind === "checkbox") return text === "true" || text === "false";
  if (kind === "date") return DATE.test(text) && isCalendarDay(text);
  if (kind === "datetime") return DATETIME.test(text) && isMoment(text);
  return kind === "text";
}

/** A time of day as the browser's own field has it: `24:00` and a second of 60 are none. */
const isMoment = (text: string) =>
  isCalendarDay(text.slice(0, 10)) && /T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(text);

function isCalendarDay(day: string): boolean {
  if (day.startsWith("0000")) return false; // no such year in a date field either
  const date = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day);
}

/** One top-level property and where its parts are in the YAML between the fences. */
interface Entry extends Property {
  /** The key's first character, always the first of its line. */
  start: number;
  keyEnd: number;
  colon: number;
  /** The value's own source; empty, right after the colon, when it has none. */
  from: number;
  to: number;
  node: Node | null;
}

/** A front matter source as its fences and the YAML between them. */
interface Parts {
  open: string;
  yaml: string;
  close: string;
}

function split(source: string): Parts {
  const open = source.indexOf("\n") + 1;
  const close = source.lastIndexOf("\n") + 1;
  return {
    open: source.slice(0, open),
    yaml: source.slice(open, close),
    close: source.slice(close),
  };
}

const parse = (yaml: string, version: "1.1" | "1.2" = "1.2"): Document.Parsed =>
  parseDocument(yaml, { version, prettyErrors: false });

export function readProperties(source: string): Reading {
  const read = readEntries(source);
  if (!Array.isArray(read)) return { ok: false, reason: read };
  return { ok: true, properties: read.map(toProperty) };
}

function toProperty({ name, kind, value, items, quotes }: Entry): Property {
  return { name, kind, value, items, quotes };
}

/** Why the list can't show `source`, from its text alone. */
function unreadableText(source: string): Unreadable | null {
  if (!isFrontmatterSource(source)) return "invalid";
  if (source.startsWith("+")) return "toml";
  if (source.length > MAX_LENGTH) return "large";
  return source.includes("\r") ? "unsupported" : null;
}

function unreadableYaml(doc: Document.Parsed): Unreadable | null {
  if (doc.errors.length > 0) return "invalid";
  const beyond = doc.warnings.length > 0 || doc.directives?.docStart || usesReferences(doc);
  return beyond ? "unsupported" : null;
}

function readEntries(source: string): Entry[] | Unreadable {
  const badText = unreadableText(source);
  if (badText) return badText;
  const { yaml } = split(source);
  const doc = parse(yaml);
  const badYaml = unreadableYaml(doc);
  if (badYaml) return badYaml;
  const map = doc.contents;
  if (map === null || (isScalar(map) && map.value === null)) {
    return isBlank(yaml) ? [] : "unsupported";
  }
  if (!isMap(map) || map.flow) return "unsupported";
  if (map.items.length > MAX_PROPERTIES) return "large";
  const entries: Entry[] = [];
  for (const pair of map.items) {
    const entry = readEntry(yaml, pair.key as Node, pair.value as Node | null);
    if (!entry) return "unsupported";
    entries.push(entry);
  }
  return entries;
}

/** Nothing but blank lines and comments. */
const isBlank = (yaml: string) => /^(?:[ \t]*(?:#.*)?(?:\n|$))*$/.test(yaml);

/** Anchors, aliases and tags: a value elsewhere may depend on the one being edited. */
function usesReferences(doc: Document.Parsed): boolean {
  let found = false;
  visit(doc, {
    Node(_key, node) {
      if (isAlias(node) || node.anchor || node.tag) {
        found = true;
        return visit.BREAK;
      }
    },
  });
  return found;
}

function readEntry(yaml: string, key: Node, node: Node | null): Entry | null {
  if (!isScalar(key) || typeof key.value !== "string" || key.value === "<<" || !key.range) {
    return null;
  }
  const [start, keyEnd] = key.range;
  // `? key` and an indented mapping do not start their line with the key.
  if (start > 0 && yaml[start - 1] !== "\n") return null;
  const colon = yaml.indexOf(":", keyEnd);
  if (colon < 0 || yaml.slice(keyEnd, colon).trim() !== "") return null;
  const place = { name: key.value, start, keyEnd, colon, node };
  if (!node?.range || (isScalar(node) && node.value === null && node.range[0] === node.range[1])) {
    return { ...place, from: colon + 1, to: colon + 1, ...text("") };
  }
  const from = node.range[0];
  const to = endOf(yaml, node);
  return { ...place, from, to, ...readValue(key.value, yaml.slice(from, to), node) };
}

type Value = Pick<Property, "kind" | "value" | "items" | "quotes">;

const text = (value: string, quotes: Quotes = ""): Value => ({
  kind: "text",
  value,
  items: [],
  quotes,
});

function readValue(name: string, source: string, node: Node): Value {
  const fixed: Value = {
    kind: "fixed",
    value: source.replace(/\s+/g, " ").trim(),
    items: [],
    quotes: "",
  };
  if (isSeq(node)) {
    const items = node.items.map((item) => (isNode(item) ? itemText(item) : null));
    if (items.includes(null)) return fixed;
    const kind = name === "tags" ? "tags" : "list";
    return { kind, value: "", items: items as string[], quotes: "" };
  }
  if (!isScalar(node) || source.includes("\n") || node.type?.startsWith("BLOCK")) return fixed;
  if (typeof node.value === "string") return readString(node as Scalar<string>, fixed);
  if (node.value === null) return text("");
  if (typeof node.value === "boolean") return { ...text(String(node.value)), kind: "checkbox" };
  return NUMBER.test(source) ? { ...text(source), kind: "number" } : fixed;
}

function readString(node: Scalar<string>, fixed: Value): Value {
  if (node.type === "QUOTE_SINGLE") return text(node.value, "'");
  if (node.type === "QUOTE_DOUBLE") return oneLine(text(node.value, '"'));
  for (const kind of ["date", "datetime"] as const) {
    if (isValidValue(kind, node.value)) return { ...text(node.value), kind };
  }
  // `yes` or `2026-11-03T10:00:00Z` is no text to a YAML 1.1 program, and an edited
  // one would be written in quotes, as text.
  return readsAsText(node.value, false) ? text(node.value) : fixed;
}

/** Text with a line break of its own (`"a\nb"`) has no single-line field to be edited in. */
const oneLine = (value: Value): Value =>
  /[\n\r]/.test(value.value) ? { ...value, kind: "fixed" } : value;

/** A list item as shown, or null for one that isn't a single value on one line. */
function itemText(item: Node): string | null {
  if (!isScalar(item) || item.value === null || item.type?.startsWith("BLOCK")) return null;
  const shown = typeof item.value === "string" ? item.value : (item.source ?? String(item.value));
  return /[\n\r]/.test(shown) ? null : shown;
}

/** Where a node's own source ends: before a trailing comment and blank lines. */
function endOf(yaml: string, node: Node): number {
  const [from, to] = node.range as [number, number, number];
  if (isMap(node) && !node.flow && node.items.length > 0) {
    const pair = node.items[node.items.length - 1];
    const last = (pair.value ?? pair.key) as Node;
    return last?.range ? endOf(yaml, last) : to;
  }
  if (isSeq(node) && !node.flow && node.items.length > 0) {
    const last = node.items[node.items.length - 1] as Node;
    return last?.range ? endOf(yaml, last) : to;
  }
  return from + yaml.slice(from, to).replace(/[ \t\n]+$/, "").length;
}

const lineStart = (yaml: string, at: number) => yaml.lastIndexOf("\n", at - 1) + 1;
/** The start of the line after the one `at` is on. The YAML always ends with a line break. */
const lineAfter = (yaml: string, at: number) => yaml.indexOf("\n", at) + 1;

/* ------------------------------------------------------------------------- */
/* Editing                                                                   */
/* ------------------------------------------------------------------------- */

/** An edit made on the YAML, and what it should read as. */
interface Change {
  yaml: string;
  expected: Property[];
  /** Which property the edit is about; the others keep their source. */
  touched: string;
  /** Source that went, and its comments with it. */
  cut?: [number, number];
}

const refuse = (reason: Extract<EditResult, { ok: false }>["reason"]): EditResult => ({
  ok: false,
  reason,
});

export function applyPropertyEdit(source: string, edit: PropertyEdit): EditResult {
  const entries = readEntries(source);
  if (!Array.isArray(entries)) return refuse("unsupported");
  const parts = split(source);
  const change = makeChange(parts.yaml, entries, edit);
  if ("reason" in change) return refuse(change.reason);
  const next = parts.open + change.yaml + parts.close;
  return verify(parts.yaml, entries, change, next)
    ? { ok: true, source: next }
    : refuse("unsupported");
}

type Made = Change | { reason: Extract<EditResult, { ok: false }>["reason"] };

function makeChange(yaml: string, entries: Entry[], edit: PropertyEdit): Made {
  if (edit.type === "add") return addProperty(yaml, entries, edit);
  const entry = entries.find((e) => e.name === edit.name);
  if (!entry) return { reason: "unsupported" };
  const expect = (to: Partial<Property> | null): Property[] =>
    entries.flatMap((e) => {
      if (e !== entry) return [toProperty(e)];
      return to ? [{ ...toProperty(e), ...to }] : [];
    });
  switch (edit.type) {
    case "set":
      return setValue(yaml, entry, edit, expect);
    case "add-item":
      return addItem(yaml, entry, edit, expect);
    case "remove-item":
      return removeItem(yaml, entry, edit.index, expect);
    case "rename":
      return renameProperty(yaml, entries, entry, edit.to, expect);
    case "remove": {
      // An indented comment below the value is its own: left, it could end up in the
      // text block above.
      const below = lineAfter(yaml, entry.to);
      const own = /^(?:(?:[ \t]*\n)*[ \t]+#.*\n)+/.exec(yaml.slice(below))?.[0].length ?? 0;
      const cut: [number, number] = [entry.start, below + own];
      return { yaml: without(yaml, cut), expected: expect(null), touched: entry.name, cut };
    }
  }
}

type Expect = (to: Partial<Property> | null) => Property[];

const without = (yaml: string, [from, to]: [number, number]) =>
  yaml.slice(0, from) + yaml.slice(to);

/** `yaml` with the entry's value source replaced; an empty one leaves `key:`. */
function withValue(yaml: string, entry: Entry, value: string): string {
  const head = yaml.slice(0, entry.colon + 1);
  const rest = yaml.slice(entry.to);
  const comment = /^[ \t]*#/.test(rest) ? ` ${rest.trimStart()}` : null;
  const tail = comment ?? rest.replace(/^[ \t]+/, "");
  return value ? `${head} ${value}${tail}` : head + tail;
}

function setValue(
  yaml: string,
  entry: Entry,
  edit: Extract<PropertyEdit, { type: "set" }>,
  expect: Expect,
): Made {
  if (entry.items.length > 0 || entry.kind === "fixed") return { reason: "unsupported" };
  const { value, kind } = edit;
  if (value === "") {
    const expected = expect({ ...text("") });
    return { yaml: withValue(yaml, entry, ""), expected, touched: entry.name };
  }
  if (!isValidValue(kind, value) || /[\n\r]/.test(value)) return { reason: "invalid-value" };
  const encoded = kind === "text" ? encodeText(value, edit.quotes ?? "", false) : value;
  const quotes = kind === "text" ? quotesOf(encoded) : "";
  return {
    yaml: withValue(yaml, entry, encoded),
    expected: expect({ ...text(value, quotes), kind }),
    touched: entry.name,
  };
}

function addItem(
  yaml: string,
  entry: Entry,
  edit: Extract<PropertyEdit, { type: "add-item" }>,
  expect: Expect,
): Made {
  if (!edit.value || /[\n\r]/.test(edit.value)) return { reason: "invalid-value" };
  const items = [...entry.items, edit.value];
  const expected = expect({ kind: edit.kind, value: "", items, quotes: "" });
  const touched = entry.name;
  const seq = isSeq(entry.node) ? entry.node : null;
  if (!seq && entry.value !== "") return { reason: "unsupported" };
  if (!seq || seq.items.length === 0) {
    // As a block list, one item a line, which is how Obsidian writes lists.
    const emptied = withValue(yaml, entry, "");
    const at = lineAfter(emptied, entry.colon);
    const line = `  - ${encodeText(edit.value, "", false)}\n`;
    return { yaml: emptied.slice(0, at) + line + emptied.slice(at), expected, touched };
  }
  if (seq.flow) {
    const flow = flowList(yaml, entry, [
      ...itemSources(yaml, seq.items as Node[]),
      encodeText(edit.value, "", true),
    ]);
    return flow ? { yaml: flow, expected, touched } : { reason: "unsupported" };
  }
  const last = seq.items[seq.items.length - 1] as Node;
  const lead = itemLead(yaml, last);
  const at = lineAfter(yaml, entry.to);
  const line = `${lead}${encodeText(edit.value, "", false)}\n`;
  return { yaml: yaml.slice(0, at) + line + yaml.slice(at), expected, touched };
}

function removeItem(yaml: string, entry: Entry, index: number, expect: Expect): Made {
  const seq = entry.node;
  if (!isSeq(seq) || !seq.items[index]) return { reason: "unsupported" };
  const expected = expect({ items: entry.items.filter((_, i) => i !== index) });
  const touched = entry.name;
  if (seq.flow) {
    const sources = itemSources(yaml, seq.items as Node[]).filter((_, i) => i !== index);
    const flow = flowList(yaml, entry, sources);
    return flow ? { yaml: flow, expected, touched } : { reason: "unsupported" };
  }
  const item = seq.items[index] as Node;
  const at = (item.range as [number, number, number])[0];
  const cut: [number, number] = [lineStart(yaml, at), lineAfter(yaml, endOf(yaml, item))];
  let next = without(yaml, cut);
  if (seq.items.length === 1) {
    next = `${next.slice(0, entry.colon + 1)} []${next.slice(entry.colon + 1)}`;
  }
  return { yaml: next, expected, touched, cut };
}

/** `  - ` as the list's own items have it. */
function itemLead(yaml: string, item: Node): string {
  const at = (item.range as [number, number, number])[0];
  return yaml.slice(lineStart(yaml, at), at);
}

const itemSources = (yaml: string, items: Node[]) =>
  items.map((item) => yaml.slice(...(item.range?.slice(0, 2) as [number, number])));

/** `[a, b]` written again from its items' own source, when it is on one line. */
function flowList(yaml: string, entry: Entry, sources: string[]): string | null {
  if (yaml.slice(entry.from, entry.to).includes("\n")) return null;
  return withValue(yaml, entry, `[${sources.join(", ")}]`);
}

function renameProperty(
  yaml: string,
  entries: Entry[],
  entry: Entry,
  to: string,
  expect: Expect,
): Made {
  if (!isValidName(to)) return { reason: "invalid-name" };
  if (entries.some((e) => e !== entry && e.name === to)) return { reason: "name-taken" };
  // A list is a tags list by its name.
  const kind = isSeq(entry.node) && entry.kind !== "fixed" ? listKind(to) : entry.kind;
  return {
    yaml: yaml.slice(0, entry.start) + encodeName(to) + yaml.slice(entry.keyEnd),
    expected: expect({ name: to, kind }),
    touched: entry.name,
  };
}

const listKind = (name: string): PropertyKind => (name === "tags" ? "tags" : "list");
/** `<<` merges another mapping in, whatever it is quoted with. */
const isValidName = (name: string) =>
  name.trim() === name && name !== "" && name !== "<<" && !/[\n\r]/.test(name);

function addProperty(
  yaml: string,
  entries: Entry[],
  { name, kind }: Extract<PropertyEdit, { type: "add" }>,
): Made {
  if (!isValidName(name)) return { reason: "invalid-name" };
  if (entries.some((e) => e.name === name)) return { reason: "name-taken" };
  let value = "";
  let read = text("");
  if (kind === "checkbox") {
    value = " false";
    read = { ...text("false"), kind };
  } else if (kind === "list" || kind === "tags") {
    value = " []";
    read = { ...text(""), kind: listKind(name) };
  }
  return {
    yaml: `${yaml}${encodeName(name)}:${value}\n`,
    expected: [...entries.map(toProperty), { name, ...read }],
    touched: name,
  };
}

/* ------------------------------------------------------------------------- */
/* Writing one value                                                         */
/* ------------------------------------------------------------------------- */

const quotesOf = (encoded: string): Quotes =>
  encoded[0] === "'" || encoded[0] === '"' ? encoded[0] : "";

/**
 * `value` as YAML that reads back as that very text: plain when no program would
 * take it for anything else, else in quotes. `prefer` keeps the quotes it had.
 */
function encodeText(value: string, prefer: Quotes, inFlow: boolean): string {
  if (!prefer && readsAsText(value, inFlow)) return value;
  // Single quotes have no escapes, so they can't hold a control character.
  const single = !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value);
  const quotesInside = /["\\]/.test(value) && !value.includes("'");
  if (single && (prefer === "'" || (prefer === "" && quotesInside))) {
    return `'${value.replaceAll("'", "''")}'`;
  }
  return JSON.stringify(value);
}

/** Whether unquoted `value` is the text itself, by YAML 1.2 and by 1.1 (`yes`, `12:30`). */
function readsAsText(value: string, inFlow: boolean): boolean {
  if (DATE.test(value) || DATETIME.test(value) || !/^[^\p{Cc}\p{Cs}]*$/u.test(value)) return false;
  return (["1.2", "1.1"] as const).every((version) => {
    const doc = parse(inFlow ? `k: [${value}, x]\n` : `k: ${value}\n`, version);
    if (doc.errors.length > 0 || doc.warnings.length > 0 || usesReferences(doc)) return false;
    const node = doc.getIn(inFlow ? ["k", 0] : ["k"], true);
    const whole = !inFlow || doc.getIn(["k", 1]) === "x";
    return whole && isScalar(node) && node.type === "PLAIN" && node.value === value;
  });
}

function encodeName(name: string): string {
  const plain = (["1.2", "1.1"] as const).every((version) => {
    const doc = parse(`${name}: 1\n`, version);
    if (doc.errors.length > 0 || usesReferences(doc) || !isMap(doc.contents)) return false;
    const [pair, more] = doc.contents.items;
    const key = pair?.key;
    return (
      !more && !doc.contents.flow && isScalar(key) && key.type === "PLAIN" && key.value === name
    );
  });
  return plain && !/[\p{Cc}\p{Cs}]/u.test(name) ? name : JSON.stringify(name);
}

/* ------------------------------------------------------------------------- */
/* Checking                                                                  */
/* ------------------------------------------------------------------------- */

/**
 * Whether `next` reads as exactly the intended change: the same properties in the
 * same order but for the edited one, every other property's source and value as they
 * were (blank lines below a `|+` text are part of it), and every comment still there.
 */
function verify(yaml: string, before: Entry[], change: Change, next: string): boolean {
  const after = readEntries(next);
  if (!Array.isArray(after)) return false;
  if (JSON.stringify(after.map(toProperty)) !== JSON.stringify(change.expected)) return false;
  const untouched = (entries: Entry[], from: string) =>
    entries.map((e) => from.slice(e.start, e.to));
  const others = before.filter((e) => e.name !== change.touched);
  const nextYaml = split(next).yaml;
  const kept = new Set(others.map((e) => e.name));
  const now = after.filter((e) => kept.has(e.name));
  if (untouched(others, yaml).join("\0") !== untouched(now, nextYaml).join("\0")) return false;
  const values = (entries: Entry[]) => JSON.stringify(entries.map((e) => e.node?.toJSON() ?? null));
  if (values(others) !== values(now)) return false;
  const [from, to] = change.cut ?? [0, 0];
  const comments = commentsOf(yaml).filter(({ at }) => at < from || at >= to);
  return comments.map((c) => c.text).join("\n") === commentTexts(nextYaml);
}

const commentTexts = (yaml: string) =>
  commentsOf(yaml)
    .map((c) => c.text)
    .join("\n");

/** Every comment in the YAML, by the parser's own reading of what is one. */
function commentsOf(yaml: string): { at: number; text: string }[] {
  const comments: { at: number; text: string }[] = [];
  let at = 0;
  for (const token of new Lexer().lex(yaml)) {
    // Marks the lexer adds (document start, scalar, flow end) aren't source.
    if (token === "\x02" || token === "\x1f" || token === "\x18") continue;
    if (
      token[0] === "#" &&
      token === yaml.slice(at, at + token.length) &&
      startsComment(yaml, at)
    ) {
      comments.push({ at, text: token });
    }
    at += token.length;
  }
  return comments;
}

const startsComment = (yaml: string, at: number) => at === 0 || /\s/.test(yaml[at - 1]);
