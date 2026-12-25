/**
 * The text runs of a layout record (`pmd_record`, LAYOUT 10), read for the
 * editable page and for the fidelity check (`scripts/pmd-fidelity.mjs`).
 *
 * Unlike `layout-hits.ts`'s `readRows`, which skips what it does not need,
 * this reader fails closed: it knows every record line kind the engine writes
 * at the pin, refuses any other, and checks each field a run carries before
 * anything can put it in CSS (ADR "Editing a .pmd on its laid-out pages",
 * rule 8):
 * - a colour is `rrggbb` or `rrggbbaa` hex;
 * - a feature is a four-character `[a-z0-9]` tag with an integer value from 0
 *   to 65,535;
 * - a size is a whole number of thousandths of a point, from 1 to 1,000 pt;
 * - a face is the index of a `face` line the record declared.
 * Positions are thousandths of a point from the page's top left, as the
 * record gives them. A word's text is unescaped (`\s` a space, `\\` a
 * backslash) and is only ever set as text.
 */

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
] as const;

const KINDS = new Set<string>(RECORD_KINDS);
const INT = /^-?\d{1,9}$/;
const COLOUR = /^(?:[0-9a-f]{6}|[0-9a-f]{8})$/;
const FEATURE = /^([a-z0-9]{4})=(\d{1,5})$/;
const MAX_SIZE = 1_000_000;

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
  words: RecordWord[];
}

export interface RecordPage {
  width: number;
  height: number;
  runs: RecordRun[];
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
  if (size < 1 || size > MAX_SIZE) fail("a font size out of range");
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

/** Read `record`, or throw `RecordRunsError`. */
export function readRuns(record: string): RecordRuns {
  const faces: string[] = [];
  const pages: RecordPage[] = [];
  let page: RecordPage | null = null;
  let font: Font | null = null;
  let block = 0;
  for (const line of record.split("\n")) {
    if (line === "") continue;
    const parts = line.split(" ");
    const kind = parts[0];
    if (!KINDS.has(kind)) fail(`an unknown record line kind ${JSON.stringify(kind.slice(0, 20))}`);
    if (kind === "face") faces.push(parts[1] ?? fail("a face without an asset"));
    else if (kind === "page") {
      page = { width: int(parts[1], "page width"), height: int(parts[2], "page height"), runs: [] };
      pages.push(page);
      block = 0;
      font = null;
    } else if (kind === "block") block = int(parts[1], "block line");
    else if (kind === "marker") block = -1;
    else if (kind === "font") font = readFont(parts, faces.length);
    else if (kind === "text") {
      if (!page || !font) fail("a text line before its page or font");
      page.runs.push({
        block,
        baseline: int(parts[1], "baseline"),
        ...font,
        words: readWords(parts),
      });
    }
  }
  return { faces, pages };
}
