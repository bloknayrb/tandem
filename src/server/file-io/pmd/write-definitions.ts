/**
 * Writing a paragraph straight under a raw block of link reference
 * definitions (SPEC 3.1), which could otherwise take its first line as a
 * definition's title.
 */
import { parseDefinitions } from "../../../shared/pmd/refs.js";
import { definitionLines } from "./block-parse.js";

/**
 * A paragraph's first line written straight under a raw block of link
 * reference definitions: a title in quotes or parentheses there could be read
 * as the last definition's title (SPEC 3.1), so its first mark is escaped,
 * which reads the same as text. `rest` is the paragraph's other lines, which
 * a title opened on the first line may run on into.
 */
export function guardUnderDefinitions(
  line: string,
  prev: { type: string } | undefined,
  rest: readonly string[] = [],
): string {
  const lead = /^[ \t]*/.exec(line)?.[0] ?? "";
  if (!/^["'(]/.test(line.slice(lead.length)) || prev?.type !== "html") return line;
  const value = (prev as unknown as { value: string }).value;
  if (!isDefinitions(value)) return line;
  // Read as the reader does, each line without its indentation: escape only
  // when the definitions would take more lines with the paragraph under them.
  const flat = (text: string) => text.replace(/^[ \t]+/gm, "");
  const alone = parseDefinitions(flat(value)).lines;
  const joined = parseDefinitions(flat([value, line, ...rest].join("\n"))).lines;
  return joined > alone ? `${lead}\\${line.slice(lead.length)}` : line;
}

/** Is a raw block's text link reference definitions alone? */
export function isDefinitions(value: string): boolean {
  const lines = value.split("\n").map((text) => ({ text }));
  return definitionLines(lines) === lines.length;
}
