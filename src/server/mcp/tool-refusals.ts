/**
 * Two small refusal rules of the document tools, kept out of `document.ts`,
 * which is at its size ceiling.
 */

import { lockOrPermissionCode, mcpError } from "./response.js";
import type { SaveResult } from "./save-result.js";

/**
 * Why setChecked refuses a format with no checkbox state, or null where it
 * applies. A `.pmd` has boxes (`- [ ]`, spec aad68c6), so only Word refuses.
 */
export function noCheckboxes(format: string | undefined): string | null {
  if (format !== "docx") return null;
  return "Word lists have no checkbox state, so setChecked does not apply to a .docx. The other ops work on this document.";
}

/** A failed save's wire code: a lock or permission, a busy parse queue (retry), else FORMAT_ERROR. */
export function saveErrorCode(result: { errorCode?: string; errorSyscall?: string }) {
  if (result.errorCode === "PARSE_BUSY") return "PARSE_BUSY" as const;
  return (
    lockOrPermissionCode({ code: result.errorCode, syscall: result.errorSyscall }) ?? "FORMAT_ERROR"
  );
}

/** `tandem_save`'s answer to a failed save; `details.spot` is where a `.pmd` one stopped. */
export function saveFailed(result: SaveResult) {
  const { reason = "Save failed", errorCode, spot } = result;
  return mcpError(saveErrorCode(result), reason, { errorCode, ...(spot ? { spot } : {}) });
}
