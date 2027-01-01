/**
 * The notes the Pages view shows about editing on the page: when it can't
 * start, one per reason `editWhyNot` gives (PR 2954's owed list: every reason
 * the view did not name used to read "at this zoom"), and when it ends by
 * itself, one per `EditEnd`. Both switches are exhaustive, so a new reason
 * without a note fails the typecheck.
 */
import { MAX_EDIT_PAGES } from "./apply-layout.js";
import type { EditEnd, EditWhy } from "./mode.js";

export const TOO_LONG_NOTE = `Editing on the page is available for documents of up to ${MAX_EDIT_PAGES} pages.`;
export const SLOW_NOTE = "This file takes too long to lay out for editing on the page.";
export const NOT_AVAILABLE_NOTE = "Editing on the page isn't available for this document now.";
/** No pages now: one note whether the view sees it first or the mode ends on it (PR 3005 review 8). */
const PAGES_UNAVAILABLE_NOTE = "Pages aren't available right now.";
/** The window, not the document: no engine the mode supports, or no `:has()`. */
export const WINDOW_NOTE = "This window can't run editing on the page.";
/** No hits: also after a conflict, an unmerged answer or an unreadable record, not only the person's edits. */
export const NO_HITS_NOTE =
  "This document's text can't be matched to its pages right now, so it's back in the Text view.";
export const NOT_LIVE_NOTE =
  "Your edits can't be laid out on the page yet (unsaved changes from elsewhere), so it's back in the Text view.";
/** A conflict, or edits too large to merge: final, so no "yet" (PR 3005 review 7). */
export const CONFLICT_NOTE =
  "Your edits can't be merged with the file as saved (a conflicting change, or too many edits to merge), so it's back in the Text view.";

type Head = EditWhy extends infer W
  ? W extends "no :has"
    ? W
    : W extends `${infer H} ${string}`
      ? H
      : W
  : never;

/** The reason's kind: its first word for the ones that carry a figure (`pages 80`). */
function headOf(why: EditWhy): Head {
  const sp = why.indexOf(" ");
  return (why === "no :has" || sp === -1 ? why : why.slice(0, sp)) as Head;
}

const TOO_DEEP_NOTE =
  "This document's lists or quotes are nested too deeply for editing on the page.";

/** No pages because of an error in the file (the Pages view names it). */
export const PROBLEM_NOTE =
  "This file has a problem that keeps its pages from being laid out, so it's back in the Text view. The Pages view shows where it is.";

/**
 * The note for `why`; `stopped`: the layout has no pages because of an error
 * in the file (`pagesProblem`), which "pages 0" alone can't tell from a
 * layout that simply isn't there yet.
 */
export function editWhyNote(why: EditWhy, stopped = false): string {
  const head = headOf(why);
  if (head !== "pages") return WHY_NOTES[head] ?? NOT_AVAILABLE_NOTE;
  // No pages yet is passing (waitClears), so not a limit of the file's.
  if (why !== "pages 0") return TOO_LONG_NOTE;
  return stopped ? PROBLEM_NOTE : PAGES_UNAVAILABLE_NOTE;
}

/**
 * Each reason's note but "pages"'s, which depends on its figure; a `Record`
 * so a new reason fails to compile until it has one (a cast past the
 * typecheck still gets a note).
 */
const WHY_NOTES: Readonly<Record<Exclude<Head, "pages">, string>> = {
  "no-engine": WINDOW_NOTE,
  "no :has": WINDOW_NOTE,
  "no-layout": NOT_AVAILABLE_NOTE,
  "not-offered": NOT_AVAILABLE_NOTE,
  "not-live": NOT_LIVE_NOTE,
  unmerged: CONFLICT_NOTE,
  conflict: CONFLICT_NOTE,
  "no-hits": NO_HITS_NOTE,
  slow: SLOW_NOTE,
  scale: "Editing on the page isn't available at this zoom.",
  "too-deep": TOO_DEEP_NOTE,
};

/** A block the mode leaves to the drawing (a list, a table) was clicked, or the caret went into one. */
export const COLLAPSED_NOTE =
  "This part of the page can't be edited on the page yet, so it's open in the Text view.";

export const FACES_NOTE =
  "This document's fonts can't be used for editing on the page, so it's back in the Text view.";
export const NOT_EXACT_NOTE =
  "This page couldn't be drawn exactly for editing, so it's back in the Text view.";

type Refusal = Extract<EditEnd, { kind: "refused" }>["reason"];

/**
 * The note for the mode ending by itself. Exhaustive over `EditEnd` and its
 * refusal reasons, so a new reason without a note fails the typecheck (a
 * refused font set once fell through to "couldn't be drawn exactly").
 */
export function editEndNote(why: EditEnd): string {
  switch (why.kind) {
    case "display":
      return "Editing on the page isn't available on this display: it draws letters at whole-pixel widths, so words can't be placed exactly.";
    case "pages-unavailable":
      return PAGES_UNAVAILABLE_NOTE;
    case "collapsed":
      return COLLAPSED_NOTE;
    case "failed":
      return NOT_EXACT_NOTE;
    case "refused":
      return refusalNote(why.reason);
    default: {
      const never: never = why;
      void never;
      return NOT_EXACT_NOTE;
    }
  }
}

/** Each refusal's note; a `Record` so a new reason fails to compile until it has one. */
const REFUSAL_NOTES: Readonly<Record<Refusal, string>> = {
  "not-live": NOT_LIVE_NOTE,
  conflict: CONFLICT_NOTE,
  "not-offered": NOT_AVAILABLE_NOTE,
  "no-hits": NO_HITS_NOTE,
  "too-long": TOO_LONG_NOTE,
  "too-many-words": "This document has too many words for editing on the page.",
  "too-deep": TOO_DEEP_NOTE,
  "faces-refused": FACES_NOTE,
  // The pages couldn't be fetched, the server stayed behind, or it was too busy to draw them.
  "no-pages": PAGES_UNAVAILABLE_NOTE,
  behind: PAGES_UNAVAILABLE_NOTE,
  "pages-busy": PAGES_UNAVAILABLE_NOTE,
  // Fonts that kept failing to load, a layout that kept changing under it,
  // or drawings that did not match: the page can't be drawn exactly now.
  faces: NOT_EXACT_NOTE,
  runs: NOT_EXACT_NOTE,
  underlay: NOT_EXACT_NOTE,
  "not-exact": NOT_EXACT_NOTE,
  stale: NOT_EXACT_NOTE,
};

function refusalNote(reason: Refusal): string {
  return REFUSAL_NOTES[reason] ?? NOT_EXACT_NOTE;
}
