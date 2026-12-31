/**
 * Whitespace trimming in linear time. A regex such as `/[ \t]+$/` or
 * `/[ \t]*\n/g` retries from every position of a long run of spaces that no
 * line end follows, which makes a paragraph holding one quadratic; these scan
 * each run once.
 */

type CharTest = (c: string) => boolean;

/** Spaces and tabs: what PMD treats as indentation. */
export const isSpaceOrTab: CharTest = (c) => c === " " || c === "\t";
/** Spaces, tabs and line ends. */
export const isLineSpace: CharTest = (c) => c === " " || c === "\t" || c === "\n";
/** Any whitespace, as `\s` matches it. */
export const isAnySpace: CharTest = (c) => /\s/.test(c);

export function trimStartBy(s: string, test: CharTest): string {
  let i = 0;
  while (i < s.length && test(s[i])) i++;
  return i === 0 ? s : s.slice(i);
}

export function trimEndBy(s: string, test: CharTest): string {
  let e = s.length;
  while (e > 0 && test(s[e - 1])) e--;
  return e === s.length ? s : s.slice(0, e);
}

export function trimBy(s: string, test: CharTest): string {
  return trimStartBy(trimEndBy(s, test), test);
}

/**
 * `s` without the spaces and tabs at its ends, as the format trims a line and a
 * table's cell (SPEC 3.1). Not `trim()`, which also takes a no-break space,
 * U+FEFF and every other Unicode space: those are text.
 */
export function trimBlanks(s: string): string {
  return trimBy(s, isSpaceOrTab);
}

/** Does `s` hold nothing but spaces, tabs and line ends? */
export function isBlank(s: string): boolean {
  return trimStartBy(s, isLineSpace) === "";
}

/** Drop the spaces and tabs before each line end. */
export function trimLineEnds(s: string): string {
  if (!s.includes("\n")) return s;
  const parts = s.split("\n");
  for (let k = 0; k < parts.length - 1; k++) parts[k] = trimEndBy(parts[k], isSpaceOrTab);
  return parts.join("\n");
}

/** Replace each run of whitespace (by `test`) that holds a line end with `sep`. */
export function replaceBreakRuns(s: string, test: CharTest, sep: string): string {
  if (!s.includes("\n")) return s;
  const out: string[] = [];
  let kept = 0;
  let i = 0;
  while (i < s.length) {
    if (!test(s[i])) {
      i++;
      continue;
    }
    const start = i;
    let hasBreak = false;
    while (i < s.length && test(s[i])) {
      if (s[i] === "\n") hasBreak = true;
      i++;
    }
    if (hasBreak) {
      out.push(s.slice(kept, start), sep);
      kept = i;
    }
  }
  out.push(s.slice(kept));
  return out.join("");
}

/**
 * A character `s` does not hold, to stand in for something in band: the first
 * private-use one (U+E000 to U+F8FF) free, else the first free code unit from
 * U+0100 up that is not a surrogate, or null when `s` holds every one. One
 * pass over `s`, so linear in its length.
 */
export function absentMarkChar(s: string): string | null {
  const present = new Set<number>();
  for (let i = 0; i < s.length; i++) present.add(s.charCodeAt(i));
  for (let c = 0xe000; c <= 0xf8ff; c++) if (!present.has(c)) return String.fromCharCode(c);
  for (let c = 0x100; c <= 0xfffd; c++) {
    if ((c < 0xd800 || c > 0xdfff) && !present.has(c)) return String.fromCharCode(c);
  }
  return null;
}
