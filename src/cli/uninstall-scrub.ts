/**
 * Tandem `--uninstall-scrub` subcommand.
 *
 * **Invoked by hand, on every platform** — run it *before* deleting the app /
 * `npm uninstall -g` (see docs/data-locations.md). Nothing invokes it
 * automatically: the Tauri NSIS uninstall hook runs
 * `"$INSTDIR\${MAINBINARYNAME}.exe" --uninstall-scrub`, which is the DESKTOP
 * binary and reaches the Rust `src-tauri/src/uninstall_scrub.rs`, not this
 * file. **Neither scrub is a superset of the other**: the Rust one alone
 * removes the start-at-login registration, and this one alone removes the MCP
 * config entries and the bundled skill — which the desktop bundle cannot reach
 * because the npm CLI is not among the Tauri `resources`. The Rust one also
 * deletes `cowork-meta.json`, which is app data and so stays out of this
 * scrub's reach (below). They overlap on the Cowork firewall rules and on
 * Cowork plugin entries under both of Claude Desktop's session roots,
 * `%LOCALAPPDATA%\Packages\<claude-package>\…` and `%APPDATA%\Claude\…`
 * (#2136), and on sweeping the temp files a crashed Cowork write leaves there
 * (#2144). Both are idempotent. So a Windows user who only uninstalls the
 * desktop app keeps their `mcpServers.tandem` entries until they run this by
 * hand.
 *
 * **`%APPDATA%` is read from the environment here, while the Rust scan reads
 * the Known Folder** (`dirs::config_dir()`), which ignores a modified env var.
 * ADR-044 accepted that divergence for detection, where it only costs an
 * "undetected"; here it costs entries left behind, because the desktop wrote
 * where the Known Folder points. So the CLI covers that root only when the env
 * var and the Known Folder agree, the default. The value is screened for UNC
 * before any syscall, and a `%APPDATA%` outside the user folder is skipped with
 * a warning; the desktop uninstall covers that case unless the Known Folder is
 * itself redirected to a share, which neither scrub will touch.
 *
 * Removes every reference Tandem wrote into other programs' config:
 *   - Cowork workspaces (Windows): `installed_plugins.json`
 *     (`mcpServers.tandem`), `known_marketplaces.json`
 *     (`marketplaces.tandem`), `cowork_settings.json` (`tandem@tandem` in
 *     `enabledPlugins`), plus the `.tandem-tmp-*` / `.tandem-scrub-tmp-*`
 *     copies a write killed mid-way leaves beside them
 *   - MCP configs (all platforms): `mcpServers.tandem` /
 *     `mcpServers["tandem-channel"]` from `~/.claude.json` and every
 *     detected Claude Desktop config (incl. Windows MSIX, under the wider
 *     removal set of package names: `detectRemovalTargets`)
 *   - The bundled skill dir `~/.claude/skills/tandem/` (only when it
 *     contains nothing Tandem didn't install)
 *   - `Tandem Cowork*` Windows Firewall rules via `netsh`
 *
 * Deliberately does NOT touch app data (sessions, annotations, doc-backups,
 * keychain) — the scrub removes references to a binary about to disappear;
 * user data stays unless the user deletes it (docs/data-locations.md).
 *
 * The signed-binary / binary-planting rationale belongs to the Rust scrub: a
 * user types this one, so it has whatever trust their `tandem` on PATH has.
 *
 * **Failure policy:** logs every error, exits 0 on clean-or-not-installed,
 * non-zero only on unrecoverable I/O failures. Nothing consumes that exit code
 * but the user's shell. Each step is isolated: a failure in one never skips
 * the rest.
 *
 * **Token safety:** this scrub READS JSON to find Tandem entries but the
 * removed-entry contents (including the auth token) are NEVER logged, and
 * parse-error detail is never interpolated into log lines (V8 SyntaxError
 * messages embed source snippets; these files hold bearer tokens).
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { type Dirent, constants as fsConstants, promises as fsPromises } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  assertPathSafe,
  CLAUDE_PACKAGE_PREFIXES,
  clientConfigHomeOverride,
  type DetectedTarget,
  detectRemovalTargets,
  isClaudePackageName,
  pathRejectionReason,
  removeConfigEntries,
} from "../server/integrations/apply.js";
import { leftInPlaceLines } from "../server/integrations/opencode-config.js";
import { scrubOpencodePlugin } from "../server/integrations/opencode-plugin-file.js";
import { isOtherClient, removeOtherClientEntry } from "../server/integrations/other-clients.js";
import { systemBin } from "../server/platform.js";
import { assertSafeWorkspacePath } from "./win-path-guard.js";

const execFileAsync = promisify(execFile);

const TANDEM_PLUGIN_ID = "tandem";
const TANDEM_ENABLED_KEY = "tandem@tandem";
const FIREWALL_ALLOW_RULE = "Tandem Cowork";
const FIREWALL_DENY_RULE = "Tandem Cowork \u2014 Deny (elevation refused)";

type ScrubLogger = {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
  /** How many `warn` lines have been emitted. The summary line reports this
   *  because a scrub that refused every path it was asked to clean otherwise
   *  prints `0 failure(s)` and reads as a clean run — the refusals are
   *  deliberate skips, not I/O failures, so they must not touch the exit code
   *  (NSIS records it) but they must not be invisible either. */
  warnings: () => number;
  close: () => Promise<void>;
};

/**
 * `%LOCALAPPDATA%` or `%APPDATA%`, or `undefined` if it is unset or not a safe
 * local path.
 *
 * **Screened at the source, because every path in this file that touches
 * either variable is a `path.join` off this value (#1417).** (`removeSkillDir`
 * and `removeAutostartEntry` build home-derived paths that never touch them.)
 * `logDir`, `packagesDir`, both sessions roots, the workspace dirs and the VM
 * dirs all inherit whatever it holds, and the first thing each does is
 * `mkdir` / `readdir` / `lstat`. A UNC value therefore leaks a credential hash
 * from every one of them. The value is process environment, which whoever
 * launched this command controls, and it flows straight into those syscalls.
 * Guarding the reads of the variables beats guarding each derived directory,
 * and `assertSafeWorkspacePath` only ever saw the deepest path, long after the
 * damage.
 *
 * **Uses `assertPathSafe` rather than a bare prefix test**, matching what
 * `detectTargets` already does to `%LOCALAPPDATA%` in `apply.ts`. A prefix
 * test alone would leave the name and the caller's log line ("not a safe local
 * path") promising more than they deliver: `LOCALAPPDATA=C:\Users\Public\x`, or
 * a symlinked one, passes a UNC check and still gets scrubbed. `assertPathSafe`
 * adds the symlink rejection and home containment, and since #1417 its own
 * first statement is the UNC test, ahead of the `realpathSync` it also runs.
 */
