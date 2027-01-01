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
