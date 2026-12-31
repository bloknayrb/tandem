/**
 * Which folders the launcher may start Claude Code in: the path screens shared
 * by the spawn, the launcher's routes and the drift preview.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WorkingDirectoryIgnored } from "../../shared/launcher/contract.js";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";
import { linkLeadsAway, linkLeadsAwayAsync } from "../file-io/screened-real-path.js";

/** Exported for unit testing. Resolves a cwd candidate to a canonical path,
 * rejecting UNC paths, Windows `\\?\` / `\\.\` device namespaces, relative
 * paths, and anything that does not canonicalize to a real directory.
 * Returns null on any rejection so callers can fall back to a safe default.
 *
 * This is the *permissive* half. Every cwd a spawn or a route acts on goes
 * through `resolveRouteCwd()` / `classifyRouteCwd()` below, which additionally
 * home-confine — the launcher's own `resolveCwd` included since #1822 item 4a,
 * so a hand-edited `integrations.json` no longer widens the scope. */
export function resolveSafeCwd(candidate: string): string | null {
  if (rejectedSyntactically(candidate)) return null;
  try {
    // This function IS the path validator: it canonicalizes via realpath,
    // rejects non-directories, and returns null on any failure. Callers
    // either gate the result further (resolveRouteCwd home-confines) or
    // accept advanced users' explicit integrations.json scope.
    //
    // CodeQL flags `realpathSync` and `statSync` here as js/path-injection and is right that the
    // taint reaches them — the confinement runs after, in resolveRouteCwd, not
    // before. It is accepted, per alert #82 and the async twin's #162: realpath
    // + stat + isDirectory on a syntactically pre-screened path is an existence
    // check, not a read or a write, and the routes that reach here are loopback-
    // and origin-gated. These lines carried `// lgtm[js/path-injection]` for a
    // while; that syntax is LGTM's, code scanning does not honour it, and the
    // alerts fired anyway. A comment that looks like a suppression and is not is
    // worse than none, so it is gone — the record lives in the dismissals.
    if (linkLeadsAway(candidate)) return null;
    const real = fs.realpathSync(candidate);
    const stat = fs.statSync(real);
    if (!stat.isDirectory()) return null;
    return real;
  } catch {
    return null;
  }
}

/**
 * Async twin of `resolveSafeCwd`, for callers on a hot path.
 *
 * `resolveSafeCwd` is `realpathSync` + `statSync`. That is fine for the
 * spawn path (once per launch) and wrong for anything driven by tab switching:
 * a document on a disconnected mapped drive blocks the whole event loop for the
 * SMB timeout. UNC is rejected syntactically before any I/O, but a mapped drive
 * letter looks entirely ordinary.
 *
 * The two are held equivalent by sharing BOTH pure halves — `rejectedSyntactically`
 * here and `homeConfines` in `resolveRouteCwd` — and the same realpath FLAVOUR
 * (`realpathJs` below; the native one disagrees with `realpathSync` on Windows,
 * #2400), so only sync-versus-async differs, plus an equivalence test that runs
 * one case table through both. Two resolvers
 * that could disagree about which paths are acceptable is the split-predicate
 * bug this whole area already shipped once.
 */
export async function resolveSafeCwdAsync(candidate: string): Promise<string | null> {
  if (rejectedSyntactically(candidate)) return null;
  try {
    if (await linkLeadsAwayAsync(candidate)) return null;
    const real = await realpathJs(candidate);
    const stat = await fsp.stat(real);
    if (!stat.isDirectory()) return null;
    return real;
  } catch {
    return null;
  }
}

/**
 * Node's JS realpath, without blocking the event loop (#2400).
 *
 * `fs.promises.realpath` is the NATIVE implementation, and on Windows it does
 * not return what `fs.realpathSync` returns: it expands an 8.3 short name,
 * turns a mapped drive into a UNC string and a `subst` drive into its physical
 * path. So the async resolvers used to accept, refuse and spell folders
 * differently from the sync ones the launch path uses — the split predicate
 * this pair exists to prevent. The callback form `fs.realpath(path, cb)` is the
 * same JS algorithm as `realpathSync`, so the two halves now agree by
 * construction, on the behaviour the launch path has always had.
 *
 * `fs.realpath` is read at call time, not captured at module load, so a test
 * spy on it sees every call.
 */
function realpathJs(p: string): Promise<string> {
  return new Promise((resolve, reject) => {
    fs.realpath(p, (err, real) => (err ? reject(err) : resolve(real)));
  });
}

