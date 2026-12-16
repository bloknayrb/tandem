/**
 * POST /api/replay-tutorial — Settings > Replay tutorial (#2605).
 *
 * Puts the ORIGINAL welcome text back into `welcome.md`, opens it, and resets
 * the tutorial seeds to pending, so the tutorial can be done again from the
 * start. The user's copy is kept in Version history first, and the route
 * refuses (`BACKUP_FAILED`, file untouched) if it cannot be.
 *
 * **It takes nothing from the caller.** No path, no text, no body: the file is
 * always `resolveWelcomeSamplePath()` (the first-run open's resolver) and the
 * text is `pristineWelcomeText()` (baked into the bundle). So it adds no
 * caller-named write destination (#1654's class) and no create branch to
 * `openFromDisk` (#1666's bound): the one file it may create is created here.
 *
 * **Gates: origin allowlist, then loopback, before anything else (#1121 F6).**
 * A route that reads no body is reachable by a `text/plain` POST, a simple
 * request that no CORS preflight stops, from any page open in a browser on
 * this computer. `assertOriginAllowlisted` (which refuses a missing Origin) is
 * the only thing that keeps such a page from resetting the user's welcome.md,
 * so it must never become an "if present" check;
 * `tests/server/replay-tutorial-route.test.ts` pins both refusals.
 */

import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import type { Request, Response } from "express";
import { API_REPLAY_TUTORIAL } from "../../../shared/api-paths.js";
import { CHARS_PER_PAGE } from "../../../shared/constants.js";
import { rejectUnsafeWindowsPrefix } from "../../../shared/windows-path-safety.js";
import { type OpenFileResult, openFromDisk, toWireResult } from "../../documents/open.js";
import { restoreWelcomeDocument } from "../../documents/reload-family.js";
import { expandShortNames } from "../../file-io/short-names.js";
import {
  assertLoopbackForMutation,
  assertOriginAllowlisted,
} from "../../integrations/api-routes.js";
import { resolveWelcomeSamplePath } from "../../sample-path.js";
import { applyUserOpenDefault } from "../../sessions/ownership.js";
import { pristineWelcomeText } from "../../welcome-pristine.js";
import { getDocument } from "../../yjs/provider.js";
import { extractText } from "../document-model.js";
import { getOpenDocs } from "../document-service.js";
import { sendApiError, sendEditorBackupFailed } from "./_shared.js";

export async function handleReplayTutorial(req: Request, res: Response): Promise<void> {
  if (assertOriginAllowlisted(req, res, API_REPLAY_TUTORIAL)) return;
  if (assertLoopbackForMutation(req, res)) return;

  const target = resolveWelcomeSamplePath();
  // Before ANY filesystem call: a UNC or device path would reach the network
  // or a device on the first `lstat` (#1609's class). Only reachable through a
  // hostile `TANDEM_DATA_DIR`, but this route writes.
  if (rejectUnsafeWindowsPrefix(target) !== null) {
    res
      .status(400)
      .json({ error: "INVALID_PATH", message: "The welcome document's path is not usable." });
    return;
  }

  try {
    // Inside the try: without the build define it reads the package's file, and
    // a missing one must answer as JSON, not Express's HTML 500.
    const pristine = pristineWelcomeText();
    await createIfMissing(target, pristine);
    // The user's own open: same ownership default as `POST /api/open`, and it
    // makes welcome.md the active tab. Id and path come from this result, which
    // is canonical (realpath, long names); never re-derived from `target`.
    const opened = await openFromDisk(target);
    applyUserOpenDefault(opened.documentId);
    const { resetSeedIds } = await restoreWelcomeDocument(opened.documentId, pristine);
    res.json({ data: { ...describeRestored(toWireResult(opened)), resetSeedIds } });
  } catch (err) {
    if (
      sendEditorBackupFailed(
        res,
        err,
        "Couldn't keep a copy of your welcome.md first, so its text was left unchanged. " +
          "Tandem's backup folder may be full or not writable.",
      )
    ) {
      return;
    }
    sendApiError(res, err);
  }
}