function usableEnvDir(name: "LOCALAPPDATA" | "APPDATA", logger: ScrubLogger): string | undefined {
  const value = process.env[name];
  if (!value) return undefined;
  try {
    assertPathSafe(value, { allowedRoots: [homedir()] });
    return value;
  } catch (err) {
    // Never silent: this returns the same `undefined` as "unset", and the two
    // mean very different things to whoever is reading an uninstall log.
    const reason = pathRejectionReason(err);
    logger.warn(`%${name}% rejected (${reason}) — skipping`);
    return undefined;
  }
}

/** Wrap a line-writer as a {@link ScrubLogger}, counting `warn` lines. */
function makeScrubLogger(
  write: (level: string, msg: string) => void,
  close: () => Promise<void>,
): ScrubLogger {
  let warnCount = 0;
  return {
    info: (m) => write("info", m),
    warn: (m) => {
      warnCount++;
      write("warn", m);
    },
    error: (m) => write("error", m),
    warnings: () => warnCount,
    close,
  };
}

async function openLogger(): Promise<ScrubLogger> {
  // Stderr sink first, so it can carry the reason `%LOCALAPPDATA%` was refused.
  // Passing no logger here dropped that reason entirely — and this is the one
  // branch where it matters most: if the rejection is what stopped the log
  // file from existing, stderr is the only surface left and "no log, no
  // reason" is the whole failure report. (NSIS does not run this file — see
  // the header — so that stderr is the terminal of whoever ran it by hand.)
  const stderrWrite = (level: string, msg: string): void => {
    process.stderr.write(`[tandem uninstall-scrub ${level}] ${msg}\n`);
  };
  const stderrLogger = makeScrubLogger(stderrWrite, async () => {});

  const localAppData = usableEnvDir("LOCALAPPDATA", stderrLogger);
  if (!localAppData) return stderrLogger;

  // A refusal returns the stderr logger, as a refused `%LOCALAPPDATA%` does,
  // which also keeps the refusal's warn in `warnings()` (#2163).
  const stream = await openUninstallLog(localAppData, stderrLogger);
  if (!stream) return stderrLogger;

  const write = (level: string, msg: string): void => {
    const line = `[${new Date().toISOString()}] [${level}] ${msg}\n`;
    process.stderr.write(line);
    stream.write(line).catch(() => {});
  };

  return makeScrubLogger(write, async () => {
    await stream.close().catch(() => {});
  });
}

/**
 * Is this a real directory we may descend into — i.e. not a reparse point?
 *
 * The scan walks nine levels down from `%LOCALAPPDATA%` (five from
 * `%APPDATA%`), down to each `cowork_plugins`, before {@link assertSafeWorkspacePath} gets a say, and
 * `readdir`/`stat` **follow** junctions. A junction planted at any of those
 * levels pointing at `\\attacker\share` therefore made the syscall — and
 * leaked an NTLM handshake — before the guard at the bottom ever ran (#1417).
 * `lstat` does not follow, so checking a level *before* reading it is what
 * shuts that level. The string screens in `usableEnvDir` cannot help, because
 * the hostile part of the path is on disk rather than in the env var.
 *
 * **`lstat` declines to follow only the FINAL component** — measured on
 * Windows, not assumed. So callers must screen every level rather than the leaf
 * of a multi-component join: an `lstat` of
 * `Packages/Claude_x/LocalCache/Roaming/Claude/sessions` happily traverses, and
 * therefore follows, the four middle components. {@link descendNoFollow}
 * applies this per component; do not call this directly on a path built from
 * more than one `path.join` segment.
 *
 * Fail-closed, and logs its own reason. **Absent is `info`, any other failure is
 * `warn`**: a permission-denied or locked folder leaves Tandem's entries in place,
 * and logging it at `info` like a missing one made that run's summary read
 * `0 warning(s)`. `quietIfAbsent` is for the per-vm `cowork_plugins` check, where
 * most siblings have none and the caller reports one count instead.
 */
async function isSafeDirectory(
  dir: string,
  logger: ScrubLogger,
  { quietIfAbsent = false }: { quietIfAbsent?: boolean } = {},
): Promise<boolean> {
  try {
    const stat = await fsPromises.lstat(dir);
    if (stat.isSymbolicLink()) {
      logger.warn(`refusing to descend into reparse point: ${dir}`);
      return false;
    }
    if (!stat.isDirectory()) {
      // Not a refusal and not an error — but returning a bare `false` for it
      // made "there is a file where a directory should be" indistinguishable
      // from "a junction was refused" in the uninstall log, which is the log a
      // human reads when the scrub left something behind.
      logger.info(`not a directory, skipping: ${dir}`);
      return false;
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      if (!quietIfAbsent) logger.info(`not present: ${dir}`);
    } else {
      logger.warn(`cannot read ${dir}: ${(err as Error).message}`);
    }
    return false;
  }
}

/**
 * Walk `root` down through `segments`, refusing at the first reparse point.
 *
 * Exists because `lstat` declines to follow only the *last* component: building
 * the whole path with `path.join` and screening the result checks one level and
 * silently traverses the rest (#1417). Returns the assembled path, or null when
 * some level refused (already logged).
 */
async function descendNoFollow(
  root: string,
  segments: readonly string[],
  logger: ScrubLogger,
): Promise<string | null> {
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    if (!(await isSafeDirectory(current, logger))) return null;
  }
  return current;
}

/**
 * `readdir`, but refuses to descend through a reparse point (#1417).
 *
 * Returns an empty array on refusal — every caller treats "cannot descend" and
 * "nothing here" identically (the loop simply does not run), and the reason has
 * already been logged by {@link isSafeDirectory}.
 */
async function readdirNoFollow(dir: string, logger: ScrubLogger): Promise<string[]> {
  if (!(await isSafeDirectory(dir, logger))) return [];
  try {
    return await fsPromises.readdir(dir);
  } catch (err) {
    // The `lstat` just said this is a real directory, so a failure to list it
    // is never plain absence; anything under it stays unscrubbed.
    logger.warn(`cannot read ${dir}: ${(err as Error).message}`);
    return [];
  }
}

/**
 * Below `%LOCALAPPDATA%`; the MSIX package dirs live in it. This and the two
 * segment lists below, with `isClaudePackageName` in `apply.ts`, are the TS
 * twin of `roots_under` and `is_claude_package_name` in
 * `src-tauri/src/cowork_workspace_scan.rs`; drift between them is what #2136
 * was, and `tests/build/cowork-scan-alignment.test.ts` fails on it.
 */
