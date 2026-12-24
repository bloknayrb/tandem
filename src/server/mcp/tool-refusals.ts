/**
 * A small refusal rule of the document tools, kept out of `document.ts`,
 * which is at its size ceiling.
 */

import { lockOrPermissionCode } from "./response.js";

/** A failed save's wire code: a lock or permission, a busy parse queue (retry), else FORMAT_ERROR. */
export function saveErrorCode(result: { errorCode?: string; errorSyscall?: string }) {
  if (result.errorCode === "PARSE_BUSY") return "PARSE_BUSY" as const;
  return (
    lockOrPermissionCode({ code: result.errorCode, syscall: result.errorSyscall }) ?? "FORMAT_ERROR"
  );
}
