/**
 * `==marked==` text, as Obsidian and other note apps write it, with a color when
 * an emoji opens it: `==🔴marked==`. It is ordinary text in a Markdown document;
 * the editor draws it (`client/editor/extensions/highlight-view.ts`). Tandem's own
 * highlights are annotations, and are not in the file.
 */

export type MarkColor = "red" | "orange" | "yellow" | "green" | "blue" | "purple";

export interface HighlightSpan {
  /** All of it, the equals signs included. */
  from: number;
  to: number;
  /** What is marked: without the signs, and without the emoji. */
  shownFrom: number;
  shownTo: number;
  /** Yellow where the file names no color. */
  color: MarkColor;
}

const COLORS: ReadonlyMap<string, MarkColor> = new Map([
  ["🔴", "red"],
  ["🟥", "red"],
  ["🟠", "orange"],
  ["🟧", "orange"],
  ["🟡", "yellow"],
  ["🟨", "yellow"],
  ["🟢", "green"],
  ["🟩", "green"],
  ["🔵", "blue"],
  ["🟦", "blue"],
  ["🟣", "purple"],
  ["🟪", "purple"],
]);
const COLOR = new RegExp(`^(${[...COLORS.keys()].join("|")})\\uFE0F?`, "u");

/** Two signs and no more: `===` is none. */
const SIGNS = /(?<!=)==(?!=)/g;
/** The signs at the end of an address are not its own: `==https://example.com==`. */
const ADDRESS = /\bhttps?:\/\/[^\s<>]+/gi;
const BLANK_LINE = /\n[^\S\n]*\n/g;

const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);
const isPlainWord = (c: string | undefined) => c !== undefined && /[a-z0-9]/i.test(c);

/** What stands for a character that can be no sign, when a text is given to be read. */
export const NO_SIGN = "\uFFFC";

function withoutAddresses(text: string): string {
  return text.replace(ADDRESS, (address) => {
    const own = address.replace(/==[^\w=]*$/, "");
    return own.replaceAll("=", NO_SIGN) + address.slice(own.length);
  });
}

/**
 * The marked parts of one block's text. Left as text: signs with a space on their
 * inner side (`a == b`), and those of `numpy==1.26 and pandas==2.1`, which a letter
 * or a digit follows and precedes: hiding them would lose something.
 */
export function scanHighlights(whole: string): HighlightSpan[] {
  if (!whole.includes("==")) return [];
  const text = withoutAddresses(whole);
  const signs = [...text.matchAll(SIGNS)].map((m) => m.index);
  const blanks = [...text.matchAll(BLANK_LINE)].map((m) => m.index);
  // For each, the first from it on that can close. Worked out once, from the end.
  const closes: (number | undefined)[] = [];
  for (let i = signs.length - 1; i >= 0; i--) {
    closes[i] = isSpace(text[signs[i] - 1]) ? closes[i + 1] : i;
  }
  const found: HighlightSpan[] = [];
  let blank = 0;
  for (let i = 0; i < signs.length - 1; ) {
    const from = signs[i];
    while (blanks[blank] < from) blank++;
    let close = isSpace(text[from + 2]) ? undefined : closes[i + 1];
    // `x==1.26 and ==this==`: what comes between is a mark of its own.
    if (isPlainWord(text[from - 1]) && close !== i + 1) close = undefined;
    const span = close === undefined ? null : spanOf(text, from, signs[close] + 2);
    if (close === undefined || !span || blanks[blank] < span.to) {
      i++;
      continue;
    }
    found.push(span);
    i = close + 1;
  }
  return found;
}

function spanOf(text: string, from: number, to: number): HighlightSpan | null {
  if (isPlainWord(text[from - 1]) && isPlainWord(text[to])) return null;
  const inner = text.slice(from + 2, to - 2);
  const [emoji = "", sign = ""] = COLOR.exec(inner) ?? [];
  if (inner === emoji) return null;
  return {
    from,
    to,
    shownFrom: from + 2 + emoji.length,
    shownTo: to - 2,
    color: COLORS.get(sign) ?? "yellow",
  };
}
