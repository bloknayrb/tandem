import { lstatSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, sep } from "node:path";

import {
  type ERROR_CODE_CONFIG_MALFORMED,
  type ERROR_CODE_CONFIG_MANUAL_EDIT,
  type ERROR_CODE_CONFIG_MANUAL_REMOVE,
  type ERROR_CODE_CONFIG_TOO_LARGE,
} from "../../shared/integrations/contract.js";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";

/**
 * Error thrown when a client config is refused rather than rewritten (#1801,
 * #1802).
 *
 * Modelled on the sibling {@link PathRejectedError}, and the field is `reason`
 * rather than `code` on purpose: `applyConfig` branches on Node's `err.code`
 * twice inside the same try/catch, so a `code` here would be read as an errno.
 * The `reason` IS an `ApplyItemErrorCode` — typed off the contract constants so
 * the apply route forwards it directly rather than re-deriving it through a
 * ternary that could drift — and it is what turns a generic "couldn't write the
 * settings file" into a sentence the user can act on. `message` is for the CLI
 * printers, which emit it verbatim — it may name the path and the size, but
 * never any parse detail.
 */
export class ConfigRefusalError extends Error {
  override readonly name = "ConfigRefusalError";
  constructor(
    readonly reason:
      | typeof ERROR_CODE_CONFIG_TOO_LARGE
      | typeof ERROR_CODE_CONFIG_MALFORMED
      | typeof ERROR_CODE_CONFIG_MANUAL_EDIT
      | typeof ERROR_CODE_CONFIG_MANUAL_REMOVE,
    message: string,
  ) {
    super(message);
  }
}

/** Error thrown when a target path fails realpath/symlink validation. */
export class PathRejectedError extends Error {
  override readonly name = "PathRejectedError";
  constructor(
    public readonly path: string,
    public readonly reason: "symlink" | "outside-home" | "unreadable" | "unc",
    message: string,
  ) {
    super(message);
  }
}

/**
 * A short, loggable reason for a path rejection.
 *
 * Lives beside {@link PathRejectedError} because it narrows it: every
 * `assertPathSafe` call site wants the same one-liner, and there were five
 * hand-written copies of it before this existed (three, plus two the same
 * change added). The reason is the whole point of
 * logging these at all — a rejected path and an absent one produce the same
 * "not detected" outcome, so without it the log cannot tell them apart.
 */
export function pathRejectionReason(err: unknown): string {
  if (err instanceof PathRejectedError) return err.reason;
  // Not `(err as Error).message`: every caller interpolates this straight into
  // a log line, and a non-Error throw (a bare string, a rejected promise) made
  // that line read `path rejected (undefined)` — which is worse than no line,
  // because it looks like the reason was computed and came back empty.
  return err instanceof Error ? err.message : String(err);
}

// Realpath of OS roots changes only across process restart (and tmpdir is
// stable for test fixtures). Memoize so per-integration apply loops and
// MSIX detection don't re-syscall for every call.
//
// Lifetime: process. Tandem doesn't drop privileges and never mutates HOME
// mid-process; if a future caller does either, the cache is stale and must
// be invalidated.
const DEFAULT_ROOTS_CACHE = new Map<string, string>();
function realpathCached(p: string): string {
  const cached = DEFAULT_ROOTS_CACHE.get(p);
  if (cached !== undefined) return cached;
  try {
    const r = realpathSync(p);
    DEFAULT_ROOTS_CACHE.set(p, r);
    return r;
  } catch {
    return p;
  }
}

