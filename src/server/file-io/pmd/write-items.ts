/**
 * Laying a list item's content lines under its marker, with or without a box
 * (SPEC 3.1, Boxes). Pure line arithmetic shared by the writer (`write.ts`)
 * and the source-preserving save (`save.ts`).
 */
import type { ListItem } from "mdast";

export function prefixLines(lines: string[], first: string, rest: string): string[] {
  return lines.map((l, k) => {
    // A list marker keeps its trailing space even on an empty first line.
    // That is style: a bare `-` or `1.` reads as an empty item too.
    if (k === 0) return first + l;
    return l === "" ? rest.trimEnd() : rest + l;
  });
}

const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;

/**
 * Lay an item's content lines under its marker, indented by `width` columns
 * (the marker's length unless given). A first line that is a rule would make
 * the marker line a rule: the marker then stands alone, the content below it.
 * `boxed` says the marker carries a box: after one, any text is a paragraph,
 * so no line makes the marker line a rule.
 */
export function itemLines(
  marker: string,
  content: string[],
  width = marker.length,
  boxed = false,
): string[] {
  // An empty item keeps its marker's trailing space (style: a bare `-` reads
  // as an empty item too).
  if (content.length === 0) return [marker];
  const pad = " ".repeat(width);
  // A first line that makes the marker line a rule with it (`- - -`, an
  // item holding an item holding an empty item) goes below a bare marker.
  if (!boxed && (RULE.test(content[0]) || RULE.test(marker + content[0]))) {
    // A bare marker sets its content one column after it, whatever width
    // the marker with its spaces had.
    const bare = marker.trimEnd();
    const under = " ".repeat(bare.length + 1);
    return [bare, ...prefixLines(content, under, under)];
  }
  return prefixLines(content, marker, pad);
}

/** The box a fresh write gives an item: `[x] ` ticked, `[ ] ` not. */
export function freshBox(checked: boolean): string {
  return checked ? "[x] " : "[ ] ";
}

/** Does the item's first block go on its box's line: a paragraph with text? */
export function textOnBoxLine(item: ListItem): boolean {
  const first = item.children[0];
  return first?.type === "paragraph" && first.children.length > 0;
}

/** The column a box alone on its line sets the item's content at: one after the marker. */
export function aloneBoxColumn(marker: string): number {
  return marker.trimEnd().length + 1;
}

/**
 * A boxed item written afresh: the box after the marker and the first
 * paragraph on its line, indented by the marker's width alone (the box never
 * counts); or, when the item starts with anything else or nothing, the box
 * alone on its line and the content under it one column after the marker.
 */
export function boxedItemLines(marker: string, item: ListItem, content: string[]): string[] {
  const box = freshBox(item.checked === true);
  if (textOnBoxLine(item)) return itemLines(marker + box, content, marker.length, true);
  const under = " ".repeat(aloneBoxColumn(marker));
  const head = (marker + box).trimEnd();
  return content.length === 0 ? [head] : [head, ...prefixLines(content, under, under)];
}

/** The disk's spelling of a box while it is ticked alike, else a fresh one. */
export function boxSpelling(
  checked: boolean,
  was: { text: string; checked: boolean } | undefined,
): string {
  return was && was.checked === checked ? was.text : freshBox(checked);
}
