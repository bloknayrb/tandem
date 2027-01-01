/**
 * The note the Pages view shows when editing on the page can't start, one per
 * reason `editWhyNot` gives (PR 2954's owed list: every reason the view did not
 * name used to read "at this zoom"). The switch is exhaustive over `EditWhy`, so
 * a new reason without a note fails the typecheck.
 */
import { MAX_EDIT_PAGES } from "./apply-layout.js";
import type { EditWhy } from "./mode.js";

export const TOO_LONG_NOTE = `Editing on the page is available for documents of up to ${MAX_EDIT_PAGES} pages.`;
export const SLOW_NOTE = "This file takes too long to lay out for editing on the page.";
export const NOT_AVAILABLE_NOTE = "Editing on the page isn't available for this document now.";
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

/** The note for a layout not of the editor's own text: passing, or final for a conflict. */
export function liveNote(reason: "not-live" | "conflict"): string {
  return reason === "conflict" ? CONFLICT_NOTE : NOT_LIVE_NOTE;
}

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

export function editWhyNote(why: EditWhy): string {
  const head = headOf(why);
  switch (head) {
    case "no-engine":
    case "no :has":
      return WINDOW_NOTE;
    case "no-layout":
    case "not-offered":
      return NOT_AVAILABLE_NOTE;
    case "not-live":
      return NOT_LIVE_NOTE;
    case "unmerged":
      return CONFLICT_NOTE;
    case "no-hits":
      return NO_HITS_NOTE;
    case "pages":
      // No pages yet is passing (waitClears), so not a limit of the file's.
      return why === "pages 0" ? NOT_AVAILABLE_NOTE : TOO_LONG_NOTE;
    case "slow":
      return SLOW_NOTE;
    case "scale":
      return "Editing on the page isn't available at this zoom.";
    default: {
      // A reason the typecheck didn't see (a cast): a note all the same.
      const never: never = head;
      void never;
      return NOT_AVAILABLE_NOTE;
    }
  }
}
