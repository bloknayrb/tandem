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
    case "no-layout":
    case "no-engine":
    case "not-offered":
      return NOT_AVAILABLE_NOTE;
    case "not-live":
    case "unmerged":
      return NOT_LIVE_NOTE;
    // Also after the user's own edits reshape blocks: not only a conflict.
    case "no-hits":
      return "Your edits can't be matched to the page yet, so it's back in the Text view.";
    case "pages":
      return why === "pages 0" ? "This document has no pages to edit on." : TOO_LONG_NOTE;
    case "slow":
      return SLOW_NOTE;
    case "scale":
      return "Editing on the page isn't available at this zoom.";
    case "no :has":
      return "This window can't run editing on the page.";
    default: {
      const never: never = head;
      return never;
    }
  }
}

const PAGES_UNAVAILABLE_NOTE = "Pages aren't available right now.";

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
    case "failed":
      return NOT_EXACT_NOTE;
    case "refused":
      return refusalNote(why.reason);
    default: {
      const never: never = why;
      return never;
    }
  }
}

function refusalNote(reason: Refusal): string {
  switch (reason) {
    case "not-live":
      return NOT_LIVE_NOTE;
    // The mode maps a layout with no hits to "not-offered" (apply-layout.ts).
    case "not-offered":
    case "no-pages":
      return NOT_AVAILABLE_NOTE;
    case "too-long":
      return TOO_LONG_NOTE;
    case "too-many-words":
      return "This document has too many words for editing on the page.";
    case "faces-refused":
      return FACES_NOTE;
    case "pages-busy":
      return PAGES_UNAVAILABLE_NOTE;
    // Fonts that kept failing to load, a layout that kept changing under it,
    // or drawings that did not match: the page can't be drawn exactly now.
    case "faces":
    case "behind":
    case "runs":
    case "underlay":
    case "not-exact":
    case "stale":
      return NOT_EXACT_NOTE;
    default: {
      const never: never = reason;
      return never;
    }
  }
}
