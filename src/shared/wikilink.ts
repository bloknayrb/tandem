/**
 * `[[links]]` to a note by its name, as Obsidian and other note apps write
 * them. They are ordinary text in a Markdown document: the editor draws them as
 * links and the server looks the name up (`file-io/find-by-name.ts`).
 */

export interface WikilinkSpan {
  /** The whole link, brackets included. */
  from: number;
  to: number;
  /** What stands for it on screen: the words after `|`, or else the target. */
  shownFrom: number;
  shownTo: number;
  /** Where the target ends: at the `|` or the closing brackets. */
  targetTo: number;
  /** The note it names, trimmed, with any `#heading` left on. */
  target: string;
}

/** The longest target that is a link. No path Windows, macOS, or Obsidian makes comes near it. */
export const MAX_LINK_TARGET = 1024;

/** Nothing in a name can be one of these, and leaving `[` out keeps a run of `[[[[` from being read over and over. */
const LINK = /(!?)\[\[([^[\]\n|]+)(?:\|([^[\]\n]*))?\]\]/g;

/**
 * The links in `text`. Left as text: an embed (`![[x]]`), a link to a heading
 * of the same note (`[[#x]]`), and one with nothing to show or to look for.
 */
export function scanWikilinks(text: string): WikilinkSpan[] {
  if (!text.includes("[[")) return [];
  const found: WikilinkSpan[] = [];
  for (const m of text.matchAll(LINK)) {
    const [whole, bang, target, words] = m;
    if (bang || noteName(target) === "" || words?.trim() === "") continue;
    if (target.length > MAX_LINK_TARGET) continue;
    const from = m.index;
    const to = from + whole.length;
    const targetFrom = from + 2;
    const targetTo = targetFrom + target.length;
    // The spaces at either end are hidden with the brackets.
    const [shown, at] = words === undefined ? [target, targetFrom] : [words, targetTo + 1];
    const shownFrom = at + (shown.length - shown.trimStart().length);
    found.push({
      from,
      to,
      shownFrom,
      shownTo: shownFrom + shown.trim().length,
      targetTo,
      target: target.trim(),
    });
  }
  return found;
}

export interface PictureEmbed {
  from: number;
  to: number;
  /** Where the name ends. */
  targetTo: number;
  target: string;
  /** What is after the first `|`: a width, other words, or both. */
  words: string;
}

/** What a picture's file is called. What it is, its bytes say. */
export const PICTURE_NAME = /\.(?:png|jpe?g|gif|webp)$/i;

/** The pictures in `text`, as Obsidian writes them: `![[pic.png]]`, `![[pic.png|300]]`. */
export function scanPictureEmbeds(text: string): PictureEmbed[] {
  if (!text.includes("![[")) return [];
  const found: PictureEmbed[] = [];
  for (const m of text.matchAll(LINK)) {
    const [whole, bang, target, words = ""] = m;
    const name = target.trim();
    if (!bang || target.length > MAX_LINK_TARGET || !PICTURE_NAME.test(name)) continue;
    const from = m.index;
    const targetTo = from + 3 + target.length;
    found.push({ from, to: from + whole.length, targetTo, target: name, words });
  }
  return found;
}

/** The note a target names: what comes before a `#heading` or `#^block`. */
export function noteName(target: string): string {
  return target.split("#", 1)[0].trim();
}

/** One file a link could mean. */
export interface NoteMatch {
  filePath: string;
  /** Its path from the folder searched, `/` between names. */
  shown: string;
  /** False for a file with that very name that Tandem has no way to show. */
  opens: boolean;
}

/** `POST /api/document/find-note`'s answer. */
export interface FoundNotes {
  /** The likeliest first. */
  matches: NoteMatch[];
  /** The name of the folder searched. */
  folder: string;
  /** Only files directly in it were looked at. */
  topOnly: boolean;
  /** The search stopped early. */
  cut: boolean;
  /** More were found than are listed. */
  more: boolean;
  /** Some folders could not be looked in. */
  unread: boolean;
}

/** Why nothing was looked up. */
export type FindNoteRefusal =
  /** The target can't be a note in the folder: a hidden name, a step out of it. */
  | "outside"
  /** The document has no folder Tandem may search. */
  | "no-folder"
  /** The document's folder can't be read: moved, renamed, or closed to Tandem. */
  | "unreadable"
  /** An earlier search there has not ended. */
  | "busy";
