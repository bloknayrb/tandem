/** Where Save As and rename may put a document. */
import path from "node:path";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";
import { assertNoLinkLeadsAway } from "../file-io/screened-real-path.js";
import { expandShortNames } from "../file-io/short-names.js";
import { assertPathSafe } from "../integrations/apply.js";

/**
 * Throws unless a document may be written at `target`, anywhere on its drive.
 * Links are screened first: `assertPathSafe` looks at the last name first, and
 * so follows a link above it.
 */
export function assertDocumentTargetSafe(target: string): void {
  assertNoLinkLeadsAway(target);
  assertPathSafe(target, { allowedRoots: [path.parse(target).root] });
}

/**
 * The save-as target with its existing 8.3 short components expanded, or the
 * typed string when the expansion fails or does not pass the checks the typed
 * string already passed (prefix screen, extension, symlink walk).
 */
export async function expandedSaveTarget(typed: string, expectedExt: string): Promise<string> {
  const expanded = expandShortNames(typed, { allowMissingTail: true });
  if (expanded.failed !== undefined) {
    console.error("[Save As] could not expand the short name in", typed, expanded.failed);
    return typed;
  }
  if (expanded.path === typed) return typed;
  if (rejectUnsafeWindowsPrefix(expanded.path) !== null) return typed;
  if (path.extname(expanded.path).toLowerCase() !== expectedExt) return typed;
  try {
    assertDocumentTargetSafe(expanded.path);
  } catch {
    return typed;
  }
  return expanded.path;
}
