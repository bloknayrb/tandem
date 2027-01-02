/**
 * Callouts, as Obsidian and GitHub write them: a quote whose first line starts
 * with `[!kind]`, then a title if there is one. In the document it is an
 * ordinary quote with that text in it; the editor draws the box
 * (`client/editor/extensions/callout-view.ts`).
 */

export const CALLOUT_LOOKS = [
  "note",
  "abstract",
  "info",
  "todo",
  "tip",
  "important",
  "success",
  "question",
  "warning",
  "failure",
  "danger",
  "bug",
  "example",
  "quote",
] as const;
export type CalloutLook = (typeof CALLOUT_LOOKS)[number];

/** The other names Obsidian knows them by. */
const OTHER_NAMES: ReadonlyMap<string, CalloutLook> = new Map([
  ["summary", "abstract"],
  ["tldr", "abstract"],
  ["hint", "tip"],
  ["check", "success"],
  ["done", "success"],
  ["help", "question"],
  ["faq", "question"],
  ["caution", "warning"],
  ["attention", "warning"],
  ["fail", "failure"],
  ["missing", "failure"],
  ["error", "danger"],
  ["cite", "quote"],
]);

export interface Callout {
  look: CalloutLook;
  /** What stands for a title where there is none: "Warning" for `[!WARNING]`. */
  name: string;
  /** Where the closing bracket is. */
  bracket: number;
  /** Where the marker ends, with its fold sign and the spaces after it. */
  markerTo: number;
  /** Where the first line ends. At `markerTo` when there is no title. */
  titleTo: number;
}

/** A space or a line end has to follow, or Obsidian shows a plain quote. */
const MARKER = /^\[!([^\]\n]{1,200})\][+-]?(?=\s|$)[^\S\n]*/;

/** The callout that a quote is, from the text of its first paragraph. */
export function calloutOf(text: string): Callout | null {
  const marker = MARKER.exec(text);
  if (!marker) return null;
  // After a `|` come words for a theme to read.
  const kind = marker[1].split("|", 1)[0].trim().toLowerCase();
  if (kind === "") return null;
  const look = CALLOUT_LOOKS.find((l) => l === kind) ?? OTHER_NAMES.get(kind) ?? "note";
  const words = kind.replaceAll("-", " ");
  const lineEnd = text.indexOf("\n");
  return {
    look,
    name: words[0].toUpperCase() + words.slice(1),
    bracket: marker[1].length + 2,
    markerTo: marker[0].length,
    titleTo: lineEnd < 0 ? text.length : lineEnd,
  };
}