export const MSIX_PACKAGES_DIR = "Packages";

/** Below `%LOCALAPPDATA%\Packages\<claude-package>`. */
export const MSIX_SESSIONS_SEGMENTS = [
  "LocalCache",
  "Roaming",
  "Claude",
  "local-agent-mode-sessions",
] as const;

/** Below `%APPDATA%`. */
export const ROAMING_SESSIONS_SEGMENTS = ["Claude", "local-agent-mode-sessions"] as const;

type SessionsRoot = {
  /** As assembled by the no-follow descent; what gets `readdir`'d. */
  path: string;
  /** Its realpath: the containment base for every workspace found under it. */
  real: string;
};

/**
 * Every Claude Desktop sessions root on this machine, each one reached
 * component by component with {@link descendNoFollow}.
 *
 * Two layouts, mirroring `roots_under` in the Rust scan:
 *  - MSIX: `%LOCALAPPDATA%\Packages\<claude-package>\LocalCache\Roaming\Claude\
 *    local-agent-mode-sessions`, one per matching package.
 *  - Direct install: `%APPDATA%\Claude\local-agent-mode-sessions`.
 *
 * **Neither layout's absence ends the scan of the other.** An early return when
 * no package matched is what kept this scrub from ever looking at `%APPDATA%`
 * (#2136).
 *
 * A root's state is read only from what the descent returned, never from a
 * separate `exists`/`stat` of the assembled path, which would follow a junction
 * at any middle component. `null` from the descent means absent OR refused, and
 * the descent has already logged which, so the lines here never claim absence.
 */
async function coworkSessionsRoots(logger: ScrubLogger): Promise<SessionsRoot[]> {
  const localAppData = usableEnvDir("LOCALAPPDATA", logger);
  const appData = usableEnvDir("APPDATA", logger);

  const packagesDir = localAppData ? path.join(localAppData, MSIX_PACKAGES_DIR) : undefined;
  logger.info(
    "checking Cowork sessions under " +
      (packagesDir
        ? path.join(packagesDir, `{${CLAUDE_PACKAGE_PREFIXES.join("*,")}*}`)
        : "(%LOCALAPPDATA% unusable — skipped)") +
      " and " +
      (appData
        ? path.join(appData, ROAMING_SESSIONS_SEGMENTS[0])
        : "(%APPDATA% unusable — skipped)"),
  );

  const candidates: { base: string; segments: readonly string[] }[] = [];
  if (packagesDir) {
    const packages = (await readdirNoFollow(packagesDir, logger)).filter(isClaudePackageName);
    if (packages.length === 0) {
      logger.info(
        `no Claude package directory read under ${packagesDir} (see the line above if it was refused)`,
      );
    }
    for (const pkg of packages) {
      // Every component, not the join. The package dir, `LocalCache`,
      // `Roaming` and `Claude` are all user-writable, all inside the tree the
      // reachable instance of #1417 lived in, and one `lstat` of the assembled
      // path would follow a junction at any of them.
      candidates.push({ base: packagesDir, segments: [pkg, ...MSIX_SESSIONS_SEGMENTS] });
    }
  }
  if (appData) {
    candidates.push({ base: appData, segments: ROAMING_SESSIONS_SEGMENTS });
  }

  const roots: SessionsRoot[] = [];
  for (const { base, segments } of candidates) {
    const sessionsRoot = await descendNoFollow(base, segments, logger);
    if (sessionsRoot === null) {
      logger.info(
        `no usable sessions root at ${path.join(base, ...segments)} (see the line above)`,
      );
      continue;
    }
    // Safe to resolve now: every level was lstat'd no-follow on the way down.
    // No fallback to the unresolved path, which Rust's scan skips too: an
    // unresolved base (8.3 short names, say) would reject every resolved
    // workspace under it as "outside the scan root".
    let real: string;
    try {
      real = await fsPromises.realpath(sessionsRoot);
    } catch (err) {
      logger.warn(`cannot resolve ${sessionsRoot}: ${(err as Error).message} — skipping`);
      continue;
    }
    logger.info(`scanning ${sessionsRoot}`);
    roots.push({ path: sessionsRoot, real });
  }
  return roots;
}

/**
 * Find all Cowork workspace directories: `<sessions-root>\<ws-id>\<vm-id>\`
 * under every root {@link coworkSessionsRoots} returns.
 *
 * **A vm dir counts only when its `cowork_plugins` is a real directory**, the
 * only place any Tandem version wrote the three plugin files. That is the
 * marker branch of the Rust `workspace_shape_ok`, without its UUID branch: a
 * removal pass must be at least as wide as every place Tandem wrote, and on a
 * past enabler's machine `skills-plugin\<uuid>\cowork_plugins` holds Tandem
 * entries a UUID filter would skip.
 *
 * **Order is load-bearing.** The vm dir is screened, then its `cowork_plugins`,
 * then the path guard. Rust checks shape first with `is_dir()`, which follows
 * junctions, and copying that order would `lstat` through a junction planted
 * as the vm dir. Screening `cowork_plugins` itself is what stops
 * {@link rewriteJson} reading through a junction planted there. That screen
 * runs at scan time, and the whole scan finishes before any rewrite, so
 * {@link scrubCoworkWorkspace} re-screens each workspace before it touches it,
 * and {@link screenPluginFile} re-screens `cowork_plugins` and the files (#2144).
 *
 * Each candidate is validated by the 5-step Windows path guard, contained
 * under its own sessions root's realpath, so callers receive only safe,
 * realpath'd, de-duplicated paths, each with that root for the re-screen.
 * Returns an empty array when nothing is found (e.g. Cowork not installed).
 */
export async function findCoworkWorkspaces(logger: ScrubLogger): Promise<CoworkWorkspace[]> {
  const roots = await coworkSessionsRoots(logger);

  const workspaces = new Map<string, CoworkWorkspace>();
  let withoutPlugins = 0;
  for (const root of roots) {
    for (const ws of await readdirNoFollow(root.path, logger)) {
      const wsPath = path.join(root.path, ws);

      for (const vm of await readdirNoFollow(wsPath, logger)) {
        const vmPath = path.join(wsPath, vm);
        // Same no-follow rule as the descent, one level deeper: `stat` here
        // would follow a junction planted as the vm dir itself.
        if (!(await isSafeDirectory(vmPath, logger))) continue;
        const marker = path.join(vmPath, "cowork_plugins");
        if (!(await isSafeDirectory(marker, logger, { quietIfAbsent: true }))) {
          withoutPlugins++;
          continue;
        }

        const safePath = await assertSafeWorkspacePath(vmPath, root.real, logger);
        if (safePath !== null && !workspaces.has(safePath)) {
          workspaces.set(safePath, { path: safePath, realRoot: root.real });
        }
      }
    }
  }

  if (withoutPlugins > 0) {
    logger.info(`skipped ${withoutPlugins} dir(s) with no usable cowork_plugins folder`);
  }
  logger.info(`found ${workspaces.size} workspace(s) in ${roots.length} sessions root(s)`);
  return [...workspaces.values()];
}

