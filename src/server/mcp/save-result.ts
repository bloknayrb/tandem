/**
 * The result vocabulary of `saveDocumentToDisk` (`document-service.ts`), moved
 * here so that file stays under its size ceiling. Re-exported from there.
 */

import type { BlockReason } from "../file-io/docx-verify.js";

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
   * Body-export fidelity warnings (#576, `.docx` only) — content the export
   * downgraded (unsupported blocks, non-embedded images). Present on a
   * successful binary save so the caller can surface a post-save notice. The
   * lossy-mammoth-import ceiling is surfaced separately at open time.
   */
  fidelityWarnings?: string[];
  /**
   * Post-write verification advisories (#1123 Phase 0e, `.docx` only) — content
   * the save may have lost UNEXPECTEDLY (a comment/footnote that didn't survive
   * a verify reimport, a soft text-retention shortfall). Distinct from
   * `fidelityWarnings`: a louder, warning-level signal with a restore prompt,
   * never folded into the "N features simplified" count. Content-free strings.
   * A `blocked` verdict instead aborts the save (status:"error").
   */
  integrityWarnings?: string[];
  /**
   * How many KINDS of Word feature the import couldn't bring in (#1142 G3,
   * `.docx` only) — `FidelityReport.structuralLosses`, i.e. the count of report
   * lines describing content or page furniture that is GONE. `undefined` when
   * there are none.
   *
   * Deliberately NOT `importLosses.length`: that includes mammoth's style-level
   * tail, which nearly every real `.docx` trips, so gating on it would make the
   * overwrite warning ambient. It also excludes the "couldn't check" line —
   * that is not an existence claim.
   *
   * A CATEGORY count, and the user-facing copy must not present it as a feature
   * count: each line carries its own number, so a document losing 40 tracked
   * deletions and 3 headers reports 2, not 43. It answers "is there anything to
   * tell the user at the moment of overwrite?", not "how much". The persistent
   * notice carries the real numbers.
   */
  unpreservedImports?: number;
  /**
   * What a `.pmd` save could not keep, or changed beside the edit (page layout
   * removed, comments moved), one sentence each (`describePmdNotices`).
   * Counts only, never file text: it reaches Claude through `tandem_save`.
   */
  pmdNotices?: string[];
}

/**
 * Thrown by the binary save branch when post-write verification (#1123 0e)
 * BLOCKS — the regenerated .docx didn't round-trip the live content. Carries a
 * `code` so the catch surfaces it as a save-error with a stable error code
 * (never an FS errno). The message is content-free (`blockReasonMessage`).
 */
export class SaveVerificationError extends Error {
  readonly code = "VERIFY_BLOCKED";
  constructor(
    message: string,
    readonly reason: BlockReason,
  ) {
    super(message);
    this.name = "SaveVerificationError";
  }
}
