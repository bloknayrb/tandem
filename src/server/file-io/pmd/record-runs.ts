/**
 * The text runs of a layout record (`pmd_record`, LAYOUT 10), read for the
 * editable page and for the fidelity check (`scripts/pmd-fidelity.ts`).
 *
 * Unlike `layout-hits.ts`'s `readRows`, which skips what it does not need,
 * this reader fails closed: it knows every record line kind the engine writes
 * at the pin, refuses the whole record on any other or on a line with the
 * wrong number of fields,
 * and checks each field a run carries before anything can put it in CSS
 * (ADR "Editing a .pmd on its laid-out pages", rule 8):
 * - a colour is `rrggbb` or `rrggbbaa` hex;
 * - a feature is a four-character `[a-z0-9]` tag with an integer value from 0
 *   to 65,535;
 * - a size is a whole number of thousandths of a point, from 1 to 1,000 pt;
 * - a face is the index of a `face` line the record declared.
 * Positions are thousandths of a point from the page's top left, as the
 * record gives them. A word's text is unescaped (`\s` a space, `\\` a
 * backslash) and is only ever set as text.
 */

import { PMD_ASSET_ID } from "../../../shared/pmd/view-data.js";

/** Every line kind the engine's record holds at the pinned pmd-rs commit. */
export const RECORD_KINDS = [
  "version",
  "face",
  "page",
  "rect",
  "anchor",
  "heading",
  "block",
  "font",
  "text",
  "link",
  "field",
  "comment",
  "image",
  "marker",
  "lang",
] as const;

const KINDS = new Set<string>(RECORD_KINDS);
const INT = /^-?\d{1,9}$/;
const COLOUR = /^(?:[0-9a-f]{6}|[0-9a-f]{8})$/;
const FEATURE = /^([a-z0-9]{4})=(\d{1,5})$/;
/** A BCP 47 tag's shape: letter-or-digit subtags of 1 to 8, joined by hyphens. */
const LANG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,7}$/;
const MIN_SIZE = 1_000;
const MAX_SIZE = 1_000_000;
/** The record format version this reader knows (`version 1`). */
const VERSION = "1";

export interface RecordWord {
  /** Start x, thousandths of a point. */
  x: number;
  text: string;
}

export interface RecordRun {
  /** The source line of the block the run belongs to; 0 for none, -1 for a list marker. */
  block: number;
  baseline: number;
  face: number;
  /** Thousandths of a point. */
  size: number;
  colour: string;
  /** `[tag, value]` pairs, checked. */
  features: [string, number][];
  /** The language the run is set in (`lang <tag>`), checked; null outside one. */
  lang: string | null;
  words: RecordWord[];
}

/** A box in thousandths of a point from the page's top left. */
export interface RecordBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * A page's `rect` and `link` lines, in record order: what a page drawn without
 * some blocks' words needs to tell a block's decoration from a rule.
 */
export type RecordMark =
  | (RecordBox & {
      kind: "rect";
      colour: string;
      /** Followed directly by a `comment` line of the same box: a file comment's highlight. */
      comment: boolean;
    })
  | (RecordBox & { kind: "link" });

export interface RecordPage {
  width: number;
  height: number;
  runs: RecordRun[];
  /**
   * The page's rects and links, or null when one could not be read: marks
   * matter only to stripping a page (`page-strip.ts`), which then draws the
   * page whole, so a bad mark never costs the layout its runs.
   */
  marks: RecordMark[] | null;
  /**
   * The page's pictures and form fields (`image` and `field` lines), or null
   * when one could not be read: boxes a cover must never paint over
   * (`drawn-extents.ts`). Absent: none read (a page built by hand).
   */
  pictures?: RecordBox[] | null;
}

export interface RecordRuns {
  /** The asset id of each face, by index. */
  faces: string[];
  pages: RecordPage[];
}

export class RecordRunsError extends Error {}

function fail(why: string): never {
  throw new RecordRunsError(why);
}

function int(v: string | undefined, what: string): number {
  if (v === undefined || !INT.test(v)) fail(`a bad ${what}`);
  return Number(v);
}

interface Font {
  face: number;
  size: number;
  colour: string;
  features: [string, number][];
}

