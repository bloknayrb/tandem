/**
 * The result vocabulary of `saveDocumentToDisk` (`document-service.ts`), moved
 * here so that file stays under its size ceiling. Re-exported from there.
 */

/**
 * `SaveResult.reason` for a save blocked by an unresolved external conflict
 * (#1238). `errorCode` is only meaningful for `status: "error"`, so on the
 * skipped path the reason string is the only handle callers have to tell this
 * skip from the half-dozen others — a shared constant rather than a literal
 * matched in two places.
 */
export const EXTERNAL_CONFLICT_SKIP_REASON = "External conflict pending";

/**
 * Machine-readable discriminator for a `skipped` save. Named so `tandem_save`
 * can tether its own `reason` field to this union rather than restating eleven
 * literals that would then drift (#1798).
 */
export type SkipCode =
  | "NOT_OPEN"
  | "PROMOTION_REQUIRED"
  | "READ_ONLY"
  | "EXPLICIT_ONLY"
  | "UNSUPPORTED_FORMAT"
  | "ADAPTER_UNAVAILABLE"
  | "SAVE_IN_PROGRESS"
  | "EXTERNAL_CONFLICT"
  | "FILE_MODIFIED"
  | "SOURCE_MISSING"
  | "FILE_STATE_UNAVAILABLE"
  | "READ_ONLY_FILE"
  | "NO_CHANGES";

export interface SaveResult {
  status: "saved" | "skipped" | "error";
  reason?: string;
  /**
   * Machine-readable discriminator for a `skipped` result (#1238). `reason` is
   * human-facing prose and must stay free to change, so a caller that needs to
   * present an honest result without branching on mutable prose. Every skipped
   * path sets a code; `reason` remains useful for logs and older clients.
   */
  skipCode?: SkipCode;
  errorCode?: string;
  /**
   * The failing syscall of an `error` result's errno, when there was one. On
   * Windows it is what separates a permission refusal from a lock, since both
   * arrive as `EPERM` (see `lockOrPermissionCode`, #1823).
   */
  errorSyscall?: string;
  /**
   * An `error` result of a `.pmd` save: flat offsets of the text it could not
   * write (#2799), for the editor to scroll to. Offsets only, never the text.
   */
  spot?: { from: number; to: number };
  /**
   * The id of the notice an `error` result was also announced with on the
   * notify stream, so the window that asked for the save shows it once.
   */
  noticeId?: string;
  /**
   * What a `.pmd` save could not keep, or changed beside the edit (page layout
   * removed, comments moved), one sentence each (`describePmdNotices`).
   * Counts only, never file text: it reaches Claude through `tandem_save`.
   */
  pmdNotices?: string[];
}
