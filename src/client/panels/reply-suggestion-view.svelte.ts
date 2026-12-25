/**
 * How a replacement proposed in a reply is shown (#2062): the proposed text
 * (the default), or its word-by-word changes against the original. One choice
 * for every reply, kept on this computer. A reading preference, never document
 * state, so Claude does not see it.
 */
export const REPLY_SUGGESTION_VIEW_KEY = "tandem:replySuggestionView";

function readDiff(): boolean {
  try {
    return localStorage.getItem(REPLY_SUGGESTION_VIEW_KEY) === "diff";
  } catch {
    return false;
  }
}

class ReplySuggestionView {
  diff = $state(readDiff());
}

/** Read `replySuggestionView.diff` at call time; never destructure it. */
export const replySuggestionView = new ReplySuggestionView();

export function setReplySuggestionDiff(diff: boolean): void {
  replySuggestionView.diff = diff;
  try {
    localStorage.setItem(REPLY_SUGGESTION_VIEW_KEY, diff ? "diff" : "text");
  } catch {
    // Storage unavailable: remembered for this page only.
  }
}