/** A workspace the scan validated, and the realpath of the root it sits under. */
export type CoworkWorkspace = {
  /** The realpath'd vm dir. */
  path: string;
  /** Its sessions root's realpath: the containment base for the re-screen. */
  realRoot: string;
};

/**
 * libuv's raw open flag for an exclusive-share open (`UV_FS_O_EXLOCK`): on
 * Windows the lockfile is opened with share mode 0, so no other handle — Rust's
 * included — can open it while this one is held. It is public libuv API
 * (`include/uv/win.h`, documented in libuv's `fs.rst` as supported on macOS and
 * Windows), but **Node does not export it in `fs.constants`** (measured on Node
 * v24.2.0), so it is spelled as the literal. The Rust interop tests in
 * `src-tauri/src/cowork_atomic_json.rs` are the only thing that checks Node's
 * libuv still honours it; one that stopped would turn this lock into one that
 * excludes nothing.
 */
const UV_FS_O_EXLOCK = 0x10000000;

/** Mirrors `BACKOFF_DELAYS_MS` / `LOCK_BUDGET` in `cowork_atomic_json.rs`. */
const LOCK_BACKOFF_MS = [200, 500, 1_500, 5_000] as const;
const LOCK_BUDGET_MS = 30_000;

export interface RewriteJsonOptions {
  /** Injectable for tests; defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
}

/** This scrub's temp prefix; `CLI_SCRUB_TEMP_PREFIX` in `cowork_atomic_json.rs`
 *  matches it, pinned equal by `tests/build/cowork-scan-alignment.test.ts`. */
export const SCRUB_TEMP_PREFIX = ".tandem-scrub-tmp-";

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The three Cowork registry files, in the order every holder of more than one
 * lock takes them: the same list and order as `PLUGIN_FILES` in
 * `src-tauri/src/cowork_atomic_json.rs`, pinned equal by
 * `tests/build/cowork-scan-alignment.test.ts`. One shared order lets two
 * concurrent sweeps wait for each other instead of each holding one lock and
 * timing out on the other.
 */
export const PLUGIN_FILES = [
  "installed_plugins.json",
  "known_marketplaces.json",
  "cowork_settings.json",
] as const;

type ScreenResult = "absent" | "ok" | "refused";

/**
 * Look at a registry file, lockfile or the uninstall log, and at the folder
 * holding it (`cowork_plugins`, or `tandem\Logs`), without following either
 * (#2144, #2163).
 *
 * `readFile` and `open` follow a link at the path, and `open` with `O_CREAT`
 * creates the target of a dangling one. A junction needs no privilege and can
 * sit at a FILE's name. The folder is screened again because the scan's check
 * of it can be stale by the time a later workspace is rewritten, and because
 * an `lstat` of the file traverses, so follows, the folder.
 *
 * ENOENT at either level is `absent`; a link, a non-folder parent, a
 * non-regular file or any other `lstat` error is `refused` and warned, path
 * only. **Residual:** Node has no no-follow open on Windows (`O_NOFOLLOW` is
 * undefined there, and `O_EXCL` creates through a dangling link too), so a link
 * swapped in between this `lstat` and the open is followed. The Rust writer
 * closes that window with `FILE_FLAG_OPEN_REPARSE_POINT`; this one cannot.
 */
async function screenPluginFile(filePath: string, logger: ScrubLogger): Promise<ScreenResult> {
  const dir = path.dirname(filePath);
  for (const [target, wantDirectory] of [
    [dir, true],
    [filePath, false],
  ] as const) {
    try {
      const stat = await fsPromises.lstat(target);
      if (stat.isSymbolicLink()) {
        logger.warn(`refusing to follow a reparse point: ${target}`);
        return "refused";
      }
      if (wantDirectory ? !stat.isDirectory() : !stat.isFile()) {
        logger.warn(`not a ${wantDirectory ? "folder" : "regular file"}, skipping: ${target}`);
        return "refused";
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      logger.warn(`cannot inspect ${target}: ${(err as Error).message}`);
      return "refused";
    }
  }
  return "ok";
}

/**
 * Open `%LOCALAPPDATA%\tandem\Logs\uninstall.log` for append, refusing a link
 * at any level below `localAppData` (#2163). Exported for tests.
 *
 * `localAppData` itself was screened by `usableEnvDir`. `tandem` and `Logs` are
 * each `lstat`ed and screened by {@link isSafeDirectory}; a missing level is
 * created one at a time, non-recursively, under a parent this loop already
 * verified (a `mkdir` of an existing name, link or not, is EEXIST and never
 * traverses it). The leaf goes through {@link screenPluginFile}: absent is
 * created, a regular file is appended to, anything else is refused. Every
 * refusal is warned through `logger`, path only, and returns `null`.
 *
 * The open adds `O_NOFOLLOW` where the platform defines it (POSIX), as
 * defence in depth over the screen for a link swapped in after it. **Residual,
 * the same as {@link screenPluginFile}'s:** Node has no no-follow open on
 * Windows, and `O_EXCL` creates through a dangling link there, so that swap
 * window stays open on Windows. The mode equals the old `"a"`.
 */
export async function openUninstallLog(
  localAppData: string,
  logger: ScrubLogger,
): Promise<FileHandle | null> {
  let dir = localAppData;
  for (const segment of ["tandem", "Logs"]) {
    dir = path.join(dir, segment);
    const missing = await fsPromises.lstat(dir).then(
      () => false,
      (err) => (err as NodeJS.ErrnoException).code === "ENOENT",
    );
    if (missing) await fsPromises.mkdir(dir).catch(() => {});
    if (!(await isSafeDirectory(dir, logger))) return null;
  }
  const logPath = path.join(dir, "uninstall.log");
  if ((await screenPluginFile(logPath, logger)) === "refused") return null;
  // POSIX only: undefined on Windows (see `reload-family.ts` for the precedent).
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  try {
    return await fsPromises.open(
      logPath,
      fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | noFollow,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      logger.warn(`refusing to follow a reparse point: ${logPath}`);
    } else {
      logger.warn(`cannot open ${logPath}: ${(err as Error).message}`);
    }
    return null;
  }
}

/** Read and parse `filePath` as a JSON object. `null` means "skip": absent
 * (silently), refused by {@link screenPluginFile}, unreadable, malformed or
 * not an object (each warned, path only). */
async function readJsonObject(
  filePath: string,
  logger: ScrubLogger,
): Promise<Record<string, unknown> | null> {
  if ((await screenPluginFile(filePath, logger)) !== "ok") {
    return null;
  }

  let content: string;
  try {
    content = await fsPromises.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    logger.warn(`cannot read ${filePath}: ${(err as Error).message}`);
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    // Path only, never the parse error — V8 SyntaxError messages embed a
    // source snippet, and these files can hold bearer tokens that would
    // land in uninstall.log.
    logger.warn(`invalid JSON in ${filePath} — skipping`);
    return null;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    logger.warn(`${filePath} is not a JSON object — skipping`);
    return null;
  }
  return parsed as Record<string, unknown>;
}

/**
 * Take the cross-language Cowork lock on `filePath`'s sibling lockfile.
 *
 * Resolves the held handle, or `null` when the directory vanished (`ENOENT`)
 * or {@link screenPluginFile} refused the lockfile or its folder (already warned:
 * a refusal is a warning, not a failure). `EBUSY` — Rust holding the lockfile
 * open — is retried on Rust's own backoff schedule; past the budget, or on any
 * other error, this THROWS, so the caller never writes without the lock.
 */
async function acquireCoworkLock(
  filePath: string,
  sleep: (ms: number) => Promise<void>,
  logger: ScrubLogger,
): Promise<FileHandle | null> {
  // Byte-identical to Rust's `format!(".{file_name}.tandem-lock")`. Renaming
  // it on either side silently removes the exclusion.
  const lockPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.tandem-lock`);
  let slept = 0;
  for (let attempt = 0; ; attempt++) {
    // Before every attempt, not once: the open below follows a link and, with
    // `O_CREAT`, creates through a dangling one (#2144).
    if ((await screenPluginFile(lockPath, logger)) === "refused") {
      return null;
    }
    try {
      return await fsPromises.open(
        lockPath,
        fsConstants.O_RDWR | fsConstants.O_CREAT | UV_FS_O_EXLOCK,
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return null;
      if (code !== "EBUSY" || slept >= LOCK_BUDGET_MS) {
        throw new Error(`cannot lock ${filePath} — skipped`);
      }
      const delay = LOCK_BACKOFF_MS[Math.min(attempt, LOCK_BACKOFF_MS.length - 1)];
      await sleep(delay);
      slept += delay;
    }
  }
}

/**
 * Atomically rewrite a Cowork JSON file, invoking `mutate` on the parsed object,
 * under the same lock every Rust writer of these files takes (#1600).
 *
 * **Windows-only**, by its only caller (`runUninstallScrub`'s `if (isWindows)`),
 * which is why the share-mode lock below needs no platform branch.
 *
 * **The cross-language lock contract.** Rust's `with_locked_json`
 * (`src-tauri/src/cowork_atomic_json.rs`) takes an fs2 `LockFileEx` lock on the
 * sibling `.<file>.tandem-lock`, holding the lockfile open for the whole
 * read-modify-write. Node has no `LockFileEx`, and a marker file or `O_EXCL`
 * lock would not interoperate with it. What does: opening that same sibling
 * with libuv's `UV_FS_O_EXLOCK` (share mode 0). While Rust holds its handle this
 * open fails with `EBUSY`; while this handle is held, Rust's open fails with
 * sharing violation 32, which `with_locked_json` retries as contention.
 *
 * **Version skew bounds that second half.** Only a desktop build that contains
 * #1600 retries on 32. An older one (v0.25.0 and earlier) opens the lockfile
 * once, outside its backoff loop, so while this handle is held its write fails
 * at once instead of waiting. The npm CLI and the desktop app update separately,
 * and this scrub does not check the desktop version. Against such a build a
 * Cowork install racing the scrub can end in a partial registration, reported as
 * a failed write rather than a silent lost update. The residual is recorded
 * next to #1599 in `docs/security.md`.
 *
 * Shape:
 * 1. An unlocked pre-check that creates nothing — no lockfile, no new warning —
 *    in a workspace with no Tandem entry. Race-safe: an entry Rust adds after it
 *    is an install-after-scrub, not a lost update.
 * 2. The lock (see `acquireCoworkLock`). A lock failure throws into the
 *    caller's per-workspace catch, which logs and counts it.
 * 3. Under the lock: re-read, re-parse, re-`mutate`, write a tmp file, rename.
 *    The lockfile is left in place, as Rust leaves it.
 *
 * Neither the data file nor the lockfile is followed if it is a link, and
 * neither is `cowork_plugins` (#2144); see {@link screenPluginFile} for the
 * window Node cannot close.
 *
 * Precondition: `filePath`'s workspace has already been validated by the path
 * guard.
 *
 * Returns true if the mutation changed something and was written, false if
 * the file was absent or unchanged.
 */
export async function rewriteJson(
  filePath: string,
  mutate: (obj: Record<string, unknown>) => boolean,
  logger: ScrubLogger,
  opts: RewriteJsonOptions = {},
): Promise<boolean> {
  const sleep = opts.sleep ?? realSleep;

  const preview = await readJsonObject(filePath, logger);
  if (preview === null || !mutate(preview)) {
    return false;
  }

  const lock = await acquireCoworkLock(filePath, sleep, logger);
  if (lock === null) {
    return false;
  }

  try {
    // Re-read under the lock: the pre-check's copy may predate a Rust write,
    // and writing it back would be exactly the lost update this lock prevents.
    const parsed = await readJsonObject(filePath, logger);
    if (parsed === null || !mutate(parsed)) {
      return false;
    }

    const dir = path.dirname(filePath);
    // randomUUID, not Math.random: same path-prediction rationale as
    // apply.ts#atomicWrite — these files can hold bearer tokens. It is also
    // the only reason this `writeFile`, which follows a link at the name, is
    // safe: nobody can plant a link at a name they cannot predict.
    const tmpPath = path.join(dir, `${SCRUB_TEMP_PREFIX}${randomUUID()}`);

    try {
      await fsPromises.writeFile(tmpPath, JSON.stringify(parsed, null, 2), "utf8");
      await fsPromises.rename(tmpPath, filePath);
    } catch (err) {
      await fsPromises.unlink(tmpPath).catch(() => {});
      throw err;
    }
    return true;
  } finally {
    await lock.close();
  }
}

/** The desktop writer's temp (`temp_name` in `cowork_atomic_json.rs`). */
const DESKTOP_TEMP_NAME = /^\.tandem-tmp-[0-9a-f]+-[0-9a-f]+-[0-9a-f]+$/;
/**
 * What follows {@link SCRUB_TEMP_PREFIX} in this scrub's temp: a `randomUUID()`
 * since v0.14.0, or, in v0.8.0–v0.13.x, `Math.random().toString(36).slice(2, 10)`
 * (one to eight base-36 characters). A removal pass must match every shape any
 * version wrote.
 */
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const LEGACY_SUFFIX = /^[0-9a-z]{1,8}$/;

/**
 * Is `name` a temp file one of the two Cowork writers leaves when it dies
 * between writing and renaming? Anchored to the exact shapes, because the
 * match is what keeps the sweep off every other file in Claude's folder, the
 * same boundary `reaper.ts` and `sweepStaleSetupTemps` draw. The twin of
 * `is_orphaned_temp_name` in `cowork_atomic_json.rs`. `.tandem-meta-tmp-*` is
 * deliberately not matched: it lives in Tandem's app data and holds no token.
 */
export function isOrphanedTempName(name: string): boolean {
  if (name.startsWith(SCRUB_TEMP_PREFIX)) {
    const suffix = name.slice(SCRUB_TEMP_PREFIX.length);
    return UUID.test(suffix) || LEGACY_SUFFIX.test(suffix);
  }
  return DESKTOP_TEMP_NAME.test(name);
}

/**
 * A temp younger than this is left alone. Every current writer creates and
 * renames its temp while holding that file's lock, and the sweep holds all
 * three, so for them no age is needed. npm CLIs v0.8.0–v0.25.x wrote theirs
 * with no lock; a live temp lives milliseconds, so a minute outlasts it. Mirrors
 * `ORPHAN_MIN_AGE` in `cowork_atomic_json.rs`.
 */
export const ORPHAN_MIN_AGE_MS = 60_000;

export interface SweepOptions extends RewriteJsonOptions {
  /** Injectable for tests. */
  now?: () => number;
  minAgeMs?: number;
}

export type SweepOutcome = {
  /** Orphaned temp files deleted. */
  removed: number;
  /**
   * Orphan-named entries left in place: not a regular file, too new, or one
   * that could not be inspected or removed (each of those is warned by path).
   */
  left: number;
};

/**
 * Delete orphaned temp files from one workspace's `cowork_plugins`, holding
 * all three registry locks while it does (#2144).
 *
 * A desktop install or token-apply temp holds the whole `installed_plugins.json`,
 * auth token included; an uninstall temp, or one of this scrub's, holds the
 * post-removal JSON. Neither scrub removed them before.
 *
 * **The locks are the safety argument**, as in the Rust sweep: a temp exists
 * only while its own file's lock is held, so with all three held nothing can
 * be mid-write. Deleting a live temp would make its writer's rename fail, and
 * a Tandem entry that writer was removing would stay. The listing is done once
 * unlocked first, so a folder with nothing to sweep gets no new lockfiles.
 * Deletes with `unlink`, never `rm`/`rename`, which
 * `tests/docs/config-writer-set-claims.test.ts` would count as writes.
 */
export async function sweepOrphanedTemps(
  pluginsDir: string,
  logger: ScrubLogger,
  opts: SweepOptions = {},
): Promise<SweepOutcome> {
  const sleep = opts.sleep ?? realSleep;
  const now = opts.now ?? Date.now;
  const minAgeMs = opts.minAgeMs ?? ORPHAN_MIN_AGE_MS;
  const outcome: SweepOutcome = { removed: 0, left: 0 };
  const candidates = async () =>
    (await readdirNoFollow(pluginsDir, logger)).filter(isOrphanedTempName);

  if ((await candidates()).length === 0) {
    return outcome;
  }

  const locks: FileHandle[] = [];
  try {
    for (const name of PLUGIN_FILES) {
      const lock = await acquireCoworkLock(path.join(pluginsDir, name), sleep, logger);
      if (lock === null) {
        logger.warn(`not sweeping ${pluginsDir}: could not take the ${name} lock`);
        return outcome;
      }
      locks.push(lock);
    }

    for (const name of await candidates()) {
      const file = path.join(pluginsDir, name);
      let stat: Awaited<ReturnType<typeof fsPromises.lstat>>;
      try {
        stat = await fsPromises.lstat(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          logger.warn(`cannot inspect ${file}: ${(err as Error).message}`);
          outcome.left++;
        }
        continue;
      }
      // A future mtime reads as fresh.
      if (stat.isSymbolicLink() || !stat.isFile() || now() - stat.mtimeMs < minAgeMs) {
        outcome.left++;
        continue;
      }
      try {
        await fsPromises.unlink(file);
        outcome.removed++;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          logger.warn(`cannot remove ${file}: ${(err as Error).message}`);
          outcome.left++;
        }
      }
    }
    return outcome;
  } finally {
    for (const lock of locks) {
      await lock.close().catch(() => {});
    }
  }
}

/**
 * Remove the Tandem entry from `installed_plugins.json`.
 */
export function removeInstalledPlugins(obj: Record<string, unknown>): boolean {
  let changed = false;
  for (const key of ["mcpServers", "servers"]) {
    const servers = obj[key];
    if (typeof servers === "object" && servers !== null && !Array.isArray(servers)) {
      const map = servers as Record<string, unknown>;
      if (TANDEM_PLUGIN_ID in map) {
        delete map[TANDEM_PLUGIN_ID];
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * Remove the Tandem marketplace entry from `known_marketplaces.json`.
 */
export function removeKnownMarketplaces(obj: Record<string, unknown>): boolean {
  const mp = obj.marketplaces;
  if (typeof mp === "object" && mp !== null && !Array.isArray(mp)) {
    const map = mp as Record<string, unknown>;
    if (TANDEM_PLUGIN_ID in map) {
      delete map[TANDEM_PLUGIN_ID];
      return true;
    }
  }
  return false;
}

/**
 * Remove `tandem@tandem` from `enabledPlugins` in `cowork_settings.json`.
 */
export function removeCoworkSettings(obj: Record<string, unknown>): boolean {
  const enabled = obj.enabledPlugins;
  if (Array.isArray(enabled)) {
    const before = enabled.length;
    obj.enabledPlugins = enabled.filter((v) => v !== TANDEM_ENABLED_KEY);
    return (obj.enabledPlugins as unknown[]).length < before;
  }
  if (typeof enabled === "object" && enabled !== null) {
    const map = enabled as Record<string, unknown>;
    if (TANDEM_ENABLED_KEY in map) {
      delete map[TANDEM_ENABLED_KEY];
      return true;
    }
  }
  return false;
}

/**
 * Remove `mcpServers.tandem` / `mcpServers["tandem-channel"]` from every
 * detected Claude config (`~/.claude.json` + Claude Desktop incl. MSIX).
 * Runs on every platform. Returns the failure count; each target is
 * isolated so one failure never skips the rest.
 *
 * `detect` is injectable for tests only. The default logs a config that
 * detection refused (a link at the file, #2163): any Tandem entry behind it stays.
 */
export async function scrubMcpConfigs(
  logger: ScrubLogger,
  detect: () => DetectedTarget[] = () =>
    detectRemovalTargets({}, (p, reason) => logger.warn(`left ${p} untouched (${reason})`)),
): Promise<number> {
  let failures = 0;
  let targets: DetectedTarget[];
  try {
    targets = detect();
  } catch (err) {
    logger.error(`cannot detect MCP config targets: ${(err as Error).message}`);
    return 1;
  }

  for (const target of targets) {
    try {
      const result = isOtherClient(target)
        ? await removeOtherClientEntry(target)
        : await removeConfigEntries(target.configPath, ["tandem", "tandem-channel"]);
      for (const line of leftInPlaceLines(result)) logger.warn(line);
      switch (result.status) {
        case "removed":
          logger.info(`removed ${result.removed.join(", ")} from ${target.configPath}`);
          break;
        case "no-op":
          logger.info(`no Tandem MCP entries in ${target.configPath}`);
          break;
        case "missing":
        case "left-in-place":
          break;
        case "skipped":
          logger.warn(`left ${target.configPath} untouched (${result.reason})`);
          break;
      }
    } catch (err) {
      const detail = `path rejected (${pathRejectionReason(err)})`;
      logger.error(`MCP scrub failed for ${target.configPath}: ${detail}`);
      failures++;
    }
  }
  return failures;
}

const SKILL_DIR_ALLOWLIST = [/^SKILL\.md$/, /^\.tandem-setup-[0-9a-f-]+\.tmp$/];

/**
 * Remove the bundled skill dir `~/.claude/skills/tandem/` — but only when
 * every entry is a regular file Tandem itself installs (`SKILL.md`, plus
 * orphaned `atomicWrite` temps from a crashed install). Anything else means
 * the user put files there; leave the whole dir intact. A dangling skill is
 * harmless to Claude Code but keeps advertising tandem_* tools that no
 * longer exist. A later user-approved `tandem setup` recreates it; generic
 * server startup deliberately does not cross that install boundary.
 *
 * `homeOverride` is for tests only.
 */
export async function removeSkillDir(logger: ScrubLogger, homeOverride?: string): Promise<number> {
  // The same home `installSkill` and `detectRemovalTargets` use: under tsx or
  // vitest that is the stand-in, never the real one (#2358 PR 2b), so a scrub
  // run from a checkout cannot delete the developer's installed skill.
  const home = clientConfigHomeOverride(homeOverride);
  const skillDir = path.join(home ?? homedir(), ".claude", "skills", "tandem");

  // Symmetric with installSkill: if install would refuse a symlinked
  // ~/.claude, uninstall refuses too.
  try {
    assertPathSafe(skillDir, { allowedRoots: home ? [home] : undefined });
  } catch (err) {
    const reason = pathRejectionReason(err);
    logger.warn(`leaving ${skillDir} — path rejected (${reason})`);
    return 0;
  }

  let entries: Dirent[];
  try {
    entries = await fsPromises.readdir(skillDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    logger.warn(`cannot read skill dir ${skillDir}: ${(err as Error).message}`);
    return 0;
  }

  const unexpected = entries.filter(
    (e) => !e.isFile() || !SKILL_DIR_ALLOWLIST.some((re) => re.test(e.name)),
  );
  if (unexpected.length > 0) {
    logger.info(`leaving ${skillDir} — contains entries Tandem didn't install`);
    return 0;
  }

  try {
    await fsPromises.rm(skillDir, { recursive: true, force: true });
    logger.info(`removed skill dir ${skillDir}`);
    return 0;
  } catch (err) {
    logger.error(`failed to remove skill dir ${skillDir}: ${(err as Error).message}`);
    return 1;
  }
}

/**
 * Delete a Windows Firewall rule by name. Non-existent rules are not an error.
 *
 * `netsh` is anchored via `systemBin`, never spawned by bare name: a bare name
 * is resolved by searching directories ahead of the system one, and an
 * uninstall is exactly when a leftover binary in a directory being deleted is
 * plausible.
 *
 * **There are two firewall scrubs, and both had to be anchored.** The Tauri
 * uninstall reaches `netsh` too — `uninstall_scrub.rs` calls
 * `firewall::remove_cowork_rules()`, which is not obvious from grepping that
 * file for `netsh`, and a review of this change missed it for exactly that
 * reason. Anchoring one and not the other closes nothing.
 */
async function deleteFirewallRule(name: string, logger: ScrubLogger): Promise<void> {
  try {
    await execFileAsync(systemBin("netsh.exe"), [
      "advfirewall",
      "firewall",
      "delete",
      "rule",
      `name=${name}`,
    ]);
    logger.info(`deleted firewall rule: ${name}`);
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    // netsh returns exit code 1 when no rule matches — not fatal.
    const stdoutStr = e.stdout ?? "";
    if (stdoutStr.includes("No rules match")) {
      logger.info(`no firewall rule to delete: ${name}`);
      return;
    }
    logger.warn(
      `failed to delete firewall rule ${name}: ${e.message ?? String(err)} ` +
        `(stdout: ${stdoutStr.trim().slice(0, 200)})`,
    );
  }
}

/**
 * Main entry. Cowork + firewall steps are Windows-only; the MCP config and
 * skill-dir steps run everywhere. Each step is isolated so a failure in one
 * never skips the rest (the firewall rules in particular must always be
 * attempted).
 */
/**
 * Name the start-at-login registration is filed under (#1236).
 *
 * `tauri-plugin-autostart` defaults its `app_name` to Tauri's `package_info().name`,
 * which comes from `productName` in `src-tauri/tauri.conf.json`. Keep this in
 * sync with `AUTOSTART_APP_NAME` in `src-tauri/src/uninstall_scrub.rs`.
 */
const AUTOSTART_APP_NAME = "Tandem";

/**
 * Remove the OS start-at-login registration, if the user ever enabled it.
 *
 * The Rust desktop scrub does this too, but macOS and Linux have no uninstaller
 * to invoke it — those users are directed to `tandem --uninstall-scrub`, and
 * `docs/data-locations.md` promises this step removes the entry. Without it the
 * docs would be lying and the orphan would keep trying to launch a deleted
 * binary at every login.
 *
 * Paths mirror `auto-launch` 0.5 exactly. Note Linux is **always**
 * `~/.config/autostart` — that crate's `get_dir()` never consults
 * `XDG_CONFIG_HOME`, so honoring it here would look where nothing was written.
 *
 * Windows is handled by the desktop uninstaller (both `Run` and
 * `StartupApproved\\Run` values); a `reg delete` from the npm CLI would only
 * duplicate it, and the npm distribution never writes a registration at all.
 *
 * `homeOverride` is for tests only.
 */
export async function removeAutostartEntry(
  logger: ScrubLogger,
  homeOverride?: string,
): Promise<number> {
  if (process.platform === "win32") {
    logger.info("platform win32: start-at-login entry is removed by the desktop uninstaller");
    return 0;
  }
  const home = homeOverride ?? homedir();
  const entry =
    process.platform === "darwin"
      ? path.join(home, "Library", "LaunchAgents", `${AUTOSTART_APP_NAME}.plist`)
      : path.join(home, ".config", "autostart", `${AUTOSTART_APP_NAME}.desktop`);

  try {
    assertPathSafe(entry, { allowedRoots: homeOverride ? [homeOverride] : undefined });
  } catch (err) {
    const reason = pathRejectionReason(err);
    logger.warn(`leaving ${entry} — path rejected (${reason})`);
    return 0;
  }

  try {
    await fsPromises.rm(entry);
    logger.info(`removed start-at-login entry ${entry}`);
  } catch (err) {
    // Never enabled is the overwhelmingly common case, not a failure.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      logger.error(`could not remove ${entry}: ${(err as Error).message}`);
      return 1;
    }
  }
  return 0;
}