/**
 * The open result with its estimates re-measured on the restored text (the size warnings described
 * the copy it replaced, and the pristine text is far below them). Built from the Y.Doc, never a
 * second `openFromDisk`: that would activate the tab again, or reopen one closed meanwhile.
 */
function describeRestored(opened: OpenFileResult) {
  const { warnings: _replaced, ...wire } = opened;
  const doc = getDocument(opened.documentId); // never recreate a document closed meanwhile
  if (doc === undefined) return opened;
  const length = extractText(doc).length;
  return {
    ...wire,
    tokenEstimate: Math.ceil(length / 4),
    pageEstimate: Math.ceil(length / CHARS_PER_PAGE),
  };
}

/**
 * A welcome.md deleted on disk while its tab is open: the tab holds the user's only copy, and a
 * file created under it would make that copy look saved and clean, so the restore would keep
 * nothing. Refuse; once the tab is closed, Replay recreates the file. This holds when the whole
 * `sample` folder (or more) was deleted too, so it never returns early on a missing directory.
 */
function refuseIfOpen(target: string): void {
  const spellings = new Set([target, path.resolve(target), canonicalMissing(target)]);
  for (const doc of getOpenDocs().values()) {
    if (spellings.has(doc.filePath)) {
      throw Object.assign(
        new Error(
          "welcome.md was deleted while its tab was open. Close the tab (keep a copy of its text " +
            "if you want it), then replay the tutorial.",
        ),
        { code: "CONFLICT" },
      );
    }
  }
}

/**
 * The key the open path gave a now-missing file, rebuilt the way `resolveOpenTarget` built it:
 * Node's JS realpath (never the native one, which turns a mapped or `subst` drive into another
 * string) of the nearest ancestor that still exists, the missing tail as typed, then 8.3 short
 * names expanded. Falls back to `path.resolve` when nothing above it resolves.
 */
function canonicalMissing(target: string): string {
  let dir = path.resolve(target);
  let tail = "";
  for (;;) {
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(target);
    tail = tail === "" ? path.basename(dir) : path.join(path.basename(dir), tail);
    dir = parent;
    let real: string;
    try {
      real = fsSync.realpathSync(dir);
    } catch {
      continue;
    }
    if (rejectUnsafeWindowsPrefix(real) !== null) return path.resolve(target);
    const joined = path.join(real, tail);
    const expanded = expandShortNames(joined, { allowMissingTail: true });
    return expanded.failed === undefined ? expanded.path : joined;
  }
}

/**
 * Create `welcome.md` from the pristine text when nothing is at its path (the
 * user deleted it). `lstat`, not `stat`: a symbolic link there, even a dangling
 * one, is not "missing", and is left to the open path to accept or refuse.
 * Only the `sample` leaf is made, never its parent (`TANDEM_DATA_DIR` or the
 * package root), and the write is `wx`, so a file or link that appears in
 * between is refused rather than written through.
 */
async function createIfMissing(target: string, pristine: string): Promise<void> {
  try {
    await fs.lstat(target);
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  refuseIfOpen(target);
  try {
    await fs.mkdir(path.dirname(target)).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "EEXIST") throw err;
    });
    await fs.writeFile(target, pristine, { encoding: "utf8", flag: "wx" });
  } catch (err) {
    throw recreateFailure(err);
  }
}

/**
 * A readable, path-free refusal for the two ways recreating welcome.md fails on an ordinary
 * install: the folder above `sample` is missing (only the leaf is ever made, never
 * `TANDEM_DATA_DIR` or the package root), or it is not writable. Anything else is rethrown.
 */
function recreateFailure(err: unknown): unknown {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT") {
    return Object.assign(
      new Error("welcome.md can't be recreated: the folder that should hold it is missing."),
      { code: "NOT_FOUND" },
    );
  }
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
    return Object.assign(
      new Error("welcome.md can't be recreated: Tandem can't write to the folder that holds it."),
      { code: "PERMISSION_DENIED" },
    );
  }
  return err;
}
