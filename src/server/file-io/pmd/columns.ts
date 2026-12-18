/**
 * Columns of a body line, as CommonMark counts them (SPEC 3.1, Tabs): a tab
 * stands for the spaces that reach the next multiple of four. Tab stops are
 * absolute, so a line taken out of a container keeps the column its text
 * starts at (`col`), and a tab partly used by the container's prefix is
 * written as the spaces left of it.
 */

/** Columns and characters of the spaces and tabs a line starts with. */
export function leadingSpace(text: string, col: number): { cols: number; chars: number } {
  let c = col;
  let i = 0;
  while (i < text.length) {
    if (text[i] === " ") c++;
    else if (text[i] === "\t") c += 4 - (c % 4);
    else break;
    i++;
  }
  return { cols: c - col, chars: i };
}

/**
 * The text with `n` columns of its leading spaces and tabs taken away. A tab
 * that is only partly taken leaves its other columns as spaces. Fewer
 * columns than `n` takes them all.
 */
export function dropColumns(text: string, col: number, n: number): string {
  let c = col;
  const end = col + n;
  let i = 0;
  while (i < text.length && c < end) {
    const ch = text[i];
    if (ch === " ") {
      c++;
    } else if (ch === "\t") {
      const next = c + 4 - (c % 4);
      if (next > end) return " ".repeat(next - end) + text.slice(i + 1);
      c = next;
    } else {
      break;
    }
    i++;
  }
  return text.slice(i);
}

/** A line of only spaces and tabs (or nothing). */
export function isBlankText(text: string): boolean {
  return /^[ \t]*$/.test(text);
}
