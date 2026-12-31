/**
 * How a read-only document can be edited, if at all (#1590).
 *
 * A leaf: `registry.ts` publishes the answer to the client and
 * `make-editable.ts` acts on it, so the button and the route can't disagree.
 * Decided from the registry entry alone, never from anything a client, a
 * session file or the document's own maps say.
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { SAVEABLE_FORMATS } from "../../shared/constants.js";
import type { EditableTier } from "../../shared/editable-tier.js";
import { pathBelow } from "../file-io/path-below.js";
import { expandShortNames } from "../file-io/short-names.js";
import { findRepoFile } from "../mcp/repo-files.js";
import { isTauriSidecar, resolveAppDataDir } from "../platform.js";

/**
 * The folder Tandem was installed into, or null in a source checkout, where
 * CHANGELOG.md and docs/ are the developer's own files. `undefined` when it
 * can't be told: every file then counts as shipped, because a copy is always
 * safe and an edit inside an installed app is not (it breaks the macOS
 * signature, and the next update discards it).
 */
function findInstallRoot(): string | null | undefined {
  const changelog = findRepoFile(path.dirname(fileURLToPath(import.meta.url)), "CHANGELOG.md");
  if (changelog === undefined) return undefined;
  const root = path.dirname(changelog);
  if (!isTauriSidecar() && fs.existsSync(path.join(root, "src", "server", "index.ts"))) return null;
  try {
    // The spelling an open document's path has: the JS realpath, 8.3 names expanded (#2400).
    return expandShortNames(fs.realpathSync(root)).path;
  } catch {
    return undefined;
  }
}

let installRoot: string | null | undefined | "unread" = "unread";

/** Test seam: pretend Tandem is installed at `root`; "unread" goes back to looking. */
export function _setInstallRootForTests(root: string | null | undefined | "unread"): void {
  installRoot = root;
}

/** Where in the installed app a file is, or null when it is outside it. `undefined` when it can't be told, see {@link findInstallRoot}. */
function placeInInstall(filePath: string): string | null | undefined {
  if (installRoot === "unread") installRoot = findInstallRoot();
  if (installRoot === null) return null;
  if (installRoot === undefined) return undefined;
  return pathBelow(installRoot, filePath);
}

/**
 * Whether the file is in a folder of Tandem's own, where the user would not
 * look for a new file: the installed app (yes when that can't be told), which
 * an update can also take away, or its data, where the desktop app keeps the
 * welcome.md it opens.
 */
export const isInTandemFolder = (filePath: string): boolean =>
  placeInInstall(filePath) !== null || isAppData(filePath);

function isAppData(filePath: string): boolean {
  try {
    const root = expandShortNames(fs.realpathSync(resolveAppDataDir())).path;
    return pathBelow(root, filePath) !== null;
  } catch {
    // Not there, so nothing is in it.
    return false;
  }
}

/**
 * A file inside the installed app opens read-only however it is opened, so
 * closing the changelog and picking it from Recent files doesn't unlock it.
 * `sample/` is meant to be edited where it is: the npm install opens its
 * welcome.md there. Unlike the button this needs certainty, or an install
 * folder that can't be found would lock every document.
 */
export function isInstalledFile(filePath: string): boolean {
  const place = placeInInstall(filePath);
  return typeof place === "string" && !place.startsWith(`sample${path.sep}`);
}

/** `undefined`: not read-only, or no way to edit it (`.html` can't be saved at all). */
export function editableTier(doc: {
  filePath: string;
  format: string;
  readOnly: boolean;
  source: "file" | "upload";
}): EditableTier | undefined {
  if (!doc.readOnly || !SAVEABLE_FORMATS.has(doc.format)) return undefined;
  if (doc.source === "file" && placeInInstall(doc.filePath) === null) return "in-place";
  return doc.format === "md" ? "copy" : undefined;
}
