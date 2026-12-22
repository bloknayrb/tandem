/**
 * Two small refusal rules of the document tools, kept out of `document.ts`,
 * which is at its size ceiling.
 */

import { lockOrPermissionCode } from "./response.js";

/** Why setChecked refuses a format with no checkbox state, or null where it applies. */
export function noCheckboxes(format: string | undefined): string | null {
  if (format !== "pmd") return null;
  return "Portable Markdown lists have no checkbox state, so setChecked does not apply to a .pmd. The other ops work on this document.";
}

/** A failed save's wire code: a lock or permission, a busy parse queue (retry), else FORMAT_ERROR. */
export function saveErrorCode(result: { errorCode?: string; errorSyscall?: string }) {
  if (result.errorCode === "PARSE_BUSY") return "PARSE_BUSY" as const;
  return (
    lockOrPermissionCode({ code: result.errorCode, syscall: result.errorSyscall }) ?? "FORMAT_ERROR"
  );
}
