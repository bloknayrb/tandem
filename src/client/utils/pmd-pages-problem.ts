import type { Node as PmNode } from "@tiptap/pm/model";
import { isRightToLeft } from "../../shared/pmd/right-to-left.js";
import { type Mendable, RESERVED_LINE } from "../../shared/pmd/source-check.js";
import { blockMap, type PmdPages, type PmdPagesProblem, pathPosition } from "./pmd-pages.js";

/**
 * What stopped a `.pmd` from having pages, in words, and where it is. The
 * layout engine lays out all or nothing, so one character the text's font
 * lacks, or one word made bold with no bold font in the file, leaves no pages
 * at all: the Pages view says which, and offers to go there.
 *
 * The engine names only its rule, a sentence for a developer and the line its
 * block starts on. Its sentence is parsed for the few values these need
 * (`tests/server/pmd-pages-problem.test.ts` pins its wording against the
 * vendored engine). A `.pmd` may come from anyone, so nothing of it is shown
 * raw: `fromFile` strips what could reorder or hide the words around it.
 * All of this is for the user's own window: never log it or put it in a toast.
 */

export interface PagesProblem {
  /** Why there are no pages. */
  sentence: string;
  /** The character it is about, when the engine names one. */
  char: string | null;
}

/** `(U+0E01)` after a character that can be shown, `U+200B` alone for one that can't. */
const CODE_POINT = /(?:^|[( ])U\+([0-9A-F]{4,6})(?=[) ]|$)/;
const MAX_FAMILY = 40;
/** Characters quoted on each side of the one at fault, or of a block's start. */
const AROUND = 20;
const BLOCK_START = 40;

/** The engine's words for a character of no script, which are no name of one. */
const NO_SCRIPT = /^(?:for private use|no character of Unicode|Unknown)$/;

/** The problem that left `p` with no pages, or null when it has pages or names none. */
export function pagesProblem(p: Checked): PagesProblem | null {
  const errors = stoppers(p);
  if (errors.length === 0) return null;
  const { sentence, char } = explain(errors[0], p.carriesFonts);
  if (errors.length === 1) return { sentence, char };
  return { sentence: `${sentence} This is the first of ${errors.length} problems.`, char };
}

type Problem = Pick<PmdPagesProblem, "code" | "message"> & { warning?: boolean };
/** What a layout, or a check of a source view's text, says of a file. */
type Checked = Pick<PmdPages, "pages" | "carriesFonts"> & { problems: Problem[] };

const stoppers = <P extends Problem>(p: { pages: number; problems: P[] }): P[] =>
  p.pages === 0 ? p.problems.filter((x) => !x.warning) : [];

/** Rules an ordinary edit can break, such as one in a copy made from Markdown. */
const BROKEN_RULES: Record<string, string> = {
  "unknown-id":
    "A link here goes to a heading or a place this file doesn't have, so the pages can't be laid out. Change the link or remove it.",
  "duplicate-id":
    "Two places in this file have the same link name, so the pages can't be laid out. Change one of them.",
  "relative-link":
    "A link here goes to another file, which a .pmd can't do, so the pages can't be laid out. Change it to a web address or remove it.",
  "external-image":
    "A picture here isn't inside the file, so the pages can't be laid out. Remove it.",
  "raw-html":
    "There is HTML here, which a .pmd can't hold, so the pages can't be laid out. Remove it.",
  "unclosed-directive":
    "A box that starts with ::: here is never closed, so the pages can't be laid out. Add a line with ::: where it ends.",
  "bad-directive":
    "A line that starts with :: or ::: here isn't written the way the format expects, or closes a box that isn't open, so the pages can't be laid out. Correct it or remove it.",
  "bad-field":
    "A form field here has no name the format allows, or has the name of another field, so the pages can't be laid out. Give it a name of its own, in small letters, digits, and hyphens.",
  "bad-table":
    "A table here isn't written the way the format expects, so the pages can't be laid out. Give every row as many cells as the first one, and put a table in every ::: table box.",
  "unused-definition":
    "Nothing uses the link definition here, which a .pmd doesn't allow, so the pages can't be laid out. Remove it.",
  "unclosed-fence":
    "A code block here is never closed, so the pages can't be laid out. Add a line like the one that opens it, such as ```, where it ends.",
  [RESERVED_LINE]:
    "A line here starts with %PMD:, which only the file's own sections may, so this text can't be applied. Change that line.",
};