const MUTATORS: Record<(typeof PLUGIN_FILES)[number], (obj: Record<string, unknown>) => boolean> = {
  "installed_plugins.json": removeInstalledPlugins,
  "known_marketplaces.json": removeKnownMarketplaces,
  "cowork_settings.json": removeCoworkSettings,
};

/**
 * Remove Tandem's entries from one workspace's three plugin files, then sweep
 * the temp files a crashed write left there. Returns false on an I/O failure
 * (already logged as an error), true otherwise, including when the workspace
 * is refused (a warning, not a failure).
 *
 * Each outcome is logged, as `scrubMcpConfigs` does, so the log tells
 * "removed Tandem's entries" from "found none". `rewriteJson` also returns
 * false for a file it could not read or parse (already warned), so "none" is
 * claimed only when nothing warned, nothing was swept and nothing was left,
 * and a failure part-way through still reports what it had removed.
 *
 * The workspace is re-screened by the path guard before the rewrites and
 * again before the sweep (#2144), because the scan screened it before any
 * workspace was touched. The Rust writer re-validates on every call too.
 */
export async function scrubCoworkWorkspace(
  ws: CoworkWorkspace,
  logger: ScrubLogger,
  opts: SweepOptions = {},
): Promise<boolean> {
  const stillSafe = async () => {
    if ((await assertSafeWorkspacePath(ws.path, ws.realRoot, logger)) !== null) return true;
    logger.warn(`skipping ${ws.path}: it no longer passes the path guard`);
    return false;
  };
  const warningsBefore = logger.warnings();
  if (!(await stillSafe())) {
    return true;
  }

  const pluginsDir = path.join(ws.path, "cowork_plugins");
  const changed: string[] = [];
  let ok = true;
  try {
    for (const file of PLUGIN_FILES) {
      if (await rewriteJson(path.join(pluginsDir, file), MUTATORS[file], logger, opts)) {
        changed.push(file);
      }
    }
  } catch (err) {
    logger.error(`scrub failed for ${ws.path}: ${(err as Error).message}`);
    ok = false;
  }

  // After the try, so it still runs when a rewrite threw. Never reported as
  // "removed Tandem entries": only some of these temps hold one.
  let swept: SweepOutcome = { removed: 0, left: 0 };
  if (await stillSafe()) {
    try {
      swept = await sweepOrphanedTemps(pluginsDir, logger, opts);
    } catch (err) {
      logger.warn(`temp sweep failed for ${ws.path}: ${(err as Error).message}`);
    }
  }
  if (swept.removed > 0) {
    logger.info(`removed ${swept.removed} leftover temp file(s) from ${ws.path}`);
  }
  // A warning, so the run's summary counts it: one of these may still hold
  // the token.
  if (swept.left > 0) {
    logger.warn(
      `left ${swept.left} temp-named entr(y/ies) in ${ws.path} (not a plain file, written in the last minute, or could not be removed: see the lines above)`,
    );
  }

  if (changed.length > 0) {
    logger.info(`removed Tandem entries from ${changed.join(", ")} in ${ws.path}`);
  } else if (
    ok &&
    swept.removed === 0 &&
    swept.left === 0 &&
    logger.warnings() === warningsBefore
  ) {
    logger.info(`no Tandem entries in ${ws.path}`);
  }
  return ok;
}

