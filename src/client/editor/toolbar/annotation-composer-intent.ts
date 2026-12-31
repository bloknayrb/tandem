import type { TandemNotification } from "../../../shared/types";
export type AnnotationComposerIntent = "comment" | "note" | null;

/**
 * The composer's primary audience. `aiDisabled` (the licence refuses the AI,
 * #1521) forces a private note whatever the intent — including the native
 * "Comment to AI" menu path, which sets `"comment"` directly. Required, so
 * every call site has to decide.
 */
export function defaultAnnotationIntent(
  intent: AnnotationComposerIntent,
  aiDisabled: boolean,
): "comment" | "note" {
  if (aiDisabled) return "note";
  return intent ?? "comment";
}

export function resolveAnnotationSubmission(
  intent: AnnotationComposerIntent,
  modifiers: { altKey: boolean; ctrlKey: boolean; metaKey: boolean },
  aiDisabled: boolean,
): "comment" | "note" | null {
  if (modifiers.altKey) return "note";
  if (modifiers.ctrlKey || modifiers.metaKey) return defaultAnnotationIntent(intent, aiDisabled);
  return null;
}

/**
 * Platform-correct modifier glyph for the composer commit button's hint. Not a
 * remappable shortcut id: Mac uses the symbol glyphs, Windows/Linux the
 * spelled-out modifier + the ⏎ key.
 *
 * Only ONE glyph now, where there used to be two. Ctrl/Cmd+Enter commits to
 * whatever the audience toggle is set to (`resolveAnnotationSubmission` reads
 * the intent), so a single unconditional chip on the commit button is accurate
 * in both audiences — it no longer has to change with the intent.
 *
 * Alt+Enter still forces a note regardless of the toggle, and its rendered
 * chip is deliberately gone: it used to be the ONLY affordance for the private
 * path, and the toggle is now a one-click replacement for it. It survives as a
 * power-user bypass named in the Self segment's tooltip, not as a second chip
 * competing for room in a footer that has to hold the toggle as well.
 */
export function composerSendHint(isMac: boolean): string {
  return isMac ? "⌘⏎" : "Ctrl+⏎";
}

/**
 * The annotated text was deleted while its comment was being written (#1777 item 4a).
 * Both halves matter: the draft survives, and the user has to re-select.
 */
export function annotationRangeGoneNotification(): TandemNotification {
  return {
    id: `annotation-range-gone-${Date.now()}`,
    type: "general-error",
    severity: "warning",
    message: "The text you annotated was deleted — re-select a passage. Your draft is kept.",
    timestamp: Date.now(),
  };
}