function readFont(parts: string[], faces: number): Font {
  const face = int(parts[1], "face index");
  if (face < 0 || face >= faces) fail("a face index the record did not declare");
  const size = int(parts[2], "font size");
  if (size < MIN_SIZE || size > MAX_SIZE) fail("a font size out of range");
  const colour = parts[3] ?? "";
  if (!COLOUR.test(colour)) fail("a colour that is not hex");
  const features: [string, number][] = [];
  for (const f of parts.slice(4)) {
    const m = FEATURE.exec(f);
    if (!m || Number(m[2]) > 65_535) fail("a bad font feature");
    features.push([m[1], Number(m[2])]);
  }
  return { face, size, colour, features };
}

function unescape(word: string): string {
  if (word === "") fail("an empty word");
  let out = "";
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    if (c !== "\\") {
      out += c;
      continue;
    }
    const e = word[++i];
    if (e === "s") out += " ";
    else if (e === "\\") out += "\\";
    else fail("an unknown escape in a word");
  }
  return out;
}

function readWords(parts: string[]): RecordWord[] {
  if (parts.length < 4 || parts.length % 2 !== 0) fail("a text line without words");
  const words: RecordWord[] = [];
  for (let k = 2; k < parts.length; k += 2)
    words.push({ x: int(parts[k], "word x"), text: unescape(parts[k + 1]) });
  return words;
}

interface ReadState {
  faces: string[];
  pages: RecordPage[];
  page: RecordPage | null;
  font: Font | null;
  block: number;
  lang: string | null;
  /** Whether the line before was a `rect`, so a `comment` can mark it. */
  afterRect: boolean;
  /** A mark came before any page: no page's marks can be trusted. */
  orphanMark: boolean;
  /** A picture or field line before the first page. */
  orphanPicture: boolean;
}

/**
 * Fields after the kind, as the pinned engine writes them (least, most): any
 * other count is refused. A page's third field is its label; a block's
 * second is not read here.
 */
const FIELDS: Partial<Record<string, [number, number]>> = {
  face: [1, 1],
  page: [3, 3],
  block: [1, 2],
  marker: [1, 1],
  // Lines no run reads are checked by count only, as the engine's own reader
  // names them (`rect <x> <y> <width> <height> <colour>` and so on). `rect`,
  // `link` and `comment` are also read as a page's marks (`readMark`), where a
  // bad one only stops that page being stripped.
  rect: [5, 5],
  anchor: [3, 3],
  heading: [3, 3],
  link: [5, 5],
  field: [5, 6],
  comment: [5, 5],
  image: [5, 5],
  // `lang` alone ends a language; `lang <tag>` starts one.
  lang: [0, 1],
};

/** Read `record`, or throw `RecordRunsError`. */
export function readRuns(record: string): RecordRuns {
  const st: ReadState = {
    faces: [],
    pages: [],
    page: null,
    font: null,
    block: 0,
    lang: null,
    afterRect: false,
    orphanMark: false,
    orphanPicture: false,
  };
  // One final newline is allowed; a blank line anywhere else is a format change.
  const lines = (record.endsWith("\n") ? record.slice(0, -1) : record).split("\n");
  // Exactly one version line, and it comes first.
  if (lines[0] !== `version ${VERSION}`) fail("a record that does not start with version 1");
  if (lines.includes("")) fail("a blank line in the record");
  for (const line of lines.slice(1)) readLine(st, line.split(" "));
  if (st.orphanMark) for (const p of st.pages) p.marks = null;
  if (st.orphanPicture) for (const p of st.pages) p.pictures = null;
  return { faces: st.faces, pages: st.pages };
}

function readLine(st: ReadState, parts: string[]): void {
  const kind = parts[0];
  if (!KINDS.has(kind)) fail(`an unknown record line kind ${JSON.stringify(kind.slice(0, 20))}`);
  if (kind === "version") fail("a second version line");
  checkFields(kind, parts);
  if (kind === "face") st.faces.push(readFace(parts[1]));
  else if (kind === "page") readPage(st, parts);
  else if (kind === "block" || kind === "marker") readBlock(st, kind, parts);
  else if (kind === "font") st.font = readFont(parts, st.faces.length);
  else if (kind === "lang") st.lang = readLang(parts[1]);
  else if (kind === "text") readText(st, parts);
  else if (kind === "rect" || kind === "link" || kind === "comment") readMark(st, kind, parts);
  else if (kind === "image" || kind === "field") readPicture(st, kind, parts);
  st.afterRect = kind === "rect";
}

