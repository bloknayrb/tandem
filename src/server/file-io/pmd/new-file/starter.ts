/**
 * The fonts and the look a new `.pmd` starts with.
 *
 * A `.pmd` is drawn only with fonts it holds, and one character none of them
 * has leaves the whole file without pages. So a copy always carries text,
 * code, sign and box faces, in every weight and slant a style can ask for, and
 * the Greek and Cyrillic, and emoji, only when its text uses them. The box
 * faces come last in every list: they draw a box for what nothing else has, so
 * a rare character costs one box and not every page, now or after an edit.
 *
 * The files are `vendor/pmd-starter-fonts/`, made by
 * `scripts/pmd-fonts/make-starter-fonts.py` and named by hash in its
 * `pin.json`, which also says which characters each pack is for.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PageSize } from "../../../../shared/pmd/copy.js";

type Pack = "greek-cyrillic" | "emoji";

interface Face {
  id: string;
  file: string;
  family: string;
  /** The styles it is declared for; a face with one style stands in for the ones it lacks. */
  styles: readonly Style[];
  pack?: Pack;
}

const STYLES = ["regular", "italic", "bold", "bold-italic"] as const;
type Style = (typeof STYLES)[number];

const SERIF_FILES: Record<Style, string> = {
  regular: "NotoSerif-Regular",
  italic: "NotoSerif-Italic",
  bold: "NotoSerif-Bold",
  "bold-italic": "NotoSerif-BoldItalic",
};
const serif = (family: string, suffix: string, pack?: Pack): Face[] =>
  STYLES.map((s) => ({
    id: `${family.toLowerCase().replace(/ /g, "-")}-${s}`,
    file: `${SERIF_FILES[s]}${suffix}.ttf`,
    family,
    styles: [s],
    pack,
  }));
const single = (family: string, file: string, pack?: Pack): Face => ({
  id: family.toLowerCase().replace(/ /g, "-"),
  file: `${file}.ttf`,
  family,
  styles: STYLES,
  pack,
});

export const FACES: readonly Face[] = [
  ...serif("Noto Serif", ""),
  ...serif("Noto Serif Greek Cyrillic", "-GreekCyrillic", "greek-cyrillic"),
  single("Noto Sans Mono", "NotoSansMono-Regular"),
  single("Noto Sans Mono Greek Cyrillic", "NotoSansMono-Regular-GreekCyrillic", "greek-cyrillic"),
  single("Noto Sans Math", "NotoSansMath-Regular"),
  single("Noto Sans Symbols 2", "NotoSansSymbols2-Regular"),
  single("Noto Emoji", "NotoEmoji-Regular", "emoji"),
  single("Tandem Box", "TandemBox-Regular"),
  single("Tandem Box Emoji", "TandemBox-Regular-Emoji"),
];

type Spans = [first: number, last: number][];

interface Pin {
  /** What the faces that are always packed draw, or leave out because it takes no room. */
  drawn: Spans;
  /** What only a pack draws. */
  packs: Record<Pack, Spans>;
  files: Record<string, string>;
}

/** Beside the pages worker's bundle, where tsup copies it, or in `vendor/` from source. */
function fontsDir(): URL {
  return import.meta.url.endsWith(".ts")
    ? new URL("../../../../../vendor/pmd-starter-fonts/", import.meta.url)
    : new URL("./pmd-starter-fonts/", import.meta.url);
}

const readPin = (): Pin => JSON.parse(readFileSync(new URL("pin.json", fontsDir()), "utf8"));

const within = (spans: Spans, p: number) => spans.some(([first, last]) => p >= first && p <= last);

/** The packs `text` needs, and how many of its characters only the box faces draw. */
function needsOf(text: string, pin: Pin): { packs: Set<Pack>; boxes: number } {
  const uses = new Map<number, number>();
  for (const c of text) {
    const p = c.codePointAt(0) as number;
    uses.set(p, (uses.get(p) ?? 0) + 1);
  }
  const packs = new Set<Pack>();
  let boxes = 0;
  for (const [p, times] of uses) {
    if (p < 0x20 || within(pin.drawn, p)) continue;
    const pack = (["greek-cyrillic", "emoji"] as const).find((k) => within(pin.packs[k], p));
    if (pack) packs.add(pack);
    else boxes += times;
  }
  return { packs, boxes };
}

function readFace(face: Face, pin: Pin): string {
  const bytes = readFileSync(new URL(face.file, fontsDir()));
  if (createHash("sha256").update(bytes).digest("hex") !== pin.files[face.file]) {
    throw new Error(`The starter font ${face.file} does not match its pin`);
  }
  return bytes.toString("base64");
}

const fontFace = (face: Face, style: Style): string =>
  `@font-face { font-family: "${face.family}"; src: url(asset:${face.id}); ` +
  `font-weight: ${style.startsWith("bold") ? 700 : 400}; ` +
  `font-style: ${style.endsWith("italic") ? "italic" : "normal"}; }`;

/**
 * Plain on purpose: it is the user's to change. Only what the page engine
 * reads; it takes a style it does not know as an error, and draws nothing.
 */
function look(pageSize: PageSize, body: string, code: string): string[] {
  return `@page {
  size: ${pageSize === "a4" ? "A4" : "letter"};
  margin: 1in;
  @bottom-center { content: counter(page) " / " counter(pages); font-size: 9pt; color: #666; }
}
body { font-family: ${body}; font-size: 10.5pt; line-height: 1.45; }
h1 { font-size: 22pt; }
pre, code { font-family: ${code}; font-size: 0.9em; }
pre { background-color: #f4f4f2; padding: 6pt 8pt; line-height: 1.35; }
blockquote { border-inline-start: 2pt solid #bbb; padding-inline-start: 10pt; color: #444; }
note { border-inline-start: 2pt solid #1a4f8b; padding: 6pt 10pt; background-color: #f4f4f2; }
a { color: #1a4f8b; }
th { border-bottom: 0.75pt solid #888; }
th, td { padding: 3pt 6pt; }`.split("\n");
}

export interface Starter {
  style: string[];
  fonts: { id: string; base64: string }[];
  /** How many of the text's characters show as a box. */
  boxes: number;
}

/** What a new file holding `text` starts with. */
export function starterFor(text: string, pageSize: PageSize): Starter {
  const pin = readPin();
  const { packs, boxes } = needsOf(text, pin);
  const faces = FACES.filter((f) => !f.pack || packs.has(f.pack));
  const families = [...new Set(faces.map((f) => f.family))];
  const isCode = (family: string) => family.startsWith("Noto Sans Mono");
  const list = (names: string[]) => names.map((n) => `"${n}"`).join(", ");
  const body = families.filter((f) => !isCode(f));
  return {
    style: [
      ...faces.flatMap((f) => f.styles.map((s) => fontFace(f, s))),
      // Code falls back on the text face for a letter the code face lacks.
      ...look(pageSize, list(body), list([...families.filter(isCode), ...body])),
    ],
    fonts: faces.map((f) => ({ id: f.id, base64: readFace(f, pin) })),
    boxes,
  };
}
