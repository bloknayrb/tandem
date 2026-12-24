/**
 * Whether the comments you and Claude write in Tandem go into a `.pmd`'s own
 * comments section when you save it. Asked once for each file.
 *
 * This is what the editor's question draws from, a mirror of what the server
 * holds (`annotations/pmd-comment-store.ts`), under `Y_MAP_PMD_COMMENTS`. Any
 * socket peer can write that map, so the server never takes an answer from it.
 */
export interface PmdCommentsState {
  /** The user's answer for this file, or null before they gave one. */
  answer: "in" | "out" | null;
  /** How many comments a save left out for want of an answer; 0 asks nothing. */
  waiting: number;
  /** What the user signed theirs with, once they answered. */
  name?: string;
}

/** The longest name a comment in the file is signed with (SPEC 2.4's `by`). */
export const MAX_COMMENT_NAME = 128;
