import { type McpToolResult, mcpError } from "./response.js";

// Not "a suggestion": Accept on a read-only document applies text that never
// reaches the file. And the file itself is named, because a Claude without the
// skill answered this refusal by editing it on disk behind Tandem's back.
const COMMENT_INSTEAD = "Leave a comment instead (not in solo mode, unless the user asked for it).";
const USERS_CHOICE =
  "If the status bar offers Make editable or Edit a copy, the user can choose it. Don't change the file on disk unless the user asks for exactly that.";

/**
 * Why a tool is refusing to mutate a read-only document, for the tools gated on
 * `readOnly` ALONE (#1798). Those gates fire for the read-only `CHANGELOG.md`
 * and every upload too, so one dictated cause would be false for most callers:
 * `md` is perfectly writable, it is this particular document that is not.
 *
 * The unsaveable arm deliberately states the consequence rather than naming
 * `AUTO_SAVE_FORMATS`/`EXPLICIT_SAVE_FORMATS` — a user-facing string that names a
 * symbol goes stale silently on a rename, and the test asserting it goes with
 * it. The wording is the client's own copy for the same condition, so the two
 * surfaces say the same thing about the same document.
 *
 * `saveable` is the caller's `canSaveToDisk(format)`: importing it here would
 * pull this file into document-service's import loop.
 */
export function readOnlyError(format: string, saveable: boolean): McpToolResult {
  const cause = saveable
    ? "Document is read-only."
    : `Document is read-only (${format}) — this format cannot be written back to disk.`;
  return mcpError("READ_ONLY", `${cause} ${COMMENT_INSTEAD} ${USERS_CHOICE}`);
}

/** Why a rename was refused. A comment is no substitute for one, so only the user's choice is named. */
export function renameRefusal(result: { reason?: string; errorCode?: string }): string {
  const reason = result.reason ?? "Rename failed.";
  return result.errorCode === "READ_ONLY" ? `${reason} ${USERS_CHOICE}` : reason;
}
