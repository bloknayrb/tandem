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
/** The window, not the document: no engine the mode supports, or no `:has()`. */
export const WINDOW_NOTE = "This window can't run editing on the page.";
/** No hits: also after a conflict, an unmerged answer or an unreadable record, not only the person's edits. */
export const NO_HITS_NOTE =
  "This document's text can't be matched to its pages right now, so it's back in the Text view.";
export const NOT_LIVE_NOTE =
  "Your edits can't be laid out on the page yet (unsaved changes from elsewhere, or a conflict), so it's back in the Text view.";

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
    case "unmerged":
      return NOT_LIVE_NOTE;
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

const PAGES_UNAVAILABLE_NOTE = "Pages aren't available right now.";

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

function refusalNote(reason: Refusal): string {
  switch (reason) {
    case "not-live":
    case "conflict":
      return NOT_LIVE_NOTE;
    case "not-offered":
      return NOT_AVAILABLE_NOTE;
    case "no-hits":
      return NO_HITS_NOTE;
    case "too-long":
      return TOO_LONG_NOTE;
    case "too-many-words":
      return "This document has too many words for editing on the page.";
    case "faces-refused":
      return FACES_NOTE;
    // The pages couldn't be fetched, the server stayed behind, or it was too busy to draw them.
    case "no-pages":
    case "behind":
    case "pages-busy":
      return PAGES_UNAVAILABLE_NOTE;
    // Fonts that kept failing to load, a layout that kept changing under it,
    // or drawings that did not match: the page can't be drawn exactly now.
    case "faces":
    case "runs":
    case "underlay":
    case "not-exact":
    case "stale":
      return NOT_EXACT_NOTE;
    default: {
      const never: never = reason;
      void never;
      return NOT_EXACT_NOTE;
    }
  }
}