/** What an apply will make of source text it corrects, which may not be what the user meant. */
export const MENDED_PROBLEMS: Record<Mendable, string> = {
  "unclosed-directive":
    "A box that starts with ::: here is never closed, so Tandem will choose where it ends. To choose yourself, add a line with ::: there.",
  "unclosed-fence":
    "A code block here is never closed, so all the text after it will be code. Add a line like the one that opens it, such as ```, where it ends.",
  "bad-directive":
    "A line with ::: here closes no box, or isn't written the way the format expects, so Tandem will change it or leave it out.",
};

function explain(x: Problem, carriesFonts: boolean): PagesProblem {
  if (Object.hasOwn(BROKEN_RULES, x.code)) return { sentence: BROKEN_RULES[x.code], char: null };
  const char = characterIn(x.message);
  switch (x.code) {
    case "no-font":
      return { sentence: noFont(x.message, carriesFonts), char: null };
    case "missing-glyph":
      return {
        sentence: `The font this text uses has no ${char ? named(char) : "sign for one of its characters"}, so the pages can't be laid out.`,
        char,
      };
    case "unsupported-script":
      return {
        sentence: `Tandem can't lay out ${script(x.message, char)} yet, so this file has no pages to show.`,
        char,
      };
    case "hidden-text":
      // The engine spells out what is hidden: none of it goes in the window.
      return {
        sentence:
          "This file holds characters that can't be seen, which Portable Markdown doesn't allow, so it has no pages to show. Programs that read the file, an AI included, can still read them.",
        char: null,
      };
    case "not-implemented":
      return {
        sentence: isRightToLeft(x.message)
          ? "Tandem can't lay out right-to-left text yet, so this file has no pages to show."
          : "This file uses something Tandem can't lay out yet, so it has no pages to show.",
        char: null,
      };
    default:
      return {
        sentence:
          "Something in this file isn't written the way the format expects, so it has no pages to show.",
        char: null,
      };
  }
}

function noFont(message: string, carriesFonts: boolean): string {
  if (!carriesFonts)
    return "This file has no fonts of its own, so it has no pages to show. Portable Markdown lays pages out only with the fonts a file carries.";
  const m = /^no embedded face at weight (\d{1,4})( italic)?: (?:`font-family` is (.+))?/s.exec(
    message,
  );
  if (!m) return "This file has no font for some of its text, so the pages can't be laid out.";
  if (!m[3]) return "No font is set for some of this file's text, so the pages can't be laid out.";
  const weight = m[1] === "400" ? "" : m[1] === "700" ? "bold" : `weight ${m[1]}`;
  const style = [weight, m[2] ? "italic" : ""].filter(Boolean).join(" ") || "regular";
  const family = fromFile(m[3], MAX_FAMILY);
  return `Some of this text is ${style}, and the file carries no ${style} font for it (it asks for ${family}), so the pages can't be laid out.`;
}

function script(message: string, char: string | null): string {
  const name = / is ([A-Za-z][A-Za-z _-]{0,39}), which /.exec(message)?.[1];
  if (name && !NO_SCRIPT.test(name)) return `${name.replace(/_/g, " ")} text`;
  return char ? named(char) : "one of its characters";
}

function characterIn(message: string): string | null {
  const m = CODE_POINT.exec(message);
  const code = m ? Number.parseInt(m[1], 16) : Number.NaN;
  // A lone surrogate is no character; the engine cannot report one.
  if (!(code <= 0x10ffff) || (code >= 0xd800 && code <= 0xdfff)) return null;
  return String.fromCodePoint(code);
}