export async function runUninstallScrub(): Promise<number> {
  const logger = await openLogger();

  logger.info("Tandem uninstall scrub starting");

  const isWindows = process.platform === "win32";
  let failures = 0;

  try {
    if (isWindows) {
      for (const ws of await findCoworkWorkspaces(logger)) {
        if (!(await scrubCoworkWorkspace(ws, logger))) failures++;
      }
    } else {
      logger.info(`platform ${process.platform}: Cowork + firewall scrub is Windows-only`);
    }

    failures += await scrubMcpConfigs(logger);
    failures += await scrubOpencodePlugin(logger, clientConfigHomeOverride());
    failures += await removeSkillDir(logger);
    failures += await removeAutostartEntry(logger);

    if (isWindows) {
      await deleteFirewallRule(FIREWALL_ALLOW_RULE, logger);
      await deleteFirewallRule(FIREWALL_DENY_RULE, logger);
    }

    // Warnings are reported alongside failures and deliberately do NOT affect
    // the exit code: a refused reparse point or a config file left untouched is
    // a correct outcome, not an unrecoverable error, and NSIS must never be
    // handed a non-zero code for one. But `0 failure(s)` on its own is what a
    // scrub that refused everything printed, and that reads as a clean run.
    const warnings = logger.warnings();
    logger.info(
      `scrub complete: ${failures} failure(s), ${warnings} warning(s)` +
        (warnings > 0 ? " — see the lines above for what was skipped" : ""),
    );
  } catch (err) {
    logger.error(`scrub fatal error: ${(err as Error).message}`);
    failures++;
  }

  await logger.close();

  // Exit 0 on clean-or-not-installed. Non-zero only on unrecoverable failures —
  // and even then, NSIS does NOT block uninstall; it just records the code.
  return failures > 0 ? 1 : 0;
}