/** Pure, I/O-free rejections shared by both resolvers: non-strings, relative
 * paths, Windows UNC (`\\server\share` and `//server/share`) and the `\\?\` /
 * `\\.\` device namespaces. Checked before any fs call so a hostile path never
 * reaches the filesystem.
 *
 * **Delegates to `rejectUnsafeWindowsPrefix` rather than re-spelling the rule.**
 * The hand-rolled copy this replaced named `\\?\`, `\\.\` and `\\` but not the
 * forward-slash forms, and `path.win32.isAbsolute("//attacker/share")` is
 * `true` — so `//attacker/share` passed the screen and reached `realpath`. That
 * made this the one #1417 site needing no precondition at all: it is reachable
 * straight from an HTTP request body via `launcher/api-routes.ts` (`body.cwd`,
 * `workingDirectory`) and from `cwd-preview.ts` at tab-switch frequency.
 *
 * The prefix check runs on **every** platform, not just win32. The old
 * `process.platform === "win32"` gate meant a Linux or macOS server accepted a
 * UNC string, stored it, and handed it back to a Windows client later — the
 * cross-platform hole `windows-path-safety.ts` exists to close. `isAbsolute`
 * stays platform-native, since that is a real portability question rather than
 * a safety one. */
function rejectedSyntactically(candidate: string): boolean {
  if (typeof candidate !== "string" || !path.isAbsolute(candidate)) return true;
  return rejectUnsafeWindowsPrefix(candidate) !== null;
}

/** Is `candidate` (already canonical) inside `homeReal`, or home itself?
 * Pure — shared by the sync and async home-confining resolvers. */
function homeConfines(homeReal: string, candidate: string): boolean {
  const rel = path.relative(homeReal, candidate);
  // Outside home (`rel` starts with `..`), or a different drive on Windows
  // (`rel` is absolute), or the empty string (home itself — allowed).
  if (rel === "") return true;
  return !(rel.startsWith("..") || path.isAbsolute(rel));
}

/** Home-confining variant of `resolveSafeCwd`. Adds: the canonical path must
 * be under `os.homedir()` (also canonicalized) so a malicious loopback page
 * can't pivot Claude into system directories via a junction/symlink the user
 * happens to have under their home tree. The launcher's spawn path uses it
 * too (#1822 item 4a), through `classifyRouteCwd`: a saved `workingDirectory`
 * outside home falls back to home with a log line and a Settings warning
 * rather than widening the scope.
 *
 * `opts.homeOverride` is a test-only seam: passing an explicit "home" lets
 * cross-platform unit tests stand up a tmpdir, treat it as $HOME, and
 * assert outside-home rejection deterministically on every platform.
 * Mirrors the `refreshExistingSkillIfStale(opts: { homeOverride? })` pattern in
 * `src/server/integrations/apply.ts`. Production callers leave it unset
 * and get `os.homedir()`. */
export function resolveRouteCwd(
  candidate: string,
  opts: { homeOverride?: string } = {},
): string | null {
  const verdict = classifyRouteCwd(candidate, opts);
  return verdict.ok ? verdict.cwd : null;
}

/**
 * `resolveRouteCwd` with the refusal's reason (#1822 item 4a), from ONE
 * resolution: `unresolvable` when `resolveSafeCwd` refuses (syntactically
 * rejected, missing, not a directory) or home itself cannot be canonicalized;
 * `outside-home` when it resolves to a directory home does not contain. The
 * reason only chooses Settings' warning text, but deriving it from a second
 * realpath would be the two-answers-must-agree shape `persistRequestedCwd`
 * documents, so it is not.
 */
export function classifyRouteCwd(
  candidate: string,
  opts: { homeOverride?: string } = {},
): { ok: true; cwd: string } | { ok: false; reason: WorkingDirectoryIgnored["reason"] } {
  const safe = resolveSafeCwd(candidate);
  if (safe === null) return { ok: false, reason: "unresolvable" };
  let homeReal: string;
  try {
    homeReal = fs.realpathSync(opts.homeOverride ?? os.homedir());
  } catch {
    return { ok: false, reason: "unresolvable" };
  }
  return homeConfines(homeReal, safe)
    ? { ok: true, cwd: safe }
    : { ok: false, reason: "outside-home" };
}

/** Async twin of `resolveRouteCwd` — see `resolveSafeCwdAsync` for why the
 * async pair exists and how the two are kept from diverging. */
export async function resolveRouteCwdAsync(
  candidate: string,
  opts: { homeOverride?: string } = {},
): Promise<string | null> {
  const safe = await resolveSafeCwdAsync(candidate);
  if (safe === null) return null;
  let homeReal: string;
  try {
    homeReal = await realpathJs(opts.homeOverride ?? os.homedir());
  } catch {
    return null;
  }
  return homeConfines(homeReal, safe) ? safe : null;
}

/**
 * Do two canonical paths name the same directory?
 *
 * Extracted from `sessionCwdMatches` so the case-fold rule has exactly one
 * home. Node's JS `realpathSync` does not case-normalize on Windows, so two
 * realpath'd strings for one directory can still differ by case — the fold is
 * load-bearing, not defensive. `platform` is injectable for the same reason it
 * is on `sessionCwdMatches`: CI's `check` runs ubuntu-only.
 */
export function samePath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}