/** A character as a reader can recognise it: itself, or its number when it cannot be seen alone. */
function named(char: string): string {
  const number = `U+${(char.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0")}`;
  if (/[\p{Cc}\p{Cf}\p{Z}\uFE00-\uFE0F]/u.test(char)) return `invisible character ${number}`;
  if (!standsAlone(char)) return `character ${number}`;
  return `“\u2068${char}\u2069” (${number})`;
}

/** Whether `char` can be shown as it is: visible, and nothing that changes the words around it. */
const standsAlone = (char: string) => !/[\p{C}\p{Z}\p{M}]/u.test(char);

/** Text from the file, safe inside a sentence: no control or direction marks, isolated, and short. */
export function fromFile(text: string, max: number): string {
  const chars = [...clean(text)];
  const cut = chars.length > max ? `${chars.slice(0, max).join("").trimEnd()}…` : chars.join("");
  return `\u2068${cut}\u2069`;
}

const clean = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/gu, " ");

export interface ProblemPlace {
  /** Where it is, quoting the text there. */
  words: string;
  /** Where the caret goes. */
  pos: number;
}

/**
 * Where the problem is in the editor's text now, or null when it can't be
 * told: outside the text (a page's margin, the file's settings), or the blocks
 * have moved since the layout.
 *
 * The engine gives the block, not the spot in it, and some characters are its
 * own (a list's bullet or number, a page number, a break's hyphen). So the
 * character itself is pointed at only when it stands exactly once in the
 * block and is not one of those.
 */
export function problemPlace(doc: PmNode, p: PmdPages): ProblemPlace | null {
  const first = stoppers(p)[0];
  if (!first?.path) return null;
  const map = blockMap(doc, p.kinds);
  if (!map) return null;
  const start = pathPosition(doc, first.path, map);
  const block = start > 0 ? doc.nodeAt(start - 1) : null;
  if (!block) return null;
  const char = explain(first, p.carriesFonts).char;
  const spot = char && !layoutMakes(char) ? onlyAt(block, char) : null;
  const pos = start + (spot?.offset ?? 0);
  if (char && spot && standsAlone(char)) {
    const quote = before(spot.before) + char + after(spot.after);
    return { words: `It is here: “\u2068${quote}\u2069”`, pos };
  }
  const text = clean(block.textBetween(0, block.content.size, " ")).trim();
  if (!text) return { words: "It is in or near a part with no text.", pos };
  return {
    words: `It is in or near the text that starts “${fromFile(text, BLOCK_START)}”`,
    pos,
  };
}

/** The last whole words of `text` that fit, marked where they are cut. */
function before(text: string): string {
  const all = [...clean(text)];
  if (all.length <= AROUND) return all.join("");
  const kept = all.slice(-AROUND).join("");
  return `…${all.at(-AROUND - 1) === " " ? kept : kept.replace(/^\S* (?=.)/u, "")}`;
}

/** The first whole words of `text` that fit, marked where they are cut. */
function after(text: string): string {
  const all = [...clean(text)];
  if (all.length <= AROUND) return all.join("");
  const kept = all.slice(0, AROUND).join("");
  return `${all[AROUND] === " " ? kept : kept.replace(/(?<=.) \S*$/u, "")}…`;
}

/** Whether the layout itself may have put `char` there: ASCII, or a list's bullet. */
function layoutMakes(char: string): boolean {
  return (char.codePointAt(0) as number) < 0x80 || "•◦▪‣⁃–—‐".includes(char);
}

/** The one place `char` stands in `block`, with the block's text around it; null when there twice or not at all. */
function onlyAt(block: PmNode, char: string) {
  const found: number[] = [];
  block.descendants((node, pos) => {
    const text = node.text ?? "";
    for (let i = text.indexOf(char); i >= 0; i = text.indexOf(char, i + char.length)) {
      found.push(pos + i);
    }
  });
  if (found.length !== 1) return null;
  const [offset] = found;
  return {
    offset,
    before: block.textBetween(0, offset, " "),
    after: block.textBetween(offset + char.length, block.content.size, " "),
  };
}
