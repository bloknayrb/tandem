/**
 * Which Node Claude Code's `tandem` entry may name: the running one when it is
 * recorded, and one already in the entry when Tandem writes it back (#2480).
 * The two answers sit together because they must agree: a path Tandem records
 * and then refuses to keep would flip the entry at every rewrite.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { isAppTranslocatedPath } from "../../shared/integrations/app-translocation.js";
import {
  isBundledSidecarNode,
  isValidNodeBinary,
} from "../../shared/integrations/node-binary-name.js";
import { screenedRealPath } from "../file-io/screened-real-path.js";
import { isTauriSidecar } from "../platform.js";
import {
  BARE_NODE,
  isAppImageMountPath,
  isDurableNodeRealPath,
  isNonDurableNodeDir,
  isRecordedPathAbsolute,
  isScratchPath,
  meetsSystemNodeFloor,
  resolveNodeBinary,
  stableManagerPath,
} from "./node-binary.js";

/**
 * The running Node, if it may be recorded: not the bare name, not a
 * translocated `.app` or an AppImage mount, and — for the desktop sidecar — not
 * a checkout build; for any other process, the same durability rules as a
 * system Node, on its screened real path.
 */
export function durableRunningNode(
  env: NodeJS.ProcessEnv = process.env,
  runningVersion: string = process.version,
): string | null {
  // The same 22.12 floor a PATH Node must meet. This one needs no probe: the
  // running Node is this process.
  if (!meetsSystemNodeFloor(runningVersion)) return null;
  const exec = resolveNodeBinary();
  if (exec === BARE_NODE) return null;
  if (isAppTranslocatedPath(exec) || isAppImageMountPath(exec, env)) return null;
  if (isTauriSidecar() && isBundledSidecarNode(exec)) {
    // The same scratch / removable-volume refusal as every other recorded path:
    // a desktop app run from a mounted disk image or an extracted copy under
    // /tmp has a Node that disappears with it.
    if (isScratchPath(exec)) return null;
    return hasGitAncestor(dirname(exec), existsSync) ? null : exec;
  }
  const real = screenedRealPath(exec);
  if (real === null || !isDurableNodeRealPath(real, { env })) return null;
  // Homebrew's and Scoop's stable link where one fronts this Node: their
  // upgrades delete the versioned directory `process.execPath` names.
  return stableManagerPath(real, { env });
}

let keptNodeScratchRootsForTests: readonly string[] | undefined;

/** Test seam: the scratch roots {@link mayKeepClaudeCodeNode} refuses (a test's
 *  fixtures live under the real one). Refuses outside vitest. */
export function _setKeptNodeScratchRootsForTests(roots: readonly string[] | undefined): void {
  if (process.env.VITEST !== "true") throw new Error("test seam");
  keptNodeScratchRootsForTests = roots;
}

/**
 * May a Node path ALREADY in Claude Code's bridge entry be written back when
 * Tandem rewrites that entry (#2480)? The same location rules a newly recorded
 * Node meets, in the same two arms as {@link durableRunningNode}, so a path this
 * Tandem would record is never refused. (The bundled Node's checkout test is
 * left out: a checkout's sidecar is refused when first recorded.) Never runs the
 * binary, so its version is not judged, and never follows a link to a target it
 * has not screened. `keepWorkingClaudeCodeBridge` therefore asks this before it
 * stats the path; the boot sweep's older "is it gone" stat still comes first.
 *
 * "Bundled" is told by the file's name alone, which anyone who can write the
 * config can choose: this keeps a stale or misplaced path from being carried
 * forward; it is not a defence against that writer, who already runs code as
 * the user. The answer depends on who asks: `sudo` with the user's HOME refuses
 * a Node the user owns, and the rewrite then takes the refused path's fallback.
 */
export function mayKeepClaudeCodeNode(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isRecordedPathAbsolute(command) || !isValidNodeBinary(command)) return false;
  if (isNonDurableNodeDir(command)) return false;
  const real = screenedRealPath(command);
  if (real === null) return false;
  const deps = { env, scratchRoots: keptNodeScratchRootsForTests };
  if (isBundledSidecarNode(command)) {
    return [command, real].every(
      (p) =>
        isValidNodeBinary(p) &&
        !isAppTranslocatedPath(p) &&
        !isAppImageMountPath(p, env) &&
        !isScratchPath(p, deps),
    );
  }
  return isDurableNodeRealPath(real, deps);
}

/**
 * Does `dir` or any ancestor contain a `.git`?
 *
 * `exists`, not `isDirectory`: in a git worktree or submodule `.git` is a FILE
 * holding a `gitdir:` pointer, and this repo uses worktrees — an `isDirectory`
 * test would wave a worktree through as an installed bundle.
 */
export function hasGitAncestor(from: string, exists: (p: string) => boolean): boolean {
  let dir = from;
  for (;;) {
    if (exists(join(dir, ".git"))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}