function checkFields(kind: string, parts: string[]): void {
  const range = FIELDS[kind];
  if (range && (parts.length - 1 < range[0] || parts.length - 1 > range[1]))
    fail(`a ${kind} line with ${parts.length - 1} fields`);
}

function readBox(parts: string[], what: string): RecordBox {
  const [x, y, w, h] = [1, 2, 3, 4].map((i) => int(parts[i], `${what} box`));
  if (w < 0 || h < 0) fail(`a ${what} of negative size`);
  return { x, y, w, h };
}

/**
 * A `rect`, a `link`'s box, or a `comment` marking the `rect` just before it.
 * One that cannot be read leaves its page with no marks (null), never fails
 * the record.
 */
function readMark(st: ReadState, kind: "rect" | "link" | "comment", parts: string[]): void {
  const page = st.page;
  if (!page) {
    st.orphanMark = true;
    return;
  }
  if (!page.marks) return;
  try {
    readMarkOn(page.marks, st.afterRect, kind, parts);
  } catch (err) {
    if (!(err instanceof RecordRunsError)) throw err;
    page.marks = null;
  }
}

function readPicture(st: ReadState, kind: string, parts: string[]): void {
  if (!st.page) {
    // Drawn on no page we know: no page's pictures can be trusted (PR 3053 review 2, finding 6).
    st.orphanPicture = true;
    return;
  }
  const pictures = st.page.pictures;
  if (!pictures) return;
  try {
    pictures.push(readBox(parts, kind));
  } catch (err) {
    if (!(err instanceof RecordRunsError)) throw err;
    st.page.pictures = null;
  }
}

function readMarkOn(
  marks: RecordMark[],
  afterRect: boolean,
  kind: "rect" | "link" | "comment",
  parts: string[],
): void {
  const box = readBox(parts, kind);
  if (kind === "link") {
    marks.push({ kind, ...box });
    return;
  }
  if (kind === "rect") {
    if (!COLOUR.test(parts[5] ?? "")) fail("a rect colour that is not hex");
    marks.push({ kind, ...box, colour: parts[5], comment: false });
    return;
  }
  const last = marks.at(-1);
  if (afterRect && last?.kind === "rect" && sameBox(last, box)) last.comment = true;
}

function sameBox(a: RecordBox, b: RecordBox): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

/** A face's font asset id, checked as the file's asset ids are before it can reach the window. */
function readFace(id: string | undefined): string {
  return id && PMD_ASSET_ID.test(id) ? id : fail("a face without a valid asset id");
}

function readText(st: ReadState, parts: string[]): void {
  if (!st.page || !st.font) fail("a text line before its page or font");
  st.page.runs.push({
    block: st.block,
    baseline: int(parts[1], "baseline"),
    ...st.font,
    lang: st.lang,
    words: readWords(parts),
  });
}

/**
 * `lang <tag>` starts a language and a bare `lang` ends it; a tag reaches CSS
 * only checked. One the check refuses (`x-…`, `en_US`) is dropped rather than
 * refusing the record: a language is a hint, and the record's layout is sound.
 */
function readLang(tag: string | undefined): string | null {
  return tag !== undefined && LANG.test(tag) ? tag : null;
}

function readPage(st: ReadState, parts: string[]): void {
  st.page = {
    width: int(parts[1], "page width"),
    height: int(parts[2], "page height"),
    runs: [],
    marks: [],
    pictures: [],
  };
  st.pages.push(st.page);
  st.block = 0;
  // The font is kept: the record's faces are the whole layout's, so a run that
  // goes on in the same font on the next page needs no new `font` line.
}

/** A `block` line sets the block; a `marker` (a list item's marker) sets the sentinel -1. */
function readBlock(st: ReadState, kind: "block" | "marker", parts: string[]): void {
  // Either line's number is never negative; a marker's is not read here.
  if (int(parts[1], `${kind} line`) < 0) fail(`a negative ${kind} line`);
  st.block = kind === "block" ? Number(parts[1]) : -1;
}