/**
 * Verify the target directory (a) is not a symlink/junction and (b) its
 * realpath resolves under one of the allowed roots. Throws
 * `PathRejectedError` otherwise.
 *
 * Threat model: prior compromised account replaces `~/.claude.json` with a
 * symlink to `/etc/shadow`; on Windows, a junction at `~/.claude`
 * redirecting to `C:\Windows\System32\config\` could let `mkdir(...
 * recursive)` walk into a protected dir. We reject both cases before any
 * read or write. The ancestor check is the closed-set boundary — any path
 * outside the allowed roots is refused even if it's not a symlink.
 *
 * **UNC is screened first, before any syscall (#1417).** This is an exported,
 * total guard — and the very first thing it did was `existsSync(targetPath)`
 * on the raw string, which on Windows performs the SMB handshake that leaks an
 * NTLM hash. Every attacker-facing caller happened to prefix-check first, so
 * it was not exploitable through today's callers; it is exported, and "not
 * currently reachable" is not a property a guard should rely on. The check is
 * a pure string test and runs before every syscall in here.
 *
 * It uses the STRICT shared predicate, so `\\?\C:\…` is refused too — unlike
 * `src/cli/win-path-guard.ts`, which permits that prefix because containment
 * under its scan root confines it. Deliberate: this function's allowed-roots
 * test compares against `realpath`'d roots, and an extended-length spelling
 * would not match them, so admitting the prefix would produce a confusing
 * "outside-home" rejection one step later rather than a clear one here. The
 * visible consequence is in `detectTargets`, which passes `%LOCALAPPDATA%`
 * through this guard: an extended-length value there disables MSIX detection,
 * which is why that call site logs rather than returning empty in silence.
 *
 * **Known trade-off: enterprise folder redirection.** A machine whose
 * `%APPDATA%` / `%USERPROFILE%` is redirected to a UNC share now has its
 * Claude Desktop config refused here, where before it was written. That is
 * deliberate — Tandem already refuses to *open a document* from a UNC path
 * (`validate_open_candidate` in `src-tauri/src/open_candidate.rs`, before any filesystem
 * call), so a profile whose documents live on the share already cannot use the
 * primary surface, and config writes were the inconsistent hold-out.
 *
 * **That argument covers `%USERPROFILE%` redirection and NOT roaming-`%APPDATA%`-
 * only redirection**, which is the more common enterprise shape: it leaves
 * documents on a local drive, so such a profile loses Claude Desktop config
 * writes and nothing else. There the cost is real rather than already-paid.
 * `detectionRefusal` exists so callers can at least say *why* instead of
 * reporting it as "no Claude installed".
 *
 * Residual TOCTOU: the lstat-then-write window admits a same-uid attacker
 * who swaps a regular file for a symlink between check and write. Node's
 * `fs` doesn't expose `O_NOFOLLOW` / `openat`-style per-component
 * traversal, so the window is unavoidable without native bindings. The
 * realpath check shrinks the practical attack but doesn't close it. On
 * Windows `O_CREAT | O_EXCL` is no substitute: it creates the TARGET of a
 * dangling symlink (measured 2026-10-06, #2144), so the CLI uninstall scrub's
 * `rewriteJson` carries the same window.
 *
 * Defaults to `[homedir(), tmpdir()]`. Callers may nominate alternate
 * roots (e.g., test fixtures that operate inside a specific tmpdir).
 */
export function assertPathSafe(targetPath: string, opts: { allowedRoots?: string[] } = {}): void {
  const unsafePrefix = rejectUnsafeWindowsPrefix(targetPath);
  if (unsafePrefix !== null) {
    throw new PathRejectedError(targetPath, "unc", unsafePrefix);
  }
  const allowedRoots = (opts.allowedRoots ?? [homedir(), tmpdir()]).map(realpathCached);

  let cursor = targetPath;
  let existing: string | null = null;
  while (true) {
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(cursor);
    } catch {
      st = undefined;
    }
    if (st) {
      if (st.isSymbolicLink()) {
        throw new PathRejectedError(
          targetPath,
          "symlink",
          `Refusing to operate on symlinked path: ${cursor}`,
        );
      }
      existing = cursor;
      break;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break; // reached filesystem root
    cursor = parent;
  }

  const resolved = existing ? realpathSync(existing) : targetPath;
  const ok = allowedRoots.some((root) => {
    if (resolved === root) return true;
    const normRoot = root.endsWith(sep) ? root : `${root}${sep}`;
    return resolved.startsWith(normRoot);
  });
  if (!ok) {
    throw new PathRejectedError(
      targetPath,
      "outside-home",
      `Refusing path outside allowed roots: realpath=${resolved}`,
    );
  }
}
