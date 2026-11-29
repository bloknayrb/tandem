/**
 * Library helpers for applying Tandem's MCP entries to a Claude (or other
 * MCP-capable) client's config file. Shared by the wizard's apply route,
 * `tandem setup`, and `tandem rotate-token`.
 *
 * Hardening invariants enforced here (callers MUST NOT bypass):
 * - `assertPathSafe()` rejects symlinks and any path whose realpath falls
 *   outside `[homedir(), tmpdir()]`. Prevents a compromised account from
 *   replacing `~/.claude.json` with a symlink to `/etc/shadow` or a
 *   Windows junction redirecting `~/.claude` into a protected dir.
 * - MSIX detection for every WRITE is anchored to `/^Claude_[A-Za-z0-9]+$/`
 *   and the `%LOCALAPPDATA%` realpath must resolve under home (defeats an
 *   attacker who controls env). Only the uninstall scrub's removal pass
 *   (`detectRemovalTargets`) accepts the wider Cowork-scan prefixes (#2144).
 * - Malformed JSON is never rewritten: both `applyConfig` and
 *   `readConfigForMutation` refuse the file and leave it as found (#1802).
 *   Refusal messages carry no parse detail — V8 `SyntaxError` text embeds a
 *   source snippet and this file holds bearer tokens.
 */

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  promises,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
  statSync,
} from "node:fs";
import {
  chmod,
  copyFile,
  type FileHandle,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import {
  basename,
  dirname,
  join,
  posix as posixPath,
  resolve,
  sep,
  win32 as win32Path,
} from "node:path";
import { fileURLToPath } from "node:url";

import { SKILL_CONTENT } from "../../cli/skill-content.js";
import { DEFAULT_MCP_PORT } from "../../shared/constants.js";
import { isAppTranslocatedPath } from "../../shared/integrations/app-translocation.js";
import {
  bearerTokenOf,
  classifyClaudeCodeTandemEntry,
  hasOnlyTandemEnvKeys,
  isOwnStdioBridgeScript,
  isPlainObject,
  STDIO_ENTRY_ENV_KEYS,
} from "../../shared/integrations/claude-code-entry.js";
import {
  claudeCodeConfigPath,
  claudeDesktopConfigPath,
} from "../../shared/integrations/client-config-paths.js";
import {
  ERROR_CODE_CONFIG_MALFORMED,
  ERROR_CODE_CONFIG_TOO_LARGE,
  MAX_CLIENT_CONFIG_BYTES,
  targetPushSupport,
} from "../../shared/integrations/contract.js";
import type { EntryExpectation } from "../../shared/integrations/entry-currency.js";
import {
  isBundledSidecarNode,
  isValidNodeBinary,
} from "../../shared/integrations/node-binary-name.js";
import {
  buildNpxStdioArgs,
  isCanonicalNpxStdioArgs,
  UNKNOWN_CLI_VERSION,
} from "../../shared/integrations/npx-entry-spec.js";
import { isFile } from "../../shared/integrations/path-lookup.js";
import type { SkillRefreshError } from "../../shared/launcher/contract.js";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";
import { isTauriSidecar, resolveAppDataDir } from "../platform.js";
import { setRestrictiveAcl } from "./acl-win.js";
import {
  backupDir,
  commitReservedBackup,
  discardReservedBackup,
  pruneOldBackups,
  type ReservedBackup,
  reserveBackup,
  SWEEP_BACKUP_PREFIX,
  shouldBackup,
  withTransientRenameRetry,
  writeAllThrough,
  writeBackup,
} from "./backup.js";
import {
  bridgeCopyVersionOf,
  isOlderVersion,
  prepareBridgeCopy,
  pruneBridgeCopies,
} from "./bridge-copy.js";
import { devClientConfigHome } from "./client-config-home.js";
import {
  BARE_NODE,
  findSystemNodeAsync,
  isAppImageMountPath,
  isDurableNodeRealPath,
  isRecordedPathAbsolute,
  isRecordedPathGone,
  isScratchPath,
  meetsSystemNodeFloor,
  peekSystemNode,
  probeNodeBinary,
  resolveNodeBinary,
  screenedRealPath,
  stableManagerPath,
} from "./node-binary.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Paths are anchored to the package root. The CLI bundle (`dist/cli/`) and
// the server bundle (`dist/server/`) both sit one level below `dist/`, so
// `../..` resolves to the package root in either bundle. In tsx dev,
// `__dirname` is `src/server/integrations/`, so we need `../../..`.
const PACKAGE_ROOT = (() => {
  const fromBundle = resolve(__dirname, "../..");
  if (existsSync(join(fromBundle, "package.json"))) return fromBundle;
  return resolve(__dirname, "../../..");
})();
/**
 * Resolve the bundled channel-shim entry registered as Claude Code's push
 * transport.
 *
 * On a Tauri **desktop bundle** the `PACKAGE_ROOT` derivation above points at
 * the sidecar's own location, NOT the app's resource dir where `dist/channel/`
 * is bundled — so the computed path doesn't exist and `shouldRegisterChannelShim`
 * skips registration. The Tauri shell injects `TANDEM_CHANNEL_DIST` with the
 * resource-dir-resolved path on sidecar spawn (`src-tauri/src/lib.rs`); prefer
 * it when it points at an existing file. A bogus/missing injected path is
 * ignored so a broken injection degrades to the computed path rather than
 * registering an unresolvable MCP command. In npm-global / tsx-dev there is no
 * env var and the `PACKAGE_ROOT` derivation is correct.
 *
 * This replaces the old `/api/setup` startup round-trip, which used to be the
 * only path carrying the Tauri-resolved channel path (#477 PR 3c-ii-c).
 *
 * No UNC/traversal validation is applied to the injected path because the sole
 * setter is `resolve_channel_dist()` in `src-tauri/src/lib.rs` — trusted
 * same-user Rust code that emits `resource_dir/dist/channel/index.js` or
 * `cwd/dist/channel/index.js`. The path cannot arrive via any HTTP route.
 *
 * Exported (with `exists` injectable) so the env-precedence can be unit-tested
 * without re-importing the module to re-run the const initializer.
 */
function resolveBundledDist(
  envVar: "TANDEM_CHANNEL_DIST" | "TANDEM_STDIO_BRIDGE_DIST",
  relPath: string,
  consequence: string,
  env: NodeJS.ProcessEnv,
  exists: (p: string) => boolean,
  argv: readonly string[],
): string {
  const bundled = resolve(PACKAGE_ROOT, relPath);
  // Honoured only in the desktop sidecar ITSELF, by argv (#2358 PR 2b). The
  // Tauri shell sets the variable on the sidecar, and every descendant —
  // Tandem's Claude's child, any shell it opens, a `npm run dev:server` or
  // `tandem setup` typed there — inherits it. Before PR 2b that was harmless
  // for Claude Code; now an inherited installed-desktop path would make a
  // checkout look like an installed build and let it rewrite the user's
  // `~/.claude.json`. `isTauriSidecar` reads argv, which grandchildren do not
  // inherit (#1758).
  const injected = isTauriSidecar(argv) ? env[envVar] : undefined;
  if (injected) {
    // macOS App Translocation: a quarantined `.app` on first launch runs from
    // `/private/var/folders/…/AppTranslocation/<uuid>/d/Tandem.app/…`, a
    // randomized read-only mount that is GONE on the next launch. Recording a
    // path from there produces config that works exactly once, and unlike an
    // absent path there is no later probe that can tell it was doomed. Refuse
    // it for BOTH bundles: translocation moves the whole `.app`, so the channel
    // shim has the identical problem — the only asymmetry is severity, which
    // belongs to the callers, not here.
    //
    // Matched on the path segment, not a prefix: the mount is under
    // `/private/var/folders/…` on some releases and `/var/folders/…` on others,
    // and only the literal directory name is stable. Separator-agnostic so a
    // Windows-shaped fixture read on Linux in CI cannot accidentally match.
    if (isAppTranslocatedPath(injected)) {
      console.error(
        `[Tandem] ${envVar} is under macOS App Translocation ("${injected}") — ` +
          `that path disappears on the next launch, so it will not be recorded. ` +
          `${consequence} Move Tandem.app to /Applications and reopen it.`,
      );
      return bundled;
    }
    if (exists(injected)) return injected;
    // Set-but-missing: a broken desktop injection would otherwise degrade with
    // no trace. Behaviour is unchanged (we still fall back); this only leaves a
    // diagnostic breadcrumb on stderr (Critical Rule #3-safe).
    console.error(
      `[Tandem] ${envVar} set to "${injected}" but no file there — ` +
        `falling back to bundled path. ${consequence}`,
    );
  }
  return bundled;
}

export function resolveChannelDist(
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = existsSync,
  argv: readonly string[] = process.argv,
): string {
  return resolveBundledDist(
    "TANDEM_CHANNEL_DIST",
    "dist/channel/index.js",
    "Real-time push may be unavailable.",
    env,
    exists,
    argv,
  );
}

const CHANNEL_DIST = resolveChannelDist();

/**
 * Resolve the bundled stdio-bridge entry embedded in the generated `tandem`
 * stdio entry (Claude Desktop and friends).
 *
 * Same contract as {@link resolveChannelDist}; see `src/stdio-bridge/index.ts`
 * for why this is a separate bundle from `dist/cli`.
 */
export function resolveStdioBridgeDist(
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = existsSync,
  argv: readonly string[] = process.argv,
): string {
  return resolveBundledDist(
    "TANDEM_STDIO_BRIDGE_DIST",
    "dist/stdio-bridge/index.js",
    "The MCP entry will have to use npx, which the client must resolve on PATH.",
    env,
    exists,
    argv,
  );
}

const STDIO_BRIDGE_DIST = resolveStdioBridgeDist();

const MCP_URL = `http://127.0.0.1:${DEFAULT_MCP_PORT}`;

// Injected by tsup at build time. apply.ts is bundled into BOTH `dist/cli`
// (carries `__TANDEM_VERSION__`) and `dist/server` (carries `__APP_VERSION__`),
// and neither define exists in both bundles. esbuild leaves a *bare* reference
// to an absent define as a free global → runtime ReferenceError (no build
// error), so each MUST be `typeof`-guarded — mirroring `APP_VERSION` in
// `src/server/mcp/server.ts`. The disk fallback only runs in tsx dev / vitest,
// where `__dirname` (src/server/integrations) resolves the repo-root
// package.json via the same two candidates server.ts uses.
declare const __TANDEM_VERSION__: string;
declare const __APP_VERSION__: string;
export function resolveCliVersion(): string {
  if (typeof __TANDEM_VERSION__ !== "undefined") return __TANDEM_VERSION__;
  if (typeof __APP_VERSION__ !== "undefined") return __APP_VERSION__;
  for (const rel of ["../../package.json", "../../../package.json"]) {
    try {
      const pkg = JSON.parse(readFileSync(resolve(__dirname, rel), "utf8")) as { version: string };
      if (pkg.version) return pkg.version;
    } catch {
      // try next candidate
    }
  }
  console.error("[Tandem] Could not resolve CLI version for npx pin; using unpinned fallback");
  return UNKNOWN_CLI_VERSION;
}

// Pinning the npx spec to an exact version forces `npm exec` to fetch/run the
// correct published `tandem-editor` instead of reusing whatever (possibly
// stale, pre-`mcp-stdio`) global copy is installed — the root cause of the
// "Server disconnected"/"Could not attach" failure. See the plan/ADR notes.
const CLI_VERSION = resolveCliVersion();

/**
 * `homeOverride`, else the development/test stand-in home (only when the build
 * define is absent — see `client-config-home.ts`), else undefined: the real home.
 */
export function clientConfigHomeOverride(homeOverride?: string): string | undefined {
  if (homeOverride !== undefined) return homeOverride;
  const standIn = devClientConfigHome(process.env, () =>
    join(resolveAppDataDir(), "client-config-home"),
  );
  if (standIn !== undefined && !createdStandIns.has(standIn)) {
    // Created on first use, so `assertPathSafe`'s ancestor walk — which
    // validates the nearest EXISTING ancestor against `[standIn]` — finds the
    // stand-in itself rather than refusing its parent. Dev and tests only.
    createdStandIns.add(standIn);
    try {
      mkdirSync(standIn, { recursive: true, mode: 0o700 });
    } catch {
      // The refusal downstream will say why.
    }
  }
  return standIn;
}

const createdStandIns = new Set<string>();

/**
 * May this process's BOOT-TIME housekeeping (the MCP entry sweep and the skill
 * refresh) touch the client configs at the default home? (#2358 PR 2b.)
 *
 * Yes for an installed build, and for a run with no build define (whose home is
 * then the stand-in, never the real one). No for a built bundle run from a
 * checkout — CI's E2E server, perf, `node dist/server/index.js`, `cargo tauri
 * dev` — which would otherwise read and rewrite the developer's real
 * `~/.claude.json` and `~/.claude/skills/` with checkout paths. Explicit
 * `homeOverride` callers (tests) are not gated.
 */
export function mayTouchDefaultClientConfigs(
  inputs: { standIn: string | undefined; installKind: ReturnType<typeof bridgeInstallKind> } = {
    standIn: clientConfigHomeOverride(undefined),
    installKind: ownBridgeInstallKind(),
  },
): boolean {
  return inputs.standIn !== undefined || inputs.installKind !== null;
}

/**
 * Refuse to read a config larger than 16 MiB (#1801).
 *
 * The bound exists because both readers parse SYNCHRONOUSLY into memory:
 * `applyConfig` blocks the server's event loop on the wizard's apply route, and
 * `readConfigForMutation`'s `JSON.parse` runs on the pre-launcher startup
 * sweep. So the cap is a bound on parse cost and peak heap, not a
 * plausibility check on the file.
 *
 * **16 MiB is a judgment with essentially no measured input, and that is worth
 * knowing before anyone tunes it.** The only measurement taken is one real
 * `~/.claude.json` on the development machine, at 121,720 bytes; the sweep's
 * own comment calls the file "routinely multi-megabyte", which is unverified in
 * both directions. The previous docblock claimed "single-digit kilobytes" and
 * "no legitimate user hits it" — both are what #1801 refutes, since Claude Code
 * accumulates per-project history here. The durable half of that fix is the
 * legible refusal (`ConfigRefusalError` → `CONFIG_TOO_LARGE` → a wizard message
 * that says what happened), not the number.
 *
 * Exported so tests derive their boundaries from the constant rather than
 * restating it.
 */
export const MAX_CONFIG_BYTES = MAX_CLIENT_CONFIG_BYTES;

export interface McpEntry {
  type?: "http";
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
}

export interface McpEntries {
  tandem: McpEntry;
  "tandem-channel"?: McpEntry;
}

/** MCP entry keys Tandem owns and may remove from an existing config. */
export type RemovableEntry = "tandem" | "tandem-channel";

/**
 * Explicit apply intent. Callers state both `create` and `remove` so
 * absence of a key never implies removal — that distinction matters when
 * the wizard's user-confirmed diff differs from CLI's stale-cleanup
 * default. `applyOpsForCli` builds the CLI-shaped value.
 */
export interface ApplyOps {
  /** Entries to create or update in `mcpServers`. */
  create: McpEntries;
  /** Entries to remove if present in `mcpServers`. */
  remove: RemovableEntry[];
  /**
   * Optional callback invoked with the backup path when `applyConfig`
   * preserves a non-default existing `mcpServers.tandem` entry before
   * overwriting it. CLI callers pass a `console.error` printer; the
   * wizard pushes the path onto its structured apply response so the
   * user sees a recovery hint. Callback is NOT invoked on fresh-install
   * or pure token-rotation runs (those don't trigger a backup).
   */
  onBackup?: (backupPath: string) => void;
}

/**
 * Construct `ApplyOps` with the legacy "remove tandem-channel unless using
 * the shim" semantics. CLI callers (`tandem setup`, `tandem rotate-token`)
 * use this to preserve back-compat without re-implementing the diff. The
 * wizard never calls this — it builds `ApplyOps` from the user's diff
 * confirmation.
 *
 * Options object intentional: the boolean-flag `withChannelShim` is the
 * only state, but exposing it as a named field at every call site avoids
 * the boolean-trap antipattern (the previous positional signature read as
 * `applyOpsForCli(entries, true)` with no clue what the boolean meant).
 */
export function applyOpsForCli(create: McpEntries, opts: { withChannelShim: boolean }): ApplyOps {
  return {
    create,
    remove: opts.withChannelShim ? [] : ["tandem-channel"],
  };
}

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
    readonly reason: typeof ERROR_CODE_CONFIG_TOO_LARGE | typeof ERROR_CODE_CONFIG_MALFORMED,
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

export interface BuildMcpEntriesOptions {
  /** Include the stdio channel shim. Defaults to false, and since Track E
   *  (2026-08-07) `shouldRegisterChannelShim` no longer turns it on by default
   *  either — the CLI's `--with-channel-shim` is its ONLY opt-in. There is no wizard
   *  checkbox and never was one: the wizard's apply route calls that function with
   *  no override, and it returns `override ?? false`. This docblock claimed a
   *  checkbox until #1432 — the same false claim swept out of three docs on
   *  2026-08-09, surviving in the docblock of the function that disproves it, which
   *  is why `tests/docs/channel-shim-optin-claims.test.ts` now guards the shape.
   *  See that function for why a default-on inert consumer was worse than no
   *  consumer. */
  withChannelShim?: boolean;
  /** Override the Node binary the channel shim is spawned with. Omit in
   *  production: the default resolves `process.execPath`, which is the Node
   *  already running Tandem (the bundled sidecar in the desktop app). A bare
   *  `"node"` was the old default and left the shim silently unstartable
   *  wherever the client could not resolve it — see `node-binary.ts`. */
  nodeBinary?: string;
  /** Auth token to embed in HTTP entry headers and stdio shim env.
   *  When omitted (first-run before token provisioned), headers/env are omitted
   *  and backward compatibility is preserved. */
  token?: string;
  /** Override the stdio-bridge script the `tandem` stdio entry points at.
   *  Omit in production: the default is `STDIO_BRIDGE_DIST`. Test seam only,
   *  mirroring `nodeBinary` — pass a path that does not exist to exercise the
   *  npx fallback tiers. */
  stdioBridgePath?: string;
  /** Target kind controls entry shape. Claude Desktop uses stdio because
   *  Cowork sessions can only surface stdio MCP servers — see
   *  {@link buildStdioTandemEntry} for which of the three stdio shapes it gets.
   *  Claude Code gets the stdio bridge on an absolute, durable Node when
   *  {@link resolveClaudeCodeBridge} can build one, else direct HTTP (#2358
   *  PR 2b). An absent kind keeps the direct-HTTP shape. */
  targetKind?: TargetKind;
}

/**
 * Has the "could not embed an absolute command" warning already been printed?
 *
 * Module-scoped on purpose. `buildMcpEntries` runs once per detected target,
 * and `writeTargets` / `applyConfigWithToken` each loop over every target — so
 * a per-call warning prints the same four lines two or three times for one
 * cause. `resolveNodeBinary`'s own memo documents the same rule: one cause
 * deserves one warning.
 */
let warnedStdioFallback = false;

/** Test seam: let a suite assert the warning fires again for a fresh cause. */
export function _resetStdioFallbackWarningForTests(): void {
  warnedStdioFallback = false;
}

function warnStdioFallback(detail: string): void {
  if (warnedStdioFallback) return;
  warnedStdioFallback = true;
  console.error(
    `[Tandem] ${detail} The 'tandem' MCP entry will use the bare command "npx", ` +
      "which the MCP client must resolve on its own PATH at spawn time. A " +
      "GUI-launched client does not inherit a login shell's PATH — on macOS it " +
      "gets roughly /usr/bin:/bin:/usr/sbin:/sbin, which contains no Node. If " +
      'the client reports "Failed to spawn process: No such file or directory", ' +
      "this is why. Run 'tandem doctor' for the full check.",
  );
}

/**
 * The `tandem` entry for a stdio target: an absolute pair when we can build
 * one, the historical `npx` tuple when we cannot.
 *
 * **Absolute Node + absolute bridge** needs nothing on the user's PATH, no npm
 * registry round-trip and no `node_modules` — and in the desktop app the Node
 * is our bundled sidecar, so it works on a machine with no Node installed at
 * all. That last property is the whole point: a bare command word is resolved
 * through the MCP client's PATH at spawn time, and a GUI-launched client's PATH
 * routinely has no Node in it.
 *
 * **There is deliberately no middle tier that embeds an absolute `npx`.** It
 * looks like it should help and does not: on POSIX `npx` is a symlink to
 * `npm/bin/npx-cli.js`, whose shebang is `#!/usr/bin/env node`. Naming it by
 * absolute path still performs a PATH lookup for `node` *in the client's
 * environment* — measured directly:
 *
 *     $ env -i PATH=/usr/bin:/bin /opt/node22/bin/npx --version
 *     /usr/bin/env: 'node': No such file or directory
 *
 * So on the exact machine this change exists for, an absolute `npx` fails the
 * same way the bare one does. Its only band would be "npx off the client's PATH
 * but node on it", and in the `BARE_NODE` case that band is empty — that is a
 * validator rejection (a Debian-lineage `nodejs` basename), not a PATH miss, so
 * node is on PATH and the bare tuple already worked.
 *
 * Never emit `{command: "node"}`: a bare `node` has exactly the PATH problem
 * being fixed here and, unlike `npx`, is not even a shape clients have been
 * tolerating. Never emit an absolute path to a file that is not there: that
 * fails at every spawn, where `npx` at least might work.
 */
function buildStdioTandemEntry(
  env: Record<string, string>,
  opts: BuildMcpEntriesOptions,
): McpEntry {
  const nodeBinary = opts.nodeBinary ?? resolveNodeBinary();
  const bridge = opts.stdioBridgePath ?? STDIO_BRIDGE_DIST;
  if (stdioTierFor(nodeBinary, bridge) === "node-bridge") {
    // ONE arg, not `[bridge, "mcp-stdio"]`. It mirrors the `tandem-channel`
    // shape and so lands in `validateTandemEntry`'s existing Node-shaped
    // branch, which needs no loosening — and the wizard re-reads its own
    // freshly written entry through that validator, where an `invalid-args`
    // verdict becomes `apply: "skip"`. It is also only *safe* because the
    // bridge bundle has no subcommand dispatch: the same 1-arg shape aimed at
    // `dist/cli/index.js` would fall through to `runStart()` and spawn a whole
    // Tandem server onto the MCP wire.
    return { command: nodeBinary, args: [bridge], env };
  }

  warnStdioFallback(
    nodeBinary === BARE_NODE
      ? "Could not resolve an absolute Node binary for the 'tandem' MCP entry."
      : `The bundled stdio bridge is missing (looked at "${bridge}").`,
  );
  return { command: "npx", args: buildNpxStdioArgs(`tandem-editor@${CLI_VERSION}`), env };
}

/**
 * Which stdio shape {@link buildStdioTandemEntry} writes for Claude Desktop.
 * One predicate for the writer and {@link currentEntryExpectation}, so what the
 * doctor calls current is what the writer emits (#1610).
 */
export function stdioTierFor(nodeBinary: string, bridge: string): "node-bridge" | "npx" {
  return nodeBinary !== BARE_NODE && existsSync(bridge) ? "node-bridge" : "npx";
}

/**
 * What this build would write, for `entry-currency.ts`'s evaluator (#1610).
 * Never probes: the verdict reads the last probe's cache (Bryan, 2026-11-06),
 * `resolveNodeBinary` reads `process.execPath`, and the tier is one `existsSync`.
 */
export function currentEntryExpectation(): EntryExpectation {
  return {
    mcpBase: MCP_URL,
    claudeCodeBridgeWritable: claudeCodeBridgeVerdict() === "bridge",
    desktopStdio: stdioTierFor(resolveNodeBinary(), STDIO_BRIDGE_DIST),
    npxSpecVersion: CLI_VERSION,
  };
}

// `STDIO_ENTRY_ENV_KEYS` lives in `shared/integrations/claude-code-entry.ts`
// since #2358 PR 2b, beside the classifier that reads it; re-exported here
// for the writer's existing importers.
export { STDIO_ENTRY_ENV_KEYS };

/** The `env` every Tandem-written stdio `tandem` entry carries: exactly
 *  {@link STDIO_ENTRY_ENV_KEYS}, the token only when one is known. */
function bridgeEnv(token: string | undefined): Record<string, string> {
  const env: Record<string, string> = { [STDIO_ENTRY_ENV_KEYS.url]: MCP_URL };
  if (token) env[STDIO_ENTRY_ENV_KEYS.token] = token;
  return env;
}

// ── Claude Code's bridge entry (#2358 PR 2b) ───────────────────────────────
//
// Design: docs/spikes/multi-session-ownership/README.md §3.6. The entry is an
// absolute Node plus the bundled bridge script, and both halves must outlive
// this process: a path that dies with it gives every terminal a dead entry.

/** The two halves of Claude Code's stdio bridge entry. */
export interface ClaudeCodeBridge {
  /** Absolute Node: a system Node 22.12+ where one qualifies, else the durable running one. */
  command: string;
  /** Absolute bridge script in an installed layout (or the AppImage copy). */
  script: string;
}

/**
 * How this process was installed, as far as recording the bundled bridge goes.
 *
 * - `"installed"` — the bundled script is a file in an installed layout
 *   ({@link isDurableInstallLayout}): an npm global, or a desktop bundle that is
 *   not a checkout.
 * - `"appimage"` — the desktop sidecar running from a Linux AppImage's per-run
 *   mount: the bundled script dies with the mount, so the durable script is the
 *   app-data copy ({@link prepareAppImageBridgeCopy}).
 * - `null` — a checkout (`npm run dev:server`, `tsx`, `cargo tauri dev`, the E2E
 *   server, vitest), an npx cache, a translocated `.app`, or a missing script.
 *   Nothing is recorded and the boot migration does not run.
 */
export function bridgeInstallKind(
  script: string = STDIO_BRIDGE_DIST,
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): "installed" | "appimage" | null {
  if (!isFile(script)) return null;
  if (isDurableInstallLayout(script, env, existsSync, argv)) return "installed";
  if (
    isTauriSidecar(argv) &&
    isAppImageMountPath(script, env) &&
    !hasGitAncestor(dirname(script), existsSync)
  ) {
    return "appimage";
  }
  return null;
}

let installKindMemo: ReturnType<typeof bridgeInstallKind> | undefined;

/** {@link bridgeInstallKind} for this process's own bundle, argv and env —
 *  fixed for the process, so computed once (it stats and walks for `.git`). */
function ownBridgeInstallKind(): ReturnType<typeof bridgeInstallKind> {
  if (installKindMemo === undefined) installKindMemo = bridgeInstallKind();
  return installKindMemo;
}

/** The AppImage copy prepared this process, or null. */
let appImageBridgeCopy: string | null = null;

/**
 * On a Linux AppImage, copy the bundled bridge into the app-data root so the
 * entry can name a path that outlives the mount. Awaited at boot before the
 * sweep; a no-op everywhere else. Never throws.
 */
export async function prepareAppImageBridgeCopy(
  opts: { appDataDir?: string; source?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<string | null> {
  const source = opts.source ?? STDIO_BRIDGE_DIST;
  const kind =
    opts.source === undefined && opts.env === undefined
      ? ownBridgeInstallKind()
      : bridgeInstallKind(source, opts.env);
  if (kind !== "appimage") return null;
  try {
    appImageBridgeCopy = await prepareBridgeCopy({
      source,
      appDataDir: opts.appDataDir ?? resolveAppDataDir(),
      version: CLI_VERSION,
    });
  } catch (err) {
    console.error(
      `[Tandem] Could not prepare the stdio bridge copy (non-fatal): ${err instanceof Error ? err.message : err}`,
    );
    appImageBridgeCopy = null;
  }
  return appImageBridgeCopy;
}

/** The bridge script Claude Code's entry may record, or null. */
export function durableBridgeScript(): string | null {
  const kind = ownBridgeInstallKind();
  if (kind === "installed") return STDIO_BRIDGE_DIST;
  if (kind === "appimage") return appImageBridgeCopy;
  return null;
}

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

/**
 * The Node Claude Code's entry should name: system first, then the durable
 * running one. Never probes: it reads what {@link warmClaudeCodeBridge} left
 * (`peekSystemNode`), so a caller that did not warm gets the running Node. The
 * writers that may probe — boot, `tandem setup`, `tandem rotate-token`, the
 * wizard's apply — warm first.
 */
export function resolveClaudeCodeNode(): string | null {
  return peekSystemNode() ?? durableRunningNode();
}

let claudeCodeBridgeForTests: ClaudeCodeBridge | null | undefined;

/**
 * Test seam: fix what {@link resolveClaudeCodeBridge} returns (`undefined`
 * restores the real resolution). Refuses outside vitest, so no production path
 * can pin it.
 */
export function _setClaudeCodeBridgeForTests(value: ClaudeCodeBridge | null | undefined): void {
  if (process.env.VITEST !== "true") throw new Error("test seam");
  claudeCodeBridgeForTests = value;
}

/**
 * Claude Code's bridge pair, or null when either half cannot be recorded
 * durably — then the entry stays direct HTTP.
 */
export function resolveClaudeCodeBridge(): ClaudeCodeBridge | null {
  if (claudeCodeBridgeForTests !== undefined) return claudeCodeBridgeForTests;
  const script = durableBridgeScript();
  if (script === null) return null;
  const command = resolveClaudeCodeNode();
  if (command === null) return null;
  return { command, script };
}

/**
 * Fill the system-Node memo without blocking the event loop, when this build
 * could write a bridge at all. Server callers await this before anything that
 * resolves the bridge pair synchronously (the wizard's apply, the sweep); only
 * the one-shot CLI resolves synchronously.
 */
export async function warmClaudeCodeBridge(): Promise<void> {
  if (claudeCodeBridgeForTests === undefined && durableBridgeScript() !== null) {
    await findSystemNodeAsync();
  }
}

/**
 * Why this process could, or could not, write Claude Code's bridge entry.
 * `"unprobed"`: the bridge script is recordable but the running Node is not,
 * and nothing in this process has walked `PATH` for a system Node yet, so
 * whether `tandem setup` would write a bridge is not known without a probe.
 */
export type ClaudeCodeBridgeVerdict =
  | "bridge"
  | "not-installed"
  | "translocated"
  | "no-node"
  | "unprobed";

/**
 * Could THIS process write Claude Code's bridge entry, and if not, why? For
 * `tandem doctor` (and Copy Diagnostics), so a remedy that would only write the
 * direct-HTTP entry again is never offered.
 *
 * **Never probes** (Bryan, 2026-11-06): `tandem_diagnostics` is reachable by
 * the AI through MCP, so it reports what the last probe in this process left
 * — the boot sweep's, in the server — and never runs the system-Node
 * `--version` walk itself. `tests/cli/doctor-no-probe.test.ts` pins that every
 * spawn on the diagnostics path is on its allowlist (Tandem's own Node running
 * `npm-cli.js`, and `/bin/ps` or `tasklist.exe`), which the walk is not.
 */
export function claudeCodeBridgeVerdict(): ClaudeCodeBridgeVerdict {
  if (isAppTranslocatedPath(STDIO_BRIDGE_DIST)) return "translocated";
  if (durableBridgeScript() === null) return "not-installed";
  if (resolveClaudeCodeBridge() !== null) return "bridge";
  return peekSystemNode() === undefined ? "unprobed" : "no-node";
}

let warnedClaudeCodeHttp = false;

/** Test seam: let the once-per-process line below print again. */
export function _resetClaudeCodeHttpWarningForTests(): void {
  if (process.env.VITEST !== "true") throw new Error("test seam");
  warnedClaudeCodeHttp = false;
}

/** One line per process: why Claude Code's entry stayed direct HTTP. The
 *  reason follows `claudeCodeBridgeVerdict`'s arms, so the log and the doctor
 *  name the same cause. */
function warnClaudeCodeHttpFallback(): void {
  if (warnedClaudeCodeHttp) return;
  warnedClaudeCodeHttp = true;
  let why: string;
  if (isAppTranslocatedPath(STDIO_BRIDGE_DIST)) {
    why =
      "Tandem is running from macOS's quarantine copy, which moves on every launch (move it to Applications and open it from there)";
  } else if (ownBridgeInstallKind() === "appimage" && appImageBridgeCopy === null) {
    why = "the AppImage's own copy of the bridge could not be made (see the line above)";
  } else if (durableBridgeScript() === null) {
    why =
      "this Tandem is not an installed build (a development checkout, an npx run, or a missing bundle)";
  } else if (peekSystemNode() === undefined) {
    why = "the search for a Node did not complete (see the line above)";
  } else {
    why =
      "no Node 22.12 or newer qualified (none on PATH, and the running Node cannot be recorded)";
  }
  console.error(
    `[Tandem] Claude Code's 'tandem' entry stays direct HTTP: ${why}. ` +
      "Run 'tandem doctor' (desktop: Settings → About → Copy Diagnostics) for what that costs.",
  );
}

export function buildMcpEntries(
  channelPath: string,
  opts: BuildMcpEntriesOptions = {},
): McpEntries {
  const isDesktop = opts.targetKind === "claude-desktop";

  let tandemEntry: McpEntry;
  if (isDesktop) {
    const env = bridgeEnv(opts.token);
    // Resolution stays INSIDE this branch. Claude Code's entry has its own,
    // stricter resolver below (system Node first, durable halves only, never
    // an npx floor), so the Desktop resolver must not be hoisted over both.
    tandemEntry = buildStdioTandemEntry(env, opts);
  } else {
    // Claude Code: the stdio bridge where both halves are durable, so the
    // terminal's Claude Code session id reaches the server (ADR-045 decision
    // 6, amended for #2358 PR 2b). Never an `npx` floor here: it would cost a
    // registry round-trip per terminal start and fail offline, so a Claude
    // Code entry that cannot be a durable bridge stays direct HTTP.
    const bridge = opts.targetKind === "claude-code" ? resolveClaudeCodeBridge() : null;
    if (bridge !== null) {
      tandemEntry = { command: bridge.command, args: [bridge.script], env: bridgeEnv(opts.token) };
    } else {
      if (opts.targetKind === "claude-code") warnClaudeCodeHttpFallback();
      tandemEntry = { type: "http", url: `${MCP_URL}/mcp` };
      if (opts.token) {
        tandemEntry.headers = { Authorization: `Bearer ${opts.token}` };
      }
    }
  }
  const entries: McpEntries = { tandem: tandemEntry };

  if (opts.withChannelShim) {
    const shimEnv: Record<string, string> = { TANDEM_URL: MCP_URL };
    if (opts.token) {
      shimEnv.TANDEM_AUTH_TOKEN = opts.token;
    }
    entries["tandem-channel"] = {
      command: opts.nodeBinary ?? resolveNodeBinary(),
      args: [channelPath],
      env: shimEnv,
    };
  }
  return entries;
}

export type TargetKind = "claude-code" | "claude-desktop";

export interface DetectedTarget {
  label: string;
  configPath: string;
  kind: TargetKind;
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

  // `lstat` a path that may not exist yet (e.g., apply will create the
  // parent dir). Walk up until we find an existing ancestor and validate
  // there — if any walked-through component is a symlink, fail.
  //
  // `lstatSync` alone, never `existsSync` first: `existsSync` FOLLOWS a
  // reparse point at `cursor`, so a junction planted as the path itself (a
  // `%APPDATA%` folder pointed at `\\host\share`, say) was traversed — an SMB
  // call — before the symlink test below could refuse it (#2143 review). Any
  // `lstat` failure reads as "not there" and the walk moves up to validate the
  // parent; the write that follows fails on its own if the path really is
  // unreadable. A dangling link at the path, which `existsSync` reported as
  // absent and walked past, is now refused as the symlink it is.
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

/**
 * MSIX package families that match Claude's installer. Anchored on both ends.
 * Every config WRITE (setup, the wizard, rotate-token, the boot repair) is
 * confined to these.
 */
export const MSIX_PACKAGE_PATTERN = /^Claude_[A-Za-z0-9]+$/;

/**
 * MSIX package-name prefixes a REMOVAL pass must reach: the Cowork scans'
 * set, publisher-anchored, never a bare `includes("Claude")`, because a
 * foreign package could stage the sessions layout in its own container.
 *
 * Deliberately wider than {@link MSIX_PACKAGE_PATTERN}. A removal pass must
 * be as wide as everywhere a Tandem entry could have ended up: the desktop's
 * Cowork installer writes under `AnthropicPBC.Claude*`, and a Claude Desktop
 * re-published under that name could carry its config, Tandem's entry
 * included, with it. Setup never writes there (#2144, decided by Bryan
 * 2026-10-06: widen removal only).
 *
 * The TS twin of `is_claude_package_name` in
 * `src-tauri/src/cowork_workspace_scan.rs`. Drift between the two is what
 * #2136 was, so `tests/build/cowork-scan-alignment.test.ts` reads the Rust
 * source and fails when they disagree, and also pins
 * {@link MSIX_PACKAGE_PATTERN} as a subset of these.
 */
export const CLAUDE_PACKAGE_PREFIXES = ["Claude_", "AnthropicPBC.Claude"] as const;

/**
 * A bare prefix match, equal to the Rust scan's. Safe for a name read from
 * `readdir`, which is always a single path component.
 */
export function isClaudePackageName(name: string): boolean {
  return CLAUDE_PACKAGE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export interface DetectOptions {
  /**
   * Redirect every detected path under this root. **Total**: on win32 it also
   * overrides `%APPDATA%` for the Claude Desktop target — see the note in
   * `detectTargets`. Anything less is a foot-gun, because the guard downstream
   * (`assertPathSafe`) validates against the process's real home and therefore
   * waves through the very path the override was meant to avoid.
   */
  homeOverride?: string;
  /** Explicit `%APPDATA%` root; wins over both `homeOverride` and the env var. */
  appDataOverride?: string;
  localAppDataOverride?: string;
  /**
   * Override `process.platform` for the platform-branching parts of detection:
   * the Claude Desktop config path and the Windows-only MSIX walk.
   *
   * **This is what makes the Windows path guards testable on Linux CI, and
   * without it two of them are pinned by tests that cannot fail (#1417).**
   * `claudeDesktopConfigPath` ignores `appDataOverride` off win32 by design, so
   * on a Linux runner a UNC `appDataOverride` silently derives
   * `~/.config/claude/…` — a clean local path. The screen never runs, the
   * "no claude-desktop target" assertion passes because the posix file merely
   * does not exist, and `not.toHaveBeenCalledWith(…"attacker")` is vacuous.
   * Deleting the screen it pins left the suite green.
   *
   * Production callers must not pass this. It exists so the guard is exercised
   * on every runner rather than only on a maintainer's Windows box.
   */
  platformOverride?: NodeJS.Platform;
  force?: boolean;
}

/**
 * Is `p` a reparse point (junction / symlink)? Fail-closed: an unreadable path
 * counts as one, because "I could not tell" must not license a descent.
 *
 * `lstatSync` deliberately, never `statSync` — `stat` follows, which is the
 * whole bug (#1417). The async twin of this rule is `readdirNoFollow` in
 * `src/cli/uninstall-scrub.ts`; the two cannot share an implementation because
 * `detectTargets` is synchronous, but they must not diverge in behaviour.
 */
/** `p` does not exist (`lstat` answers ENOENT); any other error is not "missing". */
function isMissing(p: string): boolean {
  try {
    lstatSync(p);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function isReparsePoint(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return true;
  }
}

/**
 * Walk `root` down through `segments`, refusing at the first reparse point.
 *
 * The sync twin of `descendNoFollow` in `src/cli/uninstall-scrub.ts`, and it
 * exists for the same reason: `lstat` declines to follow only the *last*
 * component, so screening the leaf of a multi-segment `join` checks one level
 * and silently traverses the rest (#1417). Returns the assembled path, or null
 * if any level refused.
 *
 * The two cannot share an implementation across the sync/async boundary. They
 * are deliberately NOT claimed to be behaviourally identical — this one is used
 * for detection and returns null where the async one also reports a reason to
 * an uninstall log — but the reparse rule itself must stay the same.
 */
function descendNoFollowSync(root: string, segments: readonly string[]): string | null {
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    if (isReparsePoint(current)) return null;
  }
  return current;
}

/** Called with the path and a reason when detection refuses a config leaf. */
export type LeafRefusedCallback = (path: string, reason: string) => void;

/** Leaves already reported on stderr this process: `detectTargets` runs on
 * every boot sweep and every wizard poll, so a persistent link would otherwise
 * print the same line on each. The callback still fires every time. */
const reportedRefusedLeaves = new Set<string>();

/**
 * Is there a regular file at `p`, judged WITHOUT following a link at the leaf
 * (#2163)?
 *
 * `existsSync` follows a link at the leaf. A directory junction needs no
 * privilege and can sit at a file's name, so on a junction pointed at a share
 * the existence probe alone is an SMB touch. `lstatSync` does not follow the
 * final component, so a link, a junction or anything that is not a regular file
 * reads as "not present" and is logged (path only, never contents). ENOENT and
 * ENOTDIR stay silent: they are the ordinary not-installed case.
 *
 * The sync, detection-side twin of the leaf half of `screenPluginFile` in
 * `src/cli/uninstall-scrub.ts`.
 *
 * **Leaf only.** The folders above it are screened only where the caller walks
 * them with {@link descendNoFollowSync} (the MSIX branch). The `%APPDATA%`
 * branch does not, so an `lstat` of its leaf still traverses a junction planted
 * at `%APPDATA%\Claude` (#2163 follow-up). **Residual:** Node has no no-follow
 * open on Windows, and `readExistingTandemEntries` later `stat`s and reads a
 * detected path, following a link swapped in after this probe; this narrows
 * that window rather than closing it. Writes are guarded separately by
 * {@link assertPathSafe}, which refuses a symlinked config.
 */
function configFilePresentNoFollow(p: string, onRefused?: LeafRefusedCallback): boolean {
  const refuse = (reason: string): false => {
    if (!reportedRefusedLeaves.has(p)) {
      reportedRefusedLeaves.add(p);
      console.error(`[Tandem] ${reason}: ${p}; Claude Desktop will not be detected there.`);
    }
    onRefused?.(p, reason);
    return false;
  };
  let st: Stats;
  try {
    st = lstatSync(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    return refuse(`Cannot inspect (${code ?? "unknown error"})`);
  }
  if (st.isSymbolicLink()) {
    // Worded for the POSIX dotfile user too: a symlinked config was never
    // writable, because `assertPathSafe` refuses it.
    return refuse(
      "Refusing to follow a link or reparse point (Tandem never writes through a linked config)",
    );
  }
  if (!st.isFile()) return refuse("Not a regular file");
  return true;
}

/**
 * Why detection will refuse to look at all, or `null` if it will proceed.
 *
 * **Exported so callers can distinguish "refused" from "nothing installed",
 * which `detectTargets` alone cannot express (#1417).** Both produce an empty
 * target list, and the two want opposite advice: `tandem setup --apply`'s
 * standard hint is to retry with `--force`, which cannot possibly help here
 * because the refusal happens before any `force` branch is reached. Callers
 * that print remedies MUST ask this first, or they send the user in a circle.
 *
 * The screen itself is on the ROOTS rather than on a derived path. Every
 * `existsSync` / `readdirSync` in `detectTargets` hangs off `home` or
 * `%LOCALAPPDATA%`, and on Windows those calls perform the SMB handshake that
 * leaks an NTLM hash — so screening one derived path would leave its siblings
 * open, and would leave the function reading as "that line was reviewed"
 * rather than "this function is safe". Both roots are redirectable to a share
 * by enterprise folder redirection: the compatibility trade-off recorded on
 * {@link assertPathSafe}.
 */
export function detectionRefusal(opts: DetectOptions = {}): string | null {
  return rejectUnsafeWindowsPrefix(clientConfigHomeOverride(opts.homeOverride) ?? homedir());
}

/** Every config Tandem may WRITE its entries into. */
export function detectTargets(opts: DetectOptions = {}): DetectedTarget[] {
  return detectWith(opts, (name) => MSIX_PACKAGE_PATTERN.test(name));
}

/**
 * Every config a Tandem entry may have to be REMOVED from: {@link detectTargets}
 * plus MSIX packages under the wider {@link CLAUDE_PACKAGE_PREFIXES}.
 *
 * A separate function rather than a `DetectOptions` flag, because options
 * objects are forwarded whole (`readExistingTandemEntries` does), and a flag
 * would ride along into a write path. Only the uninstall scrub may import
 * this; `tests/server/integrations/detect-removal-seam.test.ts` pins that.
 */
export function detectRemovalTargets(
  opts: DetectOptions = {},
  onLeafRefused?: LeafRefusedCallback,
): DetectedTarget[] {
  return detectWith(opts, isClaudePackageName, onLeafRefused);
}

/**
 * `onLeafRefused` is positional rather than a `DetectOptions` field for the
 * same reason {@link detectRemovalTargets} is its own function: options objects
 * are forwarded whole. It lets the uninstall scrub record a refused Claude
 * Desktop config in its own log and warning count (#2163); `console.error`
 * alone would leave that run reading `0 warning(s)` with an entry left behind.
 */
function detectWith(
  rawOpts: DetectOptions,
  isMsixPackage: (name: string) => boolean,
  onLeafRefused?: LeafRefusedCallback,
): DetectedTarget[] {
  // The test-only client-config home is folded in HERE, once, so every path
  // below — Claude Code, Claude Desktop (where `homeOverride` beats
  // `%APPDATA%`), and the MSIX walk — derives from it.
  const opts: DetectOptions = {
    ...rawOpts,
    homeOverride: clientConfigHomeOverride(rawOpts.homeOverride),
  };
  const home = opts.homeOverride ?? homedir();
  const targets: DetectedTarget[] = [];

  const homeRejection = detectionRefusal(opts);
  if (homeRejection !== null) {
    console.error(`[Tandem] home directory rejected (${homeRejection}); detecting nothing`);
    return targets;
  }

  // Claude Code — cross-platform.
  // MCP servers are configured in ~/.claude.json under the "mcpServers" key.
  // Detect if the file exists OR if ~/.claude directory exists (Claude Code is installed).
  // With --force, always include regardless.
  const claudeCodeConfig = claudeCodeConfigPath({ homeOverride: opts.homeOverride });
  const claudeCodeDir = join(home, ".claude");
  if (opts.force || existsSync(claudeCodeConfig) || existsSync(claudeCodeDir)) {
    targets.push({ label: "Claude Code", configPath: claudeCodeConfig, kind: "claude-code" });
  }

  // Claude Desktop — platform-specific.
  // Only detect if the config file already exists (user has launched Desktop at least once).
  // With --force, always include.
  // The platform switch (including the `homeOverride`-beats-%APPDATA%
  // containment rule) lives in the shared leaf so `tandem doctor` inspects the
  // exact file this writes. Do not reinline it — a second copy is how the
  // diagnosis drifts from the write target.
  const desktopConfig: string = claudeDesktopConfigPath({
    homeOverride: opts.homeOverride,
    appDataOverride: opts.appDataOverride,
    platformOverride: opts.platformOverride,
  });

  // The second root: `%APPDATA%` is its own env var, so the `home` screen above
  // does not cover this branch. Screened on the derived path rather than the raw
  // variable because the platform switch lives behind `claudeDesktopConfigPath`
  // and only some platforms consult `%APPDATA%` at all.
  const desktopPrefixRejection = rejectUnsafeWindowsPrefix(desktopConfig);
  if (desktopPrefixRejection !== null) {
    console.error(`[Tandem] Claude Desktop config path rejected: ${desktopPrefixRejection}`);
  } else if (opts.force || configFilePresentNoFollow(desktopConfig, onLeafRefused)) {
    targets.push({ label: "Claude Desktop", configPath: desktopConfig, kind: "claude-desktop" });
  }

  // Claude Desktop (MSIX) — Windows only.
  // MSIX-packaged installs (Microsoft Store) redirect %APPDATA% to a per-package
  // LocalCache dir. The config lives under %LOCALAPPDATA%\Packages\Claude_*\
  // LocalCache\Roaming\Claude\. Multiple package families may exist.
  // For writes the package name is constrained to `Claude_[A-Za-z0-9]+` so an
  // attacker can't smuggle a write target through a hand-crafted package
  // directory like `Claude_../../Windows/System32` (the path constructor would
  // reject such a name on most platforms but we belt-and-suspender). The
  // removal filter is wider; see `detectRemovalTargets`.
  if ((opts.platformOverride ?? process.platform) === "win32") {
    // A home override (a test's, or the test-only client-config home) wins
    // over `%LOCALAPPDATA%` exactly as it wins over `%APPDATA%` above:
    // otherwise a redirected run would still walk the developer's REAL MSIX
    // packages and write a fixture into a live Claude Desktop config.
    const localAppData =
      opts.localAppDataOverride ??
      (opts.homeOverride ? join(home, "AppData", "Local") : undefined) ??
      process.env.LOCALAPPDATA ??
      join(home, "AppData", "Local");
    // Verify LOCALAPPDATA resolves under home. An attacker who controls env
    // could otherwise redirect us to write under any directory.
    try {
      assertPathSafe(localAppData, { allowedRoots: [home] });
    } catch (err) {
      // Never silent. Since #1417 this guard's first statement is a strict UNC
      // and extended-length screen, so a value that used to reach the readdir
      // now stops here — and the symptom is "MSIX Claude Desktop was not
      // detected", which is indistinguishable from "not installed" unless the
      // reason is written down.
      const reason = pathRejectionReason(err);
      console.error(`[Tandem] %LOCALAPPDATA% rejected (${reason}); skipping MSIX detection`);
      return targets;
    }
    const packagesDir = join(localAppData, "Packages");
    try {
      // (#1417) `readdirSync` and `existsSync` FOLLOW reparse points, and this
      // walks the same `%LOCALAPPDATA%\Packages\Claude_*` tree that
      // `findCoworkWorkspaces` walks (one of its two roots) — the tree the
      // reachable instance of #1417 was found in. A junction planted at either
      // level by any process running
      // as the user redirects the call to a share. `lstatSync` does not follow,
      // so screening each level before reading it is what closes the window;
      // the env-var screen above cannot, because the hostile part of the path is
      // on disk rather than in the variable.
      // Logged and returned rather than thrown — the catch below means "no MSIX
      // install", and routing a security refusal into it would report the
      // attack this function exists to stop as an ordinary absence. It is also
      // what keeps this in step with the async twin, which logs.
      // No `Packages` folder is the ordinary no-MSIX case, not a refusal: say
      // nothing (#2358 PR 2b review, where the old message read as an attack on
      // every Windows test home and every profile without one).
      if (isMissing(packagesDir)) return targets;
      if (isReparsePoint(packagesDir)) {
        console.error(
          `[Tandem] Refusing to enumerate ${packagesDir}: reparse point or unreadable. ` +
            "MSIX Claude Desktop will not be detected.",
        );
        return targets;
      }
      const entries = readdirSync(packagesDir);
      const matching = entries.filter(isMsixPackage);
      for (const pkg of matching) {
        if (isReparsePoint(join(packagesDir, pkg))) {
          // Named, because with two packages installed one silently vanishing
          // from the wizard while the other does not is the most confusing
          // possible presentation.
          console.error(`[Tandem] Skipping ${pkg}: reparse point or unreadable.`);
          continue;
        }
        // Every component, not the join: `existsSync` on the assembled path
        // would traverse — and follow — `LocalCache`, `Roaming` and `Claude`,
        // all user-writable. `lstatSync` declines to follow only the FINAL
        // component, so screening the leaf alone checks one level of four.
        const configDir = descendNoFollowSync(join(packagesDir, pkg), [
          "LocalCache",
          "Roaming",
          "Claude",
        ]);
        if (configDir === null) {
          console.error(`[Tandem] Skipping ${pkg}: reparse point below the package root.`);
          continue;
        }
        const msixConfig = join(configDir, "claude_desktop_config.json");
        if (opts.force || configFilePresentNoFollow(msixConfig, onLeafRefused)) {
          const suffix = matching.length > 1 ? ` (${pkg.slice(0, 12)}…)` : "";
          targets.push({
            label: `Claude Desktop MSIX${suffix}`,
            configPath: msixConfig,
            kind: "claude-desktop",
          });
        }
      }
    } catch {
      // %LOCALAPPDATA%\Packages doesn't exist or isn't readable — not an MSIX install
    }
  }

  return targets;
}

// The `claude` binary probe moved to a shared built-ins-only leaf so
// `tandem doctor` can reuse it without importing apply.ts's server-coupled
// deps. Re-exported here so existing importers (install-claude-cli, api-routes,
// tests) keep their `./apply.js` import path.
export {
  type DetectClaudeCliOptions,
  detectClaudeCli,
  isBareNameLaunchable,
} from "../../shared/integrations/detect-claude-cli.js";

import { isFlushUnsupported } from "../file-io/flush-unsupported.js";

/**
 * Atomic write: write to a temp file in the SAME directory as the destination,
 * tighten its mode/DACL, then rename. Same-directory tempfile avoids EXDEV
 * errors when `%TEMP%` and `%APPDATA%` are on different drives.
 *
 * Sequence (security-load-bearing):
 * 1. Write tempfile. On Windows the tempfile inherits its parent dir's
 *    DACL (`homedir()` is OS-restricted by default to user + SYSTEM +
 *    Administrators); on POSIX it lands at `0o666 & ~umask` (typically
 *    `0o644` — world-readable, hence step 2's chmod).
 * 2. Tighten on the tempfile:
 *    - Windows: `setRestrictiveAcl` breaks inheritance and grants Full
 *      Control to the current user's SID only, then self-verifies via
 *      SDDL read. The verify is load-bearing — icacls exits 0 even when
 *      "Failed processing N files".
 *    - POSIX: `chmod(tmp, 0o600)` — user-only read/write.
 * 3. Rename tempfile to dest. The kernel preserves mode (POSIX) and DACL
 *    (Windows `MoveFileEx`) across the rename, so the tightened
 *    permissions survive into the destination.
 * 4. On cleanup failure after a write/ACL/rename error, the original
 *    failure propagates with the cleanup error attached via `cause` so
 *    operators can diagnose a leaked tempfile or dest from a single log
 *    line rather than chasing a stray `console.error`.
 */
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("The operation was aborted", "AbortError");
  }
}

/**
 * What the boot sweep re-checks before it commits (#2358 PR 2b): the config's
 * modification time (nanoseconds), size and inode, taken from the SAME file
 * handle the sweep read through, and the bytes it read.
 *
 * Claude Code rewrites `~/.claude.json` itself (per-project history), and the
 * sweep — which from PR 2b fires once on every install, to migrate the entry —
 * writes back the whole root it read. Re-checking immediately before the rename
 * narrows the lost-update window to the moment between that check and the
 * rename; it does not close it (Node has no compare-and-swap rename). The bound
 * is recorded on #1599 in `docs/security.md`.
 */
export interface FileStamp {
  mtimeNs: bigint;
  size: bigint;
  ino: bigint;
  /** The bytes read. Compared only when the metadata matches, to catch a
   *  same-size rewrite inside one coarse timestamp tick. */
  bytes: Buffer;
}

/** The config changed between the sweep's read and its commit; nothing was written. */
export class ConfigChangedError extends Error {
  override readonly name = "ConfigChangedError";
  constructor(readonly path: string) {
    super(`config changed while Tandem was updating it: ${path}`);
  }
}

/**
 * **Callers of this helper race each other across processes, and that is an
 * ACCEPTED risk, not an oversight.** The read-modify-write cycles around it
 * take no cross-process lock, so a concurrent `tandem setup --apply`,
 * `tandem rotate-token` or boot sweep can silently revert another's change.
 * Accepted by Bryan on 2026-08-24, tracked as #1599, with the full bound (it
 * differs between the rotation and uninstall cases) and the conditions that
 * void the acceptance in `docs/security.md` under "Accepted (bounded)".
 *
 * Adding another caller widens that accepted scope, and
 * `tests/docs/config-writer-set-claims.test.ts` will fail until you say so
 * deliberately. Do not add a lock here without reopening the decision first.
 */
async function atomicWrite(
  content: string,
  dest: string,
  opts: {
    signal?: AbortSignal;
    /** Refresh-only guard: do not recreate a destination removed mid-operation. */
    requireExistingDest?: boolean;
    /**
     * Sweep-only guard (#2358 PR 2b): the destination's stamp when it was read.
     * Re-checked immediately before the rename; a mismatch abandons the write
     * with {@link ConfigChangedError}. See {@link FileStamp}.
     */
    expectUnchanged?: FileStamp;
    /** Test-only seam immediately before the refresh commit guard. */
    beforeCommitForTests?: () => Promise<void>;
    /**
     * Sweep-only (#2358 PR 2b): a temp file {@link prepareAtomicTmp} already
     * created and restricted beside `dest`. Its content is written through its
     * held handle and its ACL step is skipped (done before the caller's read),
     * so the read-to-rename window holds no ACL work. This call owns it: every
     * path closes the handle, and every failure removes the file.
     */
    preparedTmp?: PreparedTmp;
    /**
     * Set to `performance.now()` at the moment `dest` was, or may have been,
     * changed: after the rename, or before the EXDEV fallback's copy. Unset
     * means nothing reached `dest`.
     */
    committed?: { at?: number };
  } = {},
): Promise<void> {
  const { signal } = opts;
  /** The `expectUnchanged` re-check, by path: throws ConfigChangedError on a change. */
  const recheckUnchanged = async (): Promise<void> => {
    const was = opts.expectUnchanged;
    if (was === undefined) return;
    const st = await stat(dest, { bigint: true });
    const unchanged =
      st.mtimeNs === was.mtimeNs &&
      st.size === was.size &&
      st.ino === was.ino &&
      (await readFile(dest)).equals(was.bytes);
    if (!unchanged) throw new ConfigChangedError(dest);
  };
  if (signal?.aborted && opts.preparedTmp !== undefined) {
    // This call owns the prepared temp on every path, this one included.
    await discardPreparedTmp(opts.preparedTmp);
  }
  throwIfAborted(signal);
  const tmp = opts.preparedTmp?.path ?? setupTmpPath(dest);
  if (opts.preparedTmp !== undefined) {
    const { handle } = opts.preparedTmp;
    try {
      await writeAllThrough(handle, Buffer.from(content, "utf-8"));
      try {
        await handle.sync();
      } catch (syncErr) {
        // As below: a filesystem that refuses fsync gets an unflushed write.
        if (!isFlushUnsupported(syncErr)) throw syncErr;
      }
      await handle.close();
    } catch (writeErr) {
      await handle.close().catch(() => {});
      await unlinkOrLeak(tmp, writeErr);
      throw writeErr;
    }
  } else {
    // mode at create, not chmod-after: on POSIX a plain writeFile lands at
    // 0o666 & ~umask, leaving sibling vendors' tokens world-readable until the
    // tighten below. Windows ignores mode (the ACL step is the protection).
    // `flush`: durable before the rename publishes it; a filesystem that refuses
    // fsync falls back to an unflushed write, as `atomicWrite` does.
    for (const flush of [true, false]) {
      try {
        await writeFile(tmp, content, { encoding: "utf-8", mode: 0o600, signal, flush });
        break;
      } catch (writeErr) {
        if (flush && isFlushUnsupported(writeErr)) continue;
        await unlinkOrLeak(tmp, writeErr);
        throw writeErr;
      }
    }
  }

  try {
    if (opts.preparedTmp !== undefined) {
      // Restricted at prepare, before the caller's read; nothing reopened it.
    } else if (process.platform === "win32") {
      await setRestrictiveAcl(tmp, { signal });
    } else {
      throwIfAborted(signal);
      await chmod(tmp, 0o600);
    }
    // The deadline may have fired while the ACL/chmod was in flight. Never
    // cross the commit boundary after cancellation: the stale destination is
    // safer than a late replacement racing server readiness.
    throwIfAborted(signal);
  } catch (tightenErr) {
    await unlinkOrLeak(tmp, tightenErr);
    throw tightenErr;
  }

  try {
    if (process.env.VITEST === "true") await opts.beforeCommitForTests?.();
    throwIfAborted(signal);
    if (opts.requireExistingDest) await stat(dest);
    // By PATH, never a retained handle: a rename-replace since the read is
    // exactly what must be seen. One extra read, on boots that write at all.
    await recheckUnchanged();
    throwIfAborted(signal);
  } catch (commitGuardErr) {
    await unlinkOrLeak(tmp, commitGuardErr);
    throw commitGuardErr;
  }

  try {
    const replace = () => rename(tmp, dest);
    if (opts.preparedTmp !== undefined) {
      // A prepared temp is closed milliseconds before this rename (its ACL
      // step ran before the caller's read), so on Windows an antivirus
      // scan-on-close can still hold it: retry the transient refusals. But a
      // refusal can also mean Claude Code has the CONFIG open to write it, and
      // a retry after that write finished would replace it with content built
      // from the older read (#2358 PR 2b review of 8c8d211, H1). So every retry
      // re-runs the re-check first, and a change throws ConfigChangedError,
      // which the sweep retries from a fresh read. Unprepared temps keep a
      // single try: their ACL step runs between the close and the rename.
      await withTransientRenameRetry(replace, { beforeRetry: recheckUnchanged });
    } else {
      await replace();
    }
    if (opts.committed) opts.committed.at = performance.now();
  } catch (err) {
    // EXDEV: cross-device link — fall back to copy + delete. The copy
    // preserves the source mode on POSIX (file is created via copyFile's
    // default which honors the source's mode bits); on Windows the
    // destination DACL is recomputed from the dest dir, so we re-run
    // setRestrictiveAcl on the dest after the cross-device copy.
    if ((err as NodeJS.ErrnoException).code === "EXDEV") {
      if (opts.committed) opts.committed.at = performance.now();
      try {
        await copyFile(tmp, dest);
      } catch (copyErr) {
        await unlinkOrLeak(tmp, copyErr);
        throw copyErr;
      }
      await unlinkOrLeak(tmp, err);
      if (process.platform === "win32") await setRestrictiveAcl(dest);
      else await chmod(dest, 0o600);
    } else {
      await unlinkOrLeak(tmp, err);
      throw err;
    }
  }

  // Both success paths reach here (the rename, and the EXDEV copy fallback);
  // every failure path above re-throws first. See `sweepStaleSetupTemps` for
  // why this can never fail the write it follows.
  await sweepStaleSetupTemps(dirname(dest));
}

/** The temp `atomicWrite` renames over `dest`; {@link SETUP_TMP_NAME} matches it. */
function setupTmpPath(dest: string): string {
  return join(dirname(dest), `.tandem-setup-${randomUUID()}.tmp`);
}

/** A temp file made ready before its content is known (#2358 PR 2b). */
export interface PreparedTmp {
  readonly path: string;
  readonly handle: FileHandle;
}

/**
 * Create `atomicWrite`'s temp file for `dest` now, empty, exclusively and
 * restricted (POSIX 0600; on Windows the restrictive DACL), keeping its handle
 * open for the content. The boot sweep calls this before its authoritative
 * read, so the Windows ACL step (an icacls run and a PowerShell verify) is
 * outside the window that read opens. Same name shape as every other
 * `atomicWrite` temp, so {@link sweepStaleSetupTemps} reaps one a killed run
 * leaves. Exported for the Windows ACL proof spec.
 */
export async function prepareAtomicTmp(dest: string): Promise<PreparedTmp> {
  const path = setupTmpPath(dest);
  const handle = await promises.open(path, "wx", 0o600);
  try {
    if (process.platform === "win32") await setRestrictiveAcl(path);
    else await handle.chmod(0o600);
  } catch (err) {
    await handle.close().catch(() => {});
    await unlinkOrLeak(path, err);
    throw err;
  }
  return { path, handle };
}

/** Close and remove a prepared temp that was never handed to `atomicWrite`. */
async function discardPreparedTmp(prepared: PreparedTmp): Promise<void> {
  await prepared.handle.close().catch(() => {});
  await unlink(prepared.path).catch(() => {});
}

/** Orphaned setup temps older than this are swept. */
const SETUP_TMP_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Anchored, and that is the safety boundary (#1823 item 6).
 *
 * `^...$` with the UUID shape `atomicWrite` actually generates — never a
 * `startsWith(".tandem-setup-")`, because these temps live in `$HOME`, the
 * Claude Desktop config dir and `~/.claude/skills/tandem/`, beside other
 * vendors' files. A loose pattern deleting someone else's `.tandem-setup-*`
 * lookalike is the failure this shape exists to prevent.
 */
const SETUP_TMP_NAME = /^\.tandem-setup-[0-9a-f-]{36}\.tmp$/;

/**
 * Remove orphaned `.tandem-setup-*.tmp` files left in `dir`.
 *
 * Every error path in `atomicWrite` calls `unlinkOrLeak`, so an orphan means a
 * SIGKILL landed between the `writeFile` and the `rename`, or the unlink itself
 * failed. Nothing reaped them before this, and they can hold a bearer token.
 *
 * Two independent guards, because the destinations are shared directories:
 * the anchored {@link SETUP_TMP_NAME}, and a one-hour age gate so a
 * CONCURRENT `tandem setup --apply` or `tandem rotate-token` in the same
 * directory cannot have its in-flight temp deleted out from under it.
 *
 * **The whole sweep sits inside ONE total catch that can never re-throw**, and
 * that is load-bearing rather than defensive habit: `atomicWrite` re-throws
 * from every block and has no outer catch, its destinations include `$HOME`
 * (where `readdir` can answer EACCES), and `writeTargets` turns anything thrown
 * into `failures++` and a `✗` line. An unguarded janitorial scan could
 * therefore fail a `setup --apply` that had already written the config
 * successfully. Sweeping is best-effort; the write is not.
 *
 * Deliberately NOT an extension of `file-io/reaper.ts`: that reaper's swept-dir
 * list (annotations + sessions only, never user document dirs) is a stated
 * safety boundary, and these temps live outside it.
 */
async function sweepStaleSetupTemps(dir: string): Promise<void> {
  try {
    const cutoff = Date.now() - SETUP_TMP_MAX_AGE_MS;
    for (const name of await readdir(dir)) {
      if (!SETUP_TMP_NAME.test(name)) continue;
      const candidate = join(dir, name);
      // `stat` only the survivors: on a normal directory the filter matches
      // nothing and this costs one readdir.
      const { mtimeMs } = await stat(candidate);
      if (mtimeMs < cutoff) await unlink(candidate);
    }
  } catch {
    // Total, by construction. Never re-throws — see the docblock.
  }
}

/**
 * Attempt to delete `path` after a write/ACL/rename failure. On cleanup
 * success we just return; on cleanup failure we attach the cleanup error
 * as `cause` to the original failure (mutating `originalErr`) so operators
 * see a single composite log line rather than a free-floating
 * `console.error`. Bearer-token-bearing files that fail cleanup MUST be
 * surfaced, not silently logged.
 */
async function unlinkOrLeak(path: string, originalErr: unknown): Promise<void> {
  try {
    await unlink(path);
  } catch (cleanupErr) {
    if ((cleanupErr as NodeJS.ErrnoException).code === "ENOENT") return;
    if (originalErr instanceof Error && originalErr.cause === undefined) {
      (originalErr as { cause?: unknown }).cause = cleanupErr;
    }
    console.error(
      `  Warning: could not remove ${path} after a previous failure: ${
        (cleanupErr as Error).message
      }`,
    );
  }
}

/**
 * Apply explicit create/remove operations to a Claude config file.
 *
 * **Security gates (run before any read or write):**
 * - `assertPathSafe(configPath)` — symlink / outside-home rejection.
 * - A config over `MAX_CONFIG_BYTES` is refused unread
 *   (`ConfigRefusalError`, `CONFIG_TOO_LARGE`).
 * - Malformed JSON is REFUSED, not replaced (`CONFIG_MALFORMED`) — the file is
 *   left exactly as found. An empty file (or one holding only a BOM) is the
 *   one non-ENOENT input that still starts fresh.
 *
 * `applyConfig` writes both `ops.create` entries (merging into the existing
 * `mcpServers` object) and removes any key listed in `ops.remove`. Removal
 * is silent if the key was already absent. Callers state both intents
 * explicitly — no implicit "absent key implies remove".
 */
export async function applyConfig(configPath: string, opsIn: ApplyOps): Promise<void> {
  let ops = opsIn;
  // Security gate: refuse symlinks, refuse paths outside home/tmpdir.
  assertPathSafe(configPath);

  // Size guard runs before any read — fail closed on oversized files. ENOENT
  // falls through so fresh-install (no .claude.json yet) stays the common path.
  try {
    const { size } = statSync(configPath);
    if (size > MAX_CONFIG_BYTES) {
      throw new ConfigRefusalError(
        ERROR_CODE_CONFIG_TOO_LARGE,
        `${configPath} is ${size} bytes; refusing to read (cap: ${MAX_CONFIG_BYTES}).`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  // Read existing config or start fresh, with the decision made explicitly
  // rather than fallen into (#1802). Three outcomes:
  //
  //   - ENOENT → start fresh. This is the fresh-install path and the only one
  //     that legitimately creates the file. Every other I/O error (EACCES,
  //     EISDIR, disk) still propagates.
  //   - empty after the BOM strip → start fresh, with no backup. Nothing is
  //     lost, and backing a zero-byte file up preserves nothing anyway.
  //   - anything else that will not parse → REFUSE. `applyConfig` used to copy
  //     the file into `.broken-backups/` and then write a Tandem-ONLY config
  //     over it, reporting success — so a `~/.claude.json` that happened to be
  //     half-written (Claude Code's atomicity here is unknown; tmp.PID files
  //     have been seen in the wild) lost its project list, OAuth account,
  //     onboarding state and per-project allow-lists on the next wizard apply
  //     or boot sweep. `readConfigForMutation` already refuses the identical
  //     input, so the two reads now agree, and the shape gates just below have
  //     always refused rather than replaced.
  //
  // The zero-byte case leaves a real, untracked truncation window: a
  // non-atomic external writer doing `open(path, "w")` passes through zero
  // bytes and Tandem will write over it reporting success. Today's behaviour
  // is no better, so this is a residual rather than a regression.
  let existing: { mcpServers?: Record<string, McpEntry> } = {};
  let raw: string | null = null;
  try {
    raw = readFileSync(configPath, "utf-8");
  } catch (err) {
    // File doesn't exist yet — start fresh. Permission errors, disk errors,
    // etc. should not be silently swallowed.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  if (raw !== null) {
    // Strip a leading UTF-8 BOM (`﻿`) before JSON.parse. Some editors
    // (legacy Windows tooling, certain VS Code configs) write `.claude.json`
    // with a BOM; without this strip, `JSON.parse` throws `SyntaxError` and a
    // perfectly good file would be refused as malformed. The BOM is encoded as
    // the literal three bytes `EF BB BF` which Node's "utf-8" decoder surfaces
    // as a leading U+FEFF code point. The emptiness test runs AFTER the strip,
    // so a BOM-only file starts fresh rather than being refused.
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);

    // `/\S/.test`, not `raw.trim() !== ""`: identical predicate (JS `\s` is the
    // same code-point set `String.prototype.trim` strips) without allocating a
    // trimmed copy of a file that `MAX_CONFIG_BYTES` now permits to be 16 MiB.
    if (/\S/.test(raw)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // No parse detail in the message: V8 `SyntaxError` text embeds a
        // snippet of the source, and this file holds bearer tokens. Same rule
        // `readConfigForMutation` states.
        throw new ConfigRefusalError(
          ERROR_CODE_CONFIG_MALFORMED,
          `${configPath} is not valid JSON — refusing to rewrite it`,
        );
      }

      // Shape gate: the rewrite path spreads `existing.mcpServers` and
      // `existing` itself into the new config. If either is the wrong
      // shape, the spread produces a corrupted output (string-spread
      // yields `{0:'a',1:'b',...}`, array-spread yields numeric keys,
      // null-spread throws). Reject up-front so a legitimate-looking
      // config-shape mismatch never silently corrupts the user's file.
      //
      // `ConfigRefusalError`, not a bare `Error`, and the difference is the
      // whole point of #1802: a `[]`/`"x"`/`3` root parses fine, so nothing
      // above raises, and a bare throw reaches the two callers as an
      // unclassified failure — the wizard renders `WRITE_FAILED` ("check it
      // isn't open in another program", of a file nobody has open) and the CLI
      // prints "Check file permissions" for permissions that were never the
      // problem. Both are the dead-end remedies this issue exists to remove,
      // and the decision here is identical to the parse refusal above: leave
      // the file exactly as found. `CONFIG_MALFORMED` covers both because both
      // mean "this file is not a config Tandem can rewrite"; the reason is a
      // remedy class, not a parser verdict.
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new ConfigRefusalError(
          ERROR_CODE_CONFIG_MALFORMED,
          `${configPath} root is not a JSON object — refusing to rewrite`,
        );
      }
      const maybeServers = (parsed as Record<string, unknown>).mcpServers;
      if (
        maybeServers !== undefined &&
        (maybeServers === null || typeof maybeServers !== "object" || Array.isArray(maybeServers))
      ) {
        throw new ConfigRefusalError(
          ERROR_CODE_CONFIG_MALFORMED,
          `${configPath} mcpServers is not an object — refusing to rewrite`,
        );
      }
      existing = parsed as { mcpServers?: Record<string, McpEntry> };
    }
  }

  // Backup the existing config IFF the existing `mcpServers.tandem` entry
  // is non-default (user-customised URL or extra keys). Token rotation and
  // fresh-install runs would otherwise generate backup churn that buries
  // the one backup the user actually needs. The write happens BEFORE the
  // rewrite — atomicity invariant: if backup throws, the original is
  // untouched.
  ops = keepWorkingClaudeCodeBridge(ops, existing);
  const backupPath = await maybeBackupExistingConfig(configPath, existing, ops);
  if (backupPath && ops.onBackup) {
    // The onBackup callback is observational — a wizard push, a CLI
    // print, a telemetry hop. If the consumer throws, log it but DO
    // NOT abort the rewrite: doing so would orphan the just-written
    // backup file and leave the user's config un-applied, with no
    // user-visible explanation.
    try {
      ops.onBackup(backupPath);
    } catch (cbErr) {
      console.error(
        `  Warning: onBackup callback threw — continuing with rewrite: ${
          cbErr instanceof Error ? cbErr.message : cbErr
        }`,
      );
    }
  }

  const merged: Record<string, McpEntry> = {
    ...(existing.mcpServers ?? {}),
    ...ops.create,
  };
  // Explicit removals — silent if the key was already absent.
  for (const key of ops.remove) {
    // "create wins": never remove a key we're also creating this run. The
    // wizard builds `ApplyOps` directly from a user-confirmed diff and can
    // legitimately list the same key in both `create` and `remove`; without
    // this guard the channel shim we just registered would be deleted again.
    // Structural invariant for every flow — see #985.
    if (key in ops.create) continue;
    if (merged[key]) {
      console.error(`  Note: removed mcpServers.${key} from ${configPath}`);
    }
    delete merged[key];
  }
  const updated = { ...existing, mcpServers: merged };

  await mkdir(dirname(configPath), { recursive: true });
  await atomicWrite(JSON.stringify(updated, null, 2) + "\n", configPath);
}

export type RemoveEntriesResult =
  | ConfigReadRefusal
  | { status: "removed"; removed: RemovableEntry[] }
  | { status: "no-op" };

/** Why a config could not be opened for a non-destructive mutation. Shared so
 *  every such caller reports the same fixed reason strings. */
export type ConfigReadRefusal =
  | { status: "missing" }
  | { status: "skipped"; reason: "malformed-json" | "not-an-object" | "oversize" | "empty" };

export type ConfigReadResult =
  | ConfigReadRefusal
  /** Opened fine, but there is no `mcpServers` object to act on — absent, or
   *  present as a non-object. Both mean "nothing to do" for every mutation
   *  path, so this is an arm rather than a nullable field: it keeps callers to
   *  a single `status !== "ok"` pass-through and makes "ok but no servers"
   *  unrepresentable. */
  | { status: "no-op" }
  | {
      status: "ok";
      root: Record<string, unknown>;
      servers: Record<string, unknown>;
      /** The file as read — see {@link FileStamp}. */
      stamp: FileStamp;
    };

/** A config {@link readConfigForMutation} opened for a write. */
type OpenedConfig = Extract<ConfigReadResult, { status: "ok" }>;

/**
 * Open a client config for a NON-DESTRUCTIVE mutation.
 *
 * The single owner of the read-side rules that every such caller must obey,
 * because this file holds other vendors' entries and bearer tokens:
 *
 * - **Never create it.** ENOENT is `missing`, not "start fresh" — that
 *   distinction is what separates a repair from an overwrite. (`applyConfig`
 *   deliberately DOES create, which is why it does not use this.)
 * - **Never replace malformed JSON.** Refuse and leave it exactly as found.
 * - **Cap the read** at `MAX_CONFIG_BYTES` before touching the contents.
 * - **Strip a BOM**, which `JSON.parse` will not tolerate.
 * - **Screen emptiness after the BOM strip**, so a crash-truncated config is
 *   reported as `empty` rather than as malformed JSON. `applyConfig` and
 *   `readClaudeConfig` make the same distinction; the reasons a user is shown
 *   for one file must not differ by which surface found it.
 * - **Leak no parse detail.** V8 `SyntaxError` messages embed a snippet of the
 *   source, so reasons are fixed strings and never carry the error.
 *
 * Extracted because this preamble had been hand-copied and had already begun to
 * diverge; a hardening change applied to one copy and not the other fails
 * silently on someone's `~/.claude.json`. Two callers use it today
 * (`removeConfigEntries`, `refreshMcpEntryBinary`); `applyConfig` keeps its
 * own variant deliberately because it CREATES the file, and
 * `existing-config.ts` has a third, looser read this did not absorb. Async I/O so callers on the startup
 * path do not block the event loop on a multi-megabyte config.
 *
 * `servers` is `null` when `mcpServers` is absent or not an object — callers
 * treat that as "nothing to do", not as an error.
 */
export async function readConfigForMutation(configPath: string): Promise<ConfigReadResult> {
  assertPathSafe(configPath);

  // ONE handle for the size check, the stamp and the read (#2358 PR 2b): the
  // stamp must describe exactly the bytes parsed, or the sweep's pre-rename
  // re-check would compare against a file it never read. A rename-replace by
  // another writer after the `open` leaves this handle on the old inode, and
  // the re-check's fresh `stat` then sees the new one.
  let raw: string;
  let stamp: FileStamp;
  try {
    const handle = await open(configPath, "r");
    try {
      const st = await handle.stat({ bigint: true });
      if (st.size > BigInt(MAX_CONFIG_BYTES)) return { status: "skipped", reason: "oversize" };
      const bytes = await handle.readFile();
      stamp = { mtimeNs: st.mtimeNs, size: st.size, ino: st.ino, bytes };
      raw = bytes.toString("utf-8");
    } finally {
      await handle.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    throw err;
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);

  // Emptiness is its own reason, screened after the BOM strip exactly as
  // `applyConfig` and `readClaudeConfig` do. Without it `JSON.parse("")` threw
  // and a crash-truncated config was reported as `malformed-json` — the boot
  // sweep logged "Left Claude Code untouched (malformed-json)" for the same
  // file `tandem doctor` calls empty and `setup --apply` fixes outright, so the
  // two surfaces named different conditions and only one of them prescribed a
  // working remedy. The decision here is unchanged (touch nothing: there is no
  // `mcpServers` to repair, and this reader NEVER creates); only the reason the
  // user is shown is.
  if (!/\S/.test(raw)) return { status: "skipped", reason: "empty" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "skipped", reason: "malformed-json" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "skipped", reason: "not-an-object" };
  }

  const root = parsed as Record<string, unknown>;
  const servers = root.mcpServers;
  if (servers === null || typeof servers !== "object" || Array.isArray(servers)) {
    return { status: "no-op" };
  }
  // NOTE: `servers` is an interior pointer INTO `root`, not a copy. Callers
  // mutate through it and then serialize `root` — do not introduce a defensive
  // clone or a normalizing pass here without updating them, or every caller
  // will silently write back an unmodified config while still reporting
  // success.
  return { status: "ok", root, servers: servers as Record<string, unknown>, stamp };
}

/**
 * Remove Tandem's `mcpServers` keys from a client config — the uninstall
 * counterpart of `applyConfig`, sharing the same gates (`assertPathSafe`,
 * size cap, BOM strip) and the same `atomicWrite` 0o600/ACL hardening, but
 * with scrub semantics `applyConfig` deliberately does NOT have:
 * - never creates the file (`applyConfig` starts fresh on ENOENT);
 * - never rewrites when nothing matched (no churn of a file other vendors'
 *   tokens live in).
 *
 * `skipped` reasons are fixed strings — parse-error detail must never reach
 * the caller's log (V8 SyntaxError messages embed source snippets, and this
 * file holds bearer tokens).
 */
export async function removeConfigEntries(
  configPath: string,
  keys: RemovableEntry[],
): Promise<RemoveEntriesResult> {
  const opened = await readConfigForMutation(configPath);
  if (opened.status !== "ok") return opened;

  const map = opened.servers;
  const removed = keys.filter((key) => key in map);
  if (removed.length === 0) return { status: "no-op" };
  for (const key of removed) {
    delete map[key];
  }

  await atomicWrite(JSON.stringify(opened.root, null, 2) + "\n", configPath);
  return { status: "removed", removed };
}

/**
 * What {@link repairEntryInPlace} alone can return.
 *
 * Declared as the PRIMARY type, with the wide one composed from it below —
 * rather than the reverse, subtracting {@link ConfigReadRefusal} with `Exclude`.
 * Subtraction would work only by accident: `{status:"skipped"}` appears on both
 * sides with different `reason` literals, so the arm survives purely because the
 * literals do not overlap, and adding `"oversize"` to the refresh side would
 * silently delete it from the narrowed type — taking the exhaustiveness check
 * below with it, without a single error.
 *
 * The narrowing exists so that check can compile at all: the sweep's log block
 * used to end at `else if (status === "skipped")` with no `else`, so a status
 * nobody had handled would have rewritten the user's `~/.claude.json` in
 * complete silence.
 */
type EntryRepairResult =
  | { status: "no-op" }
  /** The recorded binary is gone and we have no better value to put there —
   *  see the `BARE_NODE` refusal in `refreshMcpEntryBinary`. */
  | { status: "skipped"; reason: "no-valid-replacement" }
  /** A bare-`npx` entry converged onto the absolute pair.
   *
   *  Its own status rather than a field on `"rewritten"`. It carries no
   *  `from`/`to`, because the thing it replaced was a bare name and not a path
   *  that moved, and a "repair kind" field would have had four values of which
   *  exactly one was ever read. */
  | { status: "converged" }
  /** `from`/`to` are null when only the SCRIPT path needed repair — the two are
   *  checked independently, so either can move without the other. */
  | { status: "rewritten"; from: string | null; to: string | null; scriptRefreshed: boolean };

export type RefreshNodeBinaryResult = ConfigReadRefusal | EntryRepairResult;

/**
 * Which entry key a refresh pass is operating on. Both carry an absolute Node
 * path plus an absolute script, and both can go stale the same ways.
 */
export type RefreshableEntryKey = "tandem" | "tandem-channel";

// `isOwnStdioBridgeScript` (whose argument is the difference between a repair
// and a clobber) lives in `shared/integrations/claude-code-entry.ts`.

/** What a refreshable key needs to know about itself. */
interface RefreshDescriptor {
  /** The script this key's entry should point at. A thunk, not a value: both
   *  bundles are module-level consts, and taking them eagerly here would freeze
   *  the table before the test seams can vary them. */
  script: () => string;
  /**
   * What is this entry, from an ownership standpoint?
   *
   * Replaces the old boolean `isOurs`. A boolean could only answer "ours to
   * repair?", so the npx-convergence case had nowhere to live in the table and
   * would have had to sit *above* the ownership gate — a second ownership rule
   * jumping over the one place ownership is supposed to be decided, defeating
   * the property this table's docblock claims for itself.
   *
   * REQUIRED, and a union rather than an optional flag: a third key cannot be
   * added without answering all three arms, which is the same reason `script`
   * and this column are not `??`-defaulted.
   */
  classify: (command: string, args: unknown) => "ours-node" | "npx-convergible" | "foreign";
}

/**
 * The two refreshable keys and everything that differs between them.
 *
 * A table rather than `if (entryKey === "tandem")` branches, because the pairing
 * of key→script is the one genuinely dangerous mistake available in this file:
 * pointing the `tandem` entry at `CHANNEL_DIST` would spawn the channel shim in
 * the bridge's place — a process starts, no tools appear, and every health check
 * reads green. Expressed as a table, that mispairing is unrepresentable in
 * production code instead of being warned about in a comment.
 *
 * It also forces the ownership question to be *answered* for each key rather
 * than inherited from whichever default a `??` happened to fall through to —
 * and a third key (`dist/monitor`, say) cannot be added without answering both
 * columns.
 */
const REFRESHABLE: Record<RefreshableEntryKey, RefreshDescriptor> = {
  tandem: {
    script: () => STDIO_BRIDGE_DIST,
    classify: (command, args) => {
      if (
        isValidNodeBinary(command) &&
        Array.isArray(args) &&
        typeof args[0] === "string" &&
        isOwnStdioBridgeScript(args[0])
      ) {
        return "ours-node";
      }
      if (command === "npx" && isCanonicalNpxStdioArgs(args)) return "npx-convergible";
      return "foreign";
    },
  },
  "tandem-channel": {
    // Tandem is the sole writer of this key, so any stale absolute path in it is
    // ours — the pre-existing rule, now stated rather than assumed.
    //
    // Never `"npx-convergible"`: convergence is a `tandem`-key rule, and only
    // that key's `classify` can return the arm that reaches it. An npx entry
    // under this key — `.claude-plugin/plugin.json` emits one — stays inert the
    // way it always has, because `isRecordedPathGone` exempts bare names for
    // both the command and the script half.
    script: () => CHANNEL_DIST,
    classify: () => "ours-node",
  },
};

/** Entry keys the boot sweep repairs, in the order it visits them. */
const REFRESHABLE_ENTRY_KEYS = Object.keys(REFRESHABLE) as RefreshableEntryKey[];

/**
 * Repair a `tandem` or `tandem-channel` entry whose recorded Node path has gone
 * stale.
 *
 * Writing an absolute Node path (see `node-binary.ts`) fixes a command that
 * could not be resolved — but it trades that for a path that can later stop
 * existing: a deleted nvm/fnm version, a Tauri update that relocates the
 * sidecar, macOS App Translocation, an AppImage's per-run mount, an
 * `npm uninstall -g`. Write-time validation cannot see any of those; only a
 * check at start can. Without this, the absolute-path change would swap one
 * silent failure for a worse one, since a dead absolute path can never recover
 * while a bare name might still resolve.
 *
 * Three shapes are deliberately left alone, and each would be a regression to
 * touch:
 *   - **HTTP entries** (the direct-HTTP Claude Code `tandem`) have no
 *     `command` → `no-op` here. Their migration onto the bridge is a separate
 *     branch of the boot sweep (`migrateHttpEntryInPlace`, #2358 PR 2b).
 *   - **A bare-`npx` fallback OUTSIDE the convergence rule's scope.** For the
 *     `tandem-channel` key, and for any `tandem` entry that fails one of
 *     {@link convergeNpxEntry}'s gates, the entry is left exactly as found.
 *     Note the mechanism, because it is easy to state wrongly: for
 *     `tandem-channel` it is `isRecordedPathGone` reporting `false` for a bare
 *     name; for `tandem` the entry never reaches that probe at all, because
 *     `classify` routes it away first. An *absolute* npx is a third case — it
 *     is probed, and if it is gone the entry is left visibly dead rather than
 *     silently downgraded, since substituting a Node binary would leave
 *     `<node> -y tandem-editor@x mcp-stdio`, which spawns nothing.
 *   - **A `tandem` entry that is not ours** — see {@link isOwnStdioBridgeScript}.
 *
 * Read-side rules (never create, never replace malformed JSON, no parse detail
 * in a log) are `readConfigForMutation`'s; this function owns only the decision
 * and the write. `deps` is a test seam; production wants the defaults.
 */
export async function refreshMcpEntryBinary(
  configPath: string,
  deps: RefreshDeps = {},
): Promise<RefreshNodeBinaryResult> {
  const opened = await readConfigForMutation(configPath);
  if (opened.status !== "ok") return opened;

  const { changed, result } = repairEntryInPlace(opened.servers, deps);
  if (changed) await atomicWrite(JSON.stringify(opened.root, null, 2) + "\n", configPath);
  return result;
}

interface RefreshDeps {
  probe?: (p: string) => boolean | null;
  resolveBinary?: () => string;
  /** Which entry to repair. Defaults to `tandem-channel` so the pre-existing
   *  call shape (and its suite) is unchanged. */
  entryKey?: RefreshableEntryKey;
  /** Override the script the entry should point at. Test seam only — production
   *  takes it from {@link REFRESHABLE}, where the key→script pairing cannot be
   *  got wrong. */
  script?: string;
  /** Which client config this entry lives in. Convergence is scoped to
   *  `claude-desktop` — see {@link convergeNpxEntry}. Undefined means "unknown
   *  target", which declines: only the sweep knows the kind, and only it should
   *  be able to unlock the branch. */
  targetKind?: TargetKind;
  /** Test seam for the durability gate. Production leaves it undefined and
   *  {@link isDurableScriptPath} decides.
   *
   *  Required as a seam, not a convenience: under vitest the real signal is
   *  computed from a checkout, so every positive-path case would be unwritable
   *  and the suite would silently test only refusals. */
  durable?: boolean;
  /**
   * For the `tandem` key on a `claude-code` target only: the bridge pair this
   * installed build would write ({@link resolveClaudeCodeBridge}), or null when
   * it would write none. Only the sweep supplies it. A Claude Code bridge entry
   * is repaired ONLY when this is non-null — a checkout or npx run never
   * repoints the user's terminal entry at its own throwaway paths — and its
   * Node is re-picked system-first (§3.6 "Re-picking Node").
   */
  claudeCodeBridge?: ClaudeCodeBridge | null;
}

/**
 * Is `script` in a layout durable enough to record in a file that outlives this
 * process?
 *
 * **Fails CLOSED**, and the cost matrix is why: declining leaves the user exactly
 * as they are today (a bare-`npx` entry, which `tandem doctor` now explains),
 * while converging onto an ephemeral path writes the *unrecoverable* failure mode
 * that `41a893a4` deliberately avoided. A gate whose unknown case takes the risky
 * branch is not a gate.
 *
 * Keyed on the path being WRITTEN, not on `PACKAGE_ROOT`. In the Tauri sidecar
 * `STDIO_BRIDGE_DIST` comes from the injected `TANDEM_STDIO_BRIDGE_DIST`,
 * resolved from the app's resource dir and unrelated to `PACKAGE_ROOT` — so
 * testing the latter would check the durability of a root we do not commit.
 *
 * **A positive allowlist of path shapes is not enough on its own, and an earlier
 * draft of this function proved it.** Matching `/node_modules/` admits
 * `~/.npm/_npx/<hash>/node_modules/tandem-editor/…`, which npm prunes — the exact
 * disposable layout the allowlist was chosen to exclude. Matching
 * `.app/Contents/` covers the macOS bundle and silently excludes the Windows and
 * Linux desktop installs, whose `resource_dir` is the Program Files directory or
 * `/usr/lib/<app>`, so the feature would have been dead on two of three
 * platforms with nothing saying so. Hence: disposable caches are excluded
 * FIRST, and the desktop case is recognised by provenance rather than by shape.
 *
 * The provenance test is `TANDEM_TAURI_SIDECAR` minus a dev checkout. The env var
 * alone is not sufficient — it is set on every sidecar spawn including
 * `cargo tauri dev`, where the bridge resolves inside the checkout — so the
 * `.git` ancestor walk is what separates an installed bundle from a developer
 * run, on every platform and without naming any install directory.
 *
 * The deeper fix, if this ever needs to be more precise: `resolve_stdio_bridge_dist`
 * in `src-tauri/src/lib.rs` already *knows* whether it returned the `resource_dir`
 * path or the `current_dir()` fallback, and throws that away. Injecting a
 * durability flag beside the path would replace this inference with the fact.
 */
export function isDurableInstallLayout(
  script: string,
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = existsSync,
  argv: readonly string[] = process.argv,
): boolean {
  // Translocation is THE durability failure this codebase has already been bitten
  // by, and it has a shared predicate. A quarantined `.app` runs from a randomized
  // read-only mount that is gone next launch, so a path recorded there works
  // exactly once.
  if (isAppTranslocatedPath(script)) return false;
  // A Linux AppImage's per-run mount (#2358 PR 2b): gone when Tandem quits,
  // so nothing may record a path inside it. `bridgeInstallKind` routes the
  // AppImage to its app-data copy instead.
  if (isAppImageMountPath(script, env)) return false;
  // Disposable one-shot caches, checked BEFORE the `node_modules` branch because
  // they live underneath one. This is the only blocklist here, and it is scoped
  // to a question the allowlist below cannot answer.
  if (/[/\\](_npx|dlx|\.bun)[/\\]/.test(script)) return false;
  // #2358 PR 2b: more one-shot runners (yarn berry's `xfs-*/dlx-<pid>`, older
  // pnpm's `dlx-<pid>`), and anything under a scratch root (`npm i --prefix
  // /tmp/x`). Recording one now rewrites the user's TERMINAL entry, one-way,
  // to a script that is deleted when the runner exits.
  if (/[/\\](?:xfs-[^/\\]+|dlx-\d+)[/\\]/.test(script)) return false;
  if (isScratchPath(script)) return false;
  if (/[/\\]node_modules[/\\]/.test(script)) return true;
  // Desktop provenance needs the sidecar's own argv flag as well as the
  // variable (#2358 PR 2b): the variable reaches every descendant, so alone it
  // let a checkout run from Tandem's Claude's shell pass as the installed app.
  if (env.TANDEM_TAURI_SIDECAR === "1" && isTauriSidecar(argv)) {
    return !hasGitAncestor(dirname(script), exists);
  }
  return false;
}

/**
 * Does `dir` or any ancestor contain a `.git`?
 *
 * `exists`, not `isDirectory`: in a git worktree or submodule `.git` is a FILE
 * holding a `gitdir:` pointer, and this repo uses worktrees — an `isDirectory`
 * test would wave a worktree through as an installed bundle.
 */
function hasGitAncestor(from: string, exists: (p: string) => boolean): boolean {
  let dir = from;
  for (;;) {
    if (exists(join(dir, ".git"))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * Converge a bare-`npx` `tandem` entry onto the absolute Node + bridge pair.
 *
 * The entry this repairs never spawns on the machines it exists for: an MCP
 * `command` with no path separator is resolved through the CLIENT's PATH, and a
 * GUI-launched macOS client gets roughly `/usr/bin:/bin:/usr/sbin:/sbin` — no
 * Node. The transport dies before `initialize` with nothing in Tandem's logs.
 *
 * **This reverses a deliberate decision (`41a893a4`), so the reasoning matters.**
 * That commit kept the bare-npx floor "so a degraded resolve never emits
 * something worse than what shipped", and its real argument — stated three times
 * across this file and `node-binary.ts` — is that **bare-npx is the *recoverable*
 * failure mode and an absolute path is the *unrecoverable* one**. That argument
 * is still correct, and it is why this function is gated the way it is rather
 * than being a simple shape swap. What makes the reversal safe is NOT
 * "the sweep owns the entry afterwards and will re-repair it": the entry is
 * expected to outlive Tandem entirely (macOS and Linux have no uninstaller to
 * invoke the scrub, and `npm uninstall -g` never runs it), and a dead absolute
 * path has no process left to fix it. What makes it safe is SCOPE — see the
 * target-kind gate below.
 *
 * `args` becomes exactly ONE element. Two would leave `validateTandemEntry`'s
 * Node branch and read back as `invalid-args`, so the wizard would pre-select
 * `apply: "skip"` on our own write; and the same 1-arg shape aimed at
 * `dist/cli/index.js` would fall through to `runStart()` and spawn a whole
 * Tandem server onto the MCP wire.
 *
 * Not a migration, so it carries no sunset date: `buildStdioTandemEntry` still
 * emits this exact tuple as its fallback floor today, which makes this a
 * permanent convergence rule ("if the absolute pair has since become buildable,
 * converge on it"), symmetric to the staleness repair beside it. That premise
 * lives in code and `tests/shared/npx-entry-spec.test.ts` fails if it stops
 * holding — the tracked criterion, in place of a date.
 */
function convergeNpxEntry(
  record: Record<string, unknown>,
  ctx: {
    resolveBinary: () => string;
    script: string;
    targetKind: TargetKind | undefined;
    durable: boolean | undefined;
  },
): { changed: boolean; result: EntryRepairResult } {
  const noOp = { changed: false, result: { status: "no-op" } as const };

  // GATE 1 — scope, and it is the one doing the real work.
  //
  // `buildMcpEntries` never emits the npx tuple for Claude Code: it gets the
  // absolute bridge pair or, where that cannot be built durably, the direct-HTTP
  // entry (#2358 PR 2b). So Tandem has never written a bare-npx `tandem` entry
  // into `~/.claude.json`, and every one there is foreign by construction — a hand-copy of `.claude-plugin/plugin.json`,
  // a `claude mcp add`, or a pre-HTTP Tandem. Converting those would make Tandem
  // permanently adopt an entry it did not write (they satisfy
  // `isOwnStdioBridgeScript` ever after), and in `~/.claude.json` the bare name
  // usually WORKS, because a terminal-launched client has a full PATH.
  //
  // Version pinning cannot substitute for this. The plugin manifest pins
  // `tandem-editor@<CLI_VERSION>` and a test keeps it there, while an entry an
  // older Tandem wrote is pinned to the version current when it was written — so
  // a "pin must equal CLI_VERSION" rule admits exactly the shape that must never
  // be adopted and refuses exactly the population this exists for. Scope is the
  // discriminator; the pin is noise.
  if (ctx.targetKind !== "claude-desktop") return noOp;

  const env = record.env;
  if (env === null || typeof env !== "object" || Array.isArray(env)) return noOp;
  const envRecord = env as Record<string, unknown>;

  // GATE 2 — env allowlist. Refuse, never strip.
  //
  // The rewrite turns an entry that NEVER SPAWNS into one that does, so every
  // field in this block moves from inert to executed. Two consequences, both
  // verified rather than assumed:
  //
  //   1. `resolveTandemUrlCandidate` reads `CLAUDE_PLUGIN_OPTION_SERVER_URL`
  //      BEFORE `TANDEM_URL` (and the token resolver does the same), so a gate
  //      that validated `TANDEM_URL` alone would be inspecting the loser of a
  //      precedence chain.
  //   2. The MCP SDK spawns with `{...getDefaultEnvironment(), ...entry.env}` —
  //      the config env spread last, unfiltered, over a default allowlist that
  //      excludes `NODE_OPTIONS`. So any key here reaches the spawned Node.
  //
  // This is not a privilege escalation — anyone who can write this `env` can
  // write their own `{command:"node", args:["evil.js"]}` entry and get the same
  // execution without Tandem. The objection is narrower and still sufficient:
  // Tandem must not take a provably-inert entry and ARM it while carrying env it
  // never wrote and never inspected.
  //
  // Refusing rather than stripping is deliberate. Stripping silently mutates a
  // user's config; refusing leaves the inert entry inert, which is the same
  // direction as "bare-npx is the recoverable failure mode".
  if (!hasOnlyTandemEnvKeys(envRecord)) return noOp;

  // GATE 3 — the URL must be the one we write.
  //
  // Exact equality with `MCP_URL`, NOT `LoopbackUrl`. That schema accepts any
  // port (`http://127.0.0.1:9999` passes), so it would let the bearer token
  // reach any local listener; it also rejects `localhost` despite its own
  // docblock claiming otherwise. Exact equality is stricter, needs no `zod` in
  // the `dist/cli` bundle, and keeps this decision readable.
  //
  // A missing `TANDEM_URL` declines. Not because loopback is unprovable — the
  // runtime defaults to loopback when it is absent — but because we only
  // converge entries whose env Tandem itself wrote, and the desktop branch
  // always sets it.
  if (envRecord.TANDEM_URL !== MCP_URL) return noOp;

  // GATE 4 — a replacement binary must exist.
  //
  // Ahead of the durability gate because it is pure (the resolver memoizes) and
  // durability ends in a syscall: a host whose `execPath` fails the basename
  // allowlist — the Debian-lineage `nodejs` case `node-binary.ts` documents —
  // declines here without touching the disk. No `isValidNodeBinary` re-check
  // follows: `resolveNodeBinary` returns either an allowlist-clean absolute path
  // or `BARE_NODE`, and the staleness path beside this one trusts that same
  // postcondition. Re-validating in one of the two writers and not the other
  // would be a difference someone later has to explain.
  const nodeBinary = ctx.resolveBinary();
  // Never "repair" into the bare name: it is the shape that failed in the field,
  // and `isRecordedPathGone` exempts bare names, so doctor would go permanently
  // quiet about a still-broken entry.
  if (nodeBinary === BARE_NODE) return noOp;

  // GATE 5 — durability, fail-closed. See `isDurableInstallLayout`.
  //
  // The existence check is deliberately NOT folded into that predicate: the
  // `durable` seam would then disable it too, and no test would cover "the
  // bridge is missing" on this path. `isFile`, not `existsSync` — a directory
  // named `index.js` is not something to record as a script, and `isFile` is
  // also total against EACCES and disconnected shares.
  if (!isFile(ctx.script)) return noOp;
  if (!(ctx.durable ?? isDurableInstallLayout(ctx.script))) return noOp;

  record.command = nodeBinary;
  record.args = [ctx.script];
  return { changed: true, result: { status: "converged" } };
}

/**
 * Decide and apply one key's repair, mutating `servers` in place.
 *
 * Split out of the read/write wrapper so the boot sweep can repair every key
 * against a SINGLE parse of the file and commit them with a single write. Doing
 * it per key meant two reads (and up to two writes) of the same `~/.claude.json`
 * per config — a file that is routinely multi-megabyte because it stores
 * per-project history, on a path that is awaited during startup.
 */
function repairEntryInPlace(
  servers: Record<string, unknown>,
  deps: RefreshDeps,
): { changed: boolean; result: EntryRepairResult } {
  const noOp = { changed: false, result: { status: "no-op" } as const };

  const resolveBinary = deps.resolveBinary ?? resolveNodeBinary;
  const entryKey = deps.entryKey ?? "tandem-channel";
  const descriptor = REFRESHABLE[entryKey];
  const script = deps.script ?? descriptor.script();

  const entry = servers[entryKey];
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return noOp;
  const record = entry as Record<string, unknown>;
  const command = record.command;
  if (typeof command !== "string") return noOp;

  // Ownership gate. The `tandem` key is shared ground: it also holds legacy
  // sidecar invocations from older Tauri builds, npx fallbacks, and whatever a
  // user hand-edited — and the legacy shape is arity-identical to ours. Leaving
  // anything else exactly as found is the whole point for a hand-edit.
  const ownership = descriptor.classify(command, record.args);
  if (ownership === "foreign") return noOp;

  // Convergence sits INSIDE the ownership gate, as its own arm — not above it.
  // Placing it above would make it a second ownership rule bypassing the table
  // that exists to hold exactly one.
  //
  // It MUST return rather than fall through, and the failure mode is silent: a
  // fall-through would be re-classified `ours-node`, then find `args[0] ===
  // script` (no script refresh) and `isRecordedPathGone(process.execPath) ===
  // false` (no binary rewrite), and exit below as `{changed: false, "no-op"}` —
  // so the mutation just made to `record` would never be written and the sweep
  // would report having done nothing.
  if (ownership === "npx-convergible") {
    return convergeNpxEntry(record, {
      resolveBinary,
      script,
      targetKind: deps.targetKind,
      durable: deps.durable,
    });
  }

  // Claude Code's bridge entry (#2358 PR 2b) has its own repair rules: only an
  // installed build may touch it, its Node is re-picked system-first, and on a
  // Linux AppImage its script follows the current version's app-data copy.
  if (entryKey === "tandem" && deps.targetKind === "claude-code") {
    return repairClaudeCodeBridgeEntry(record, command, deps);
  }

  // The script path is checked INDEPENDENTLY of the binary, and first.
  //
  // This block used to sit after an early `return` on a healthy `command`, so
  // it could only ever run when the binary was ALSO stale. The docblock
  // justified that by asserting the two go stale in lockstep — but nothing
  // enforces it and their roots are different: `command` is `process.execPath`,
  // `args[0]` is `CHANNEL_DIST`, derived from `PACKAGE_ROOT`/`__dirname`. A
  // global npm reinstall to a new prefix, or a rebuilt `dist/` under a
  // relocated package root, moves the script while Node stays exactly where it
  // was. The entry then spawns a working Node that dies on `Cannot find
  // module`, and `tandem doctor` — which inspects `command` alone — calls it
  // healthy. (Tauri updates and App Translocation really do move both; that
  // case was never the problem.)
  let scriptRefreshed = false;
  const args = record.args;
  if (Array.isArray(args) && typeof args[0] === "string" && args[0] !== script) {
    if (isRecordedPathGone(args[0], deps.probe) && existsSync(script)) {
      args[0] = script;
      scriptRefreshed = true;
    }
  }

  let commandRewrite: { from: string; to: string } | null = null;
  let noValidReplacement = false;
  if (isRecordedPathGone(command, deps.probe)) {
    const next = resolveBinary();
    // Refuse to "repair" a dead absolute path into the bare name. That is not a
    // fix — `node-binary.ts` documents the bare name as the thing that failed in
    // the field — and it is actively worse for diagnosis: `isRecordedPathGone`
    // exempts bare names, so `tandem doctor` would go permanently quiet about an
    // entry that is still broken. Leaving the dead path in place keeps it visible.
    if (next === BARE_NODE) noValidReplacement = true;
    else if (next !== command) commandRewrite = { from: command, to: next };
  }

  if (commandRewrite === null && !scriptRefreshed) {
    return noValidReplacement
      ? { changed: false, result: { status: "skipped", reason: "no-valid-replacement" } }
      : noOp;
  }

  if (commandRewrite !== null) record.command = commandRewrite.to;
  return {
    changed: true,
    result: {
      status: "rewritten",
      from: commandRewrite?.from ?? null,
      to: commandRewrite?.to ?? null,
      scriptRefreshed,
    },
  };
}

/**
 * Repair a Tandem-written Claude Code bridge entry (the `tandem` key, already
 * classified `ours-node`). The rules, from §3.6 "Re-picking Node":
 *
 * - Nothing unless this is an installed build that would write a bridge
 *   (`deps.claudeCodeBridge` non-null).
 * - Script: a recorded script that is gone moves to the current durable one,
 *   and so does one that belongs to an OLDER install (`isOlderBridgeScript`:
 *   an AppImage copy of an older version, or an older npm prefix nvm kept on
 *   disk). Forward only.
 * - Node: a recorded Node that is gone moves to the system Node, else the
 *   durable running one; none → `skipped`, the dead path left visible. A
 *   recorded bundled sidecar Node moves to a system Node once one qualifies —
 *   never the other way, so two launch environments with different PATHs
 *   cannot flip the entry back and forth. A forward script move also takes
 *   this install's Node, EXCEPT that a live system Node is never traded for
 *   the bundled one (a desktop started from the dock usually sees no system
 *   Node on its PATH; taking its pick would put every terminal on the Node a
 *   desktop update replaces).
 */
function repairClaudeCodeBridgeEntry(
  record: Record<string, unknown>,
  command: string,
  deps: RefreshDeps,
): { changed: boolean; result: EntryRepairResult } {
  const noOp = { changed: false, result: { status: "no-op" } as const };
  const bridge = deps.claudeCodeBridge;
  if (bridge === undefined || bridge === null) return noOp;
  // Exactly the shape Tandem writes — one arg, env keys only from
  // STDIO_ENTRY_ENV_KEYS — by the classifier the migration, the doctor and
  // `keepWorkingClaudeCodeBridge` share. A hand-copied bridge with an extra
  // arg or its own `NODE_OPTIONS` is the user's, and is left alone.
  if (classifyClaudeCodeTandemEntry(record, MCP_URL).kind !== "bridge") return noOp;

  let scriptRefreshed = false;
  /** The recorded script belongs to an OLDER install than this one's. */
  let movedForward = false;
  const args = record.args;
  if (Array.isArray(args) && typeof args[0] === "string" && args[0] !== bridge.script) {
    const recorded = args[0];
    // Only FORWARD (`isOlderBridgeScript`): two installs used side by side —
    // two AppImage versions, an nvm prefix and the desktop app — would
    // otherwise repoint the entry on every alternate start (each a #1599-class
    // write).
    movedForward = isOlderBridgeScript(recorded, bridge.script);
    if (movedForward || isRecordedPathGone(recorded, deps.probe)) {
      args[0] = bridge.script;
      scriptRefreshed = true;
    }
  }

  const gone = isRecordedPathGone(command, deps.probe);
  // A forward move also takes this install's Node — except that a live system
  // Node is never traded for the bundled one (`keepsLiveSystemNode`). The move
  // is one-directional, so the Node it brings cannot flip back either.
  const keepsLiveSystemNode =
    isBundledSidecarNode(bridge.command) && !isBundledSidecarNode(command);
  const wantsRewrite =
    gone ||
    (movedForward && !keepsLiveSystemNode) ||
    (isBundledSidecarNode(command) && !isBundledSidecarNode(bridge.command));
  const commandRewrite =
    wantsRewrite && bridge.command !== command ? { from: command, to: bridge.command } : null;
  const noValidReplacement = gone && commandRewrite === null;

  if (commandRewrite === null && !scriptRefreshed) {
    return noValidReplacement
      ? { changed: false, result: { status: "skipped", reason: "no-valid-replacement" } }
      : noOp;
  }
  if (commandRewrite !== null) record.command = commandRewrite.to;
  return {
    changed: true,
    result: {
      status: "rewritten",
      from: commandRewrite?.from ?? null,
      to: commandRewrite?.to ?? null,
      scriptRefreshed,
    },
  };
}

/**
 * Never downgrade a working Claude Code bridge to direct HTTP (#2358 PR 2b).
 *
 * A writer that cannot build a durable bridge — `npx tandem-editor
 * rotate-token` or `… setup --apply` running from the npx cache, a translocated
 * `.app`, a checkout — would otherwise replace the bridge an installed Tandem
 * wrote with HTTP, silently, until that Tandem's next start migrated it back.
 * So when the planned entry is the HTTP shape and the existing `tandem` entry
 * is Tandem's own bridge whose Node and script are both still there, keep its
 * `command`/`args` and rewrite only its `env` (the URL and, from the planned
 * header, the token). Anything else — no entry, a foreign entry, a dead bridge
 * — gets the planned entry unchanged.
 *
 * Both probes screen UNC before touching the filesystem: the paths come out of
 * a config file Tandem does not own. A bridge-shaped entry someone else planted
 * is kept and handed the new token like Tandem's own — planting it already
 * needs write access to `~/.claude.json`, i.e. code execution as the user.
 */
function keepWorkingClaudeCodeBridge(
  ops: ApplyOps,
  existing: { mcpServers?: Record<string, McpEntry> },
): ApplyOps {
  const planned = ops.create.tandem;
  if (planned.type !== "http") return ops;
  const shape = classifyClaudeCodeTandemEntry(existing.mcpServers?.tandem, MCP_URL);
  if (shape.kind !== "bridge") return ops;
  const { command, script } = shape;
  if (!isRecordedPathAbsolute(command) || probeNodeBinary(command) !== true) return ops;
  if (rejectUnsafeWindowsPrefix(script) !== null || probeNodeBinary(script) !== true) return ops;
  const token = bearerTokenOf(planned.headers?.Authorization) ?? undefined;
  console.error(
    "[Tandem] Kept Claude Code's existing stdio-bridge tandem entry (this run cannot write one) " +
      "and updated its connection settings.",
  );
  return {
    ...ops,
    create: { ...ops.create, tandem: { command, args: [script], env: bridgeEnv(token) } },
  };
}

/**
 * Does Claude Code's `tandem` entry need the bridge pair resolved at all? An
 * HTTP entry Tandem wrote (to migrate), or a Tandem bridge whose Node is gone or
 * is the bundled one, or whose script is gone or belongs to an older install
 * (`isOlderBridgeScript`). Pure string tests plus UNC-screened `stat`s and, for
 * the version, one small `package.json` read.
 *
 * **Not "healthy-boot free" on the desktop's bundled Node.** An entry on the
 * bundled Node is asked to move to a system Node every boot, so a desktop with
 * none qualifying re-walks `PATH` at every start: `stat`s only when `PATH`
 * holds no `node`, else one `--version` per candidate (at most
 * `SYSTEM_NODE_MAX_PROBES`, each bounded at 2 s — a too-old Node answers in
 * milliseconds; only one that hangs costs the full bound). The `stat`s are not
 * always cheap: a mapped drive letter on `PATH` (`Z:\tools`) whose share is
 * disconnected can make one `lstat` wait for the network redirector's timeout.
 */
function claudeCodeEntryNeedsBridge(entry: unknown, currentScript: string | null): boolean {
  const shape = classifyClaudeCodeTandemEntry(entry, MCP_URL);
  if (shape.kind === "tandem-http") return true;
  if (shape.kind !== "bridge") return false;
  if (isRecordedPathGone(shape.command) || isBundledSidecarNode(shape.command)) return true;
  if (isRecordedPathGone(shape.script)) return true;
  if (currentScript === null || shape.script === currentScript) return false;
  return isOlderBridgeScript(shape.script, currentScript);
}

/** A `package.json` larger than this is not one Tandem ships. */
const MAX_PACKAGE_JSON_BYTES = 256 * 1024;

/**
 * The Tandem version a bridge script belongs to, or null when it cannot be
 * told: an AppImage app-data copy by its `bin/<version>/` directory, an npm
 * install by the `tandem-editor` `package.json` three levels up
 * (`<package>/dist/stdio-bridge/index.js`). A desktop bundle ships no
 * `package.json`, so its script answers null — its path does not change across
 * updates, so it never goes stale this way. The path came out of a config file,
 * so UNC is screened before any filesystem call.
 */
export function bridgeScriptVersion(script: string): string | null {
  const copy = bridgeCopyVersionOf(script, resolveAppDataDir());
  if (copy !== null) return copy;
  if (rejectUnsafeWindowsPrefix(script) !== null || !isRecordedPathAbsolute(script)) return null;
  // No `.`/`..` segment: `path.join` normalises them away, and on Windows a
  // posix-joined `/./\\host/share` would come out as `/\\host/share`, a UNC
  // path the screen above never saw. Tandem never records such a path.
  if (script.split(/[/\\]/).some((seg) => seg === "." || seg === "..")) return null;
  const flavour = process.platform === "win32" ? win32Path : posixPath;
  // Absolute in THIS host's flavour, or the dirname chain below ends at `.`
  // and the read would be of the working directory's `package.json`.
  if (!flavour.isAbsolute(script)) return null;
  const pkg = flavour.join(
    flavour.dirname(flavour.dirname(flavour.dirname(script))),
    "package.json",
  );
  // Screened again as derived and as resolved — the same pair
  // `resolveNodeBinaryUncached` uses — so no spelling reaches the redirector.
  if (rejectUnsafeWindowsPrefix(pkg) !== null) return null;
  if (process.platform === "win32" && rejectUnsafeWindowsPrefix(win32Path.resolve(pkg)) !== null) {
    return null;
  }
  // A stat and then a read, not one descriptor: an `openSync` here would be
  // counted as a durable writer by `config-writer-set-claims.test.ts` (it
  // matches the call, not its flags), and #2358 PR 2b keeps `apply.ts` at 9
  // sites. The residual — a FIFO swapped in between the two blocks the boot —
  // needs write access to the recorded install directory, which already
  // controls the bridge code Claude Code runs.
  try {
    const st = statSync(pkg, { throwIfNoEntry: false });
    if (st === undefined || !st.isFile() || st.size > MAX_PACKAGE_JSON_BYTES) return null;
    const parsed: unknown = JSON.parse(readFileSync(pkg, "utf-8"));
    if (!isPlainObject(parsed) || parsed.name !== "tandem-editor") return null;
    return typeof parsed.version === "string" && /^\d+\.\d+\.\d+/.test(parsed.version)
      ? parsed.version
      : null;
  } catch {
    return null;
  }
}

/**
 * Is `recorded` an older install's bridge than `current` (#2358 PR 2b)? The
 * nvm case: after `nvm use 24` and `npm i -g tandem-editor`, the entry still
 * names the v22 prefix's script, which nvm keeps on disk, so "repoint when gone"
 * would never fire. Forward only, and only when both versions are known
 * (`current` falls back to this build's own version), so two installs used side
 * by side cannot flip the entry between them.
 */
function isOlderBridgeScript(recorded: string, current: string): boolean {
  const recordedVersion = bridgeScriptVersion(recorded);
  if (recordedVersion === null) return false;
  return isOlderVersion(recordedVersion, bridgeScriptVersion(current) ?? CLI_VERSION);
}

/** What {@link migrateHttpEntryInPlace} did. */
type MigrationResult = { status: "no-op" } | { status: "migrated" };

/**
 * Migrate the direct-HTTP `tandem` entry Tandem wrote into Claude Code's config
 * onto the stdio bridge (#2358 PR 2b; design §3.6 "Rule: the migration").
 *
 * Its own branch, ahead of the `command`-keyed repair: an HTTP entry has no
 * `command`, so the repair path returns before it could look. The match is
 * EXACTLY the shape `buildMcpEntries` wrote — `{type: "http", url, headers?}`
 * with no other key, `url` equal to `${MCP_URL}/mcp`, and `headers`, if
 * present, exactly `{Authorization: "Bearer <token>"}` with a token the bridge
 * accepts. Anything else — another host or port, an extra header, a lowercase
 * key, a hand-added field — is left exactly as found. A hand-written entry
 * identical to ours cannot be told apart and is migrated, the bound npx
 * convergence also accepts.
 *
 * The token moves verbatim into `env.TANDEM_AUTH_TOKEN`; the token store is
 * never read (a stale token stays stale until `tandem rotate-token`). The new
 * entry carries exactly {@link STDIO_ENTRY_ENV_KEYS}, so the next boot reads it
 * as ours. Mutates `servers` in place; the caller commits with one write.
 */
function migrateHttpEntryInPlace(
  servers: Record<string, unknown>,
  ctx: { targetKind: TargetKind; bridge: ClaudeCodeBridge | null },
): { changed: boolean; result: MigrationResult } {
  const noOp = { changed: false, result: { status: "no-op" } as const };
  if (ctx.targetKind !== "claude-code" || ctx.bridge === null) return noOp;
  const shape = classifyClaudeCodeTandemEntry(servers.tandem, MCP_URL);
  if (shape.kind !== "tandem-http") return noOp;
  const token = shape.token;

  servers.tandem = {
    command: ctx.bridge.command,
    args: [ctx.bridge.script],
    env: bridgeEnv(token),
  };
  return { changed: true, result: { status: "migrated" } };
}

/**
 * Boot-time sweep over every detected client config, for every entry key that
 * can carry an absolute path.
 *
 * Deliberately NOT filtered to a target kind. `shouldRegisterChannelShim` only
 * ever writes a shim for Claude Code and the stdio `tandem` entry only goes to
 * Claude Desktop, so filtering would be correct today — but it would be a
 * second, independently-maintained copy of those rules, and the function is
 * already total: a missing key, an HTTP entry, a bare-`npx` fallback and a
 * `tandem` entry Tandem did not write all fall out as `no-op`. Leaving it
 * unfiltered also repairs an entry left behind by an older Tandem.
 *
 * The npx-convergence branch is the ONE thing here that is scoped by target
 * kind, and it is scoped for a reason that does not generalize to the rest of
 * this function. Repair is total — every foreign shape falls out as `no-op` —
 * so leaving it unfiltered costs nothing. Convergence is not a repair: it
 * replaces `args` wholesale, and in `~/.claude.json` it would be replacing an
 * entry Tandem never wrote (Tandem writes the absolute bridge pair or direct
 * HTTP there, never npx) which usually WORKS there, because a terminal-launched client has a full PATH. So
 * `target.kind` is threaded in and {@link convergeNpxEntry} declines unless it
 * is `claude-desktop`.
 *
 * **Claude Code (#2358 PR 2b).** Two more kind-scoped branches, both only from
 * an installed build that would write a bridge: the HTTP→bridge migration
 * ({@link migrateHttpEntryInPlace}), ahead of the repair loop, and the bridge
 * entry's own repair ({@link repairClaudeCodeBridgeEntry}), which re-picks the
 * Node system-first. The whole sweep is skipped for a built bundle run from a
 * checkout ({@link mayTouchDefaultClientConfigs}), and its one write is
 * re-checked against Claude Code's own writes before the rename.
 */
export async function refreshAllMcpEntryBinaries(
  opts: { homeOverride?: string } = {},
): Promise<void> {
  // Yield before any filesystem work. `void` alone would NOT defer this:
  // it only defers what follows the first `await`, and `detectTargets` is
  // synchronous (on Windows it readdirs %LOCALAPPDATA%\Packages), so the whole
  // sweep would otherwise run inline on the caller's startup stack.
  await Promise.resolve();

  // A built bundle run from a checkout never touches the real client configs
  // (#2358 PR 2b): see `mayTouchDefaultClientConfigs`.
  if (opts.homeOverride === undefined && !mayTouchDefaultClientConfigs()) return;

  // Linux AppImage: make the durable bridge copy before anything resolves the
  // bridge pair, so the migration and repair can name it.
  await prepareAppImageBridgeCopy();

  // `detectTargets` is inside the try: it stats and realpaths OS roots and can
  // throw (an unresolvable home, an EPERM on a redirected profile). Leaving it
  // outside would break this function's own best-effort contract and hand a
  // rejection to the caller.
  let targets: DetectedTarget[];
  try {
    targets = detectTargets({ homeOverride: opts.homeOverride });
  } catch (err) {
    console.error(
      `[Tandem] Could not enumerate client configs for channel-entry refresh (non-fatal): ${err instanceof Error ? err.message : err}`,
    );
    return;
  }

  // Claude Code's bridge pair (#2358 PR 2b), resolved lazily: only a config
  // whose entry actually needs it (an HTTP entry to migrate, a dead or bundled
  // Node, a dead or older script) pays for the system-Node probe, so a boot
  // whose entry is on a live system Node runs no `node --version` on the
  // launcher's critical path. An entry on the desktop's bundled Node does pay
  // it every boot (see `claudeCodeEntryNeedsBridge`). Null when
  // this is not an installed build that would write a bridge — then neither the
  // migration nor the Claude Code bridge repair runs.
  let claudeCodeBridgeMemo: ClaudeCodeBridge | null | undefined;
  const claudeCodeBridgeFor = async (
    servers: Record<string, unknown>,
    /** False inside the write window: resolve from what is already known,
     *  never start a `node --version` probe there (#2358 PR 2b). */
    mayProbe = true,
  ): Promise<ClaudeCodeBridge | null> => {
    if (claudeCodeBridgeMemo !== undefined) return claudeCodeBridgeMemo;
    const currentScript =
      claudeCodeBridgeForTests !== undefined
        ? (claudeCodeBridgeForTests?.script ?? null)
        : durableBridgeScript();
    if (claudeCodeBridgeForTests === undefined && currentScript === null) return null;
    if (!claudeCodeEntryNeedsBridge(servers.tandem, currentScript)) return null;
    // Unmemoised: a later read outside the window may still probe.
    if (!mayProbe) return resolveClaudeCodeBridge();
    try {
      await warmClaudeCodeBridge();
      claudeCodeBridgeMemo = resolveClaudeCodeBridge();
    } catch (err) {
      console.error(
        `[Tandem] Could not resolve Claude Code's bridge entry (non-fatal): ${err instanceof Error ? err.message : err}`,
      );
      claudeCodeBridgeMemo = null;
    }
    return claudeCodeBridgeMemo;
  };
  /** Every script path a config still names after this sweep, for the prune. */
  const referencedScripts = new Set<string>();
  /** A config whose write was skipped or failed: its on-disk scripts are unknown. */
  let anyConfigUnsettled = false;

  /**
   * What one read of a config asks the sweep to do: the migration and the
   * repair loop run on `opened.servers` in place. Lines describing a change
   * (`changeLines`) are printed only once a write has landed; a write the
   * re-check abandons must not also be reported as made. "Left untouched"
   * lines (`skipLines`) are printed once per config whatever the outcome.
   */
  const planWrite = async (target: DetectedTarget, opened: OpenedConfig, mayProbe = true) => {
    let dirty = false;
    const claudeCodeBridge =
      target.kind === "claude-code" ? await claudeCodeBridgeFor(opened.servers, mayProbe) : null;
    if (
      target.kind === "claude-code" &&
      claudeCodeBridge === null &&
      classifyClaudeCodeTandemEntry(opened.servers.tandem, MCP_URL).kind === "tandem-http"
    ) {
      // Say why the switch did not happen — the line `tandem doctor` points
      // at, since the doctor itself never probes. Printed once per process.
      warnClaudeCodeHttpFallback();
    }
    // The migration is its own branch AHEAD of the repair loop: the HTTP
    // entry has no `command`, so the repair would return before looking.
    const migration = migrateHttpEntryInPlace(opened.servers, {
      targetKind: target.kind,
      bridge: claudeCodeBridge,
    });
    dirty ||= migration.changed;
    const changeLines: string[] = [];
    const skipLines: string[] = [];
    for (const entryKey of REFRESHABLE_ENTRY_KEYS) {
      // `targetKind` is threaded because convergence is scoped to Claude
      // Desktop and ONLY the sweep knows which config it is looking at. A
      // default here would unlock the branch for every direct caller.
      const { changed, result } = repairEntryInPlace(opened.servers, {
        entryKey,
        targetKind: target.kind,
        claudeCodeBridge,
      });
      dirty ||= changed;
      if (result.status === "converged") {
        // A DISTINCT sentence, not the staleness one. Nothing was stale here —
        // a bare name cannot go stale — and `args` was replaced wholesale
        // rather than refreshed. This string is what a user pastes into a bug
        // report, so it has to describe what actually happened, including the
        // restart they have not been prompted for by anything else.
        changeLines.push(
          `[Tandem] Converged the ${entryKey} entry in ${target.label} from 'npx' onto a ` +
            "bundled Node path — restart the client for it to take effect.",
        );
      } else if (result.status === "rewritten") {
        // Name what actually moved. The binary and the script are repaired
        // independently, so `from`/`to` are null on a script-only fix —
        // logging them unconditionally would print "null → null" for a real
        // repair.
        const what =
          result.from === null
            ? "script path refreshed"
            : `${result.from} → ${result.to}` +
              (result.scriptRefreshed ? ", script path also refreshed" : "");
        changeLines.push(`[Tandem] Repaired the ${entryKey} entry in ${target.label} (${what}).`);
      } else if (result.status === "skipped") {
        skipLines.push(
          `[Tandem] Left the ${entryKey} entry in ${target.label} untouched (${result.reason}). ` +
            "Run 'tandem doctor' for the full check.",
        );
      } else {
        // Exhaustiveness. This block used to end at the `skipped` branch with
        // no `else`, so a status nobody had handled would have rewritten the
        // user's `~/.claude.json` and said NOTHING — the loudest possible
        // action with the quietest possible output. `EntryRepairResult` is
        // narrowed to what `repairEntryInPlace` can actually produce so this
        // can compile at all.
        result.status satisfies "no-op";
      }
    }
    return { dirty, migration, changeLines, skipLines };
  };

  /** A config Tandem could not read: say so, and keep its scripts unpruned. */
  const reportUnreadable = (target: DetectedTarget, opened: ConfigReadResult) => {
    if (opened.status !== "skipped") return;
    // A config Tandem could not read may still name an old bridge copy.
    anyConfigUnsettled = true;
    // Every refusal was previously silent. `malformed-json` in particular
    // deserves to be loud: `~/.claude.json` is the whole MCP registry, so
    // if it does not parse then EVERY server the user has is broken — and
    // Tandem is the only process that just found out. The reasons are
    // fixed enum strings precisely so they are safe to log (parse-error
    // text would embed a source snippet from a file holding bearer tokens).
    console.error(
      `[Tandem] Left ${target.label} untouched (${opened.reason}). ` +
        "Run 'tandem doctor' for the full check.",
    );
  };

  targetLoop: for (const target of targets) {
    /** The last read's "left untouched" lines, printed once when this config settles. */
    let skipLines: string[] = [];
    try {
      // A write the pre-rename re-check abandons is retried from a fresh
      // read, within this boot (#2358 PR 2b hardware smoke, P1), up to
      // SWEEP_WRITE_ATTEMPTS tries.
      //
      // The window that re-check guards runs from the authoritative read to
      // the rename. For Claude Code's config it holds no ACL work: the backup
      // slot and the temp file are created and restricted FIRST (on Windows an
      // icacls run and a PowerShell verify each, measured at 6.5-24 s a try),
      // then the config is read again and everything written comes from that
      // read. The hardware smoke had measured that whole span inside the
      // window, which a Claude Code session writing the file every few
      // seconds would abandon on every try.
      for (let attempt = 1; ; attempt++) {
        /** This try's backup, set only once it is filled and renamed. */
        let sweepBackup: string | undefined;
        /** Prepared files this try still owns; whatever is left is discarded. */
        let reservedBackup: ReservedBackup | undefined;
        let preparedTmp: PreparedTmp | undefined;
        /** When the authoritative read began (`performance.now()`), for the window line. */
        let readAt: number | undefined;
        const committed: { at?: number } = {};
        try {
          // ONE read and at most ONE write per config, however many keys we
          // repair. `~/.claude.json` is routinely multi-megabyte (it stores
          // per-project history) and this is awaited on the startup path ahead
          // of the launcher spawn, so a read per key would put the whole file
          // through `stat` + `readFile` + `JSON.parse` twice to answer a
          // question that is `no-op` for one of the keys in almost every real
          // config. (A Claude Code config that needs a write is read twice;
          // see the next block.)
          skipLines = [];
          let opened = await readConfigForMutation(target.configPath);
          if (opened.status !== "ok") {
            reportUnreadable(target, opened);
            continue targetLoop;
          }
          let plan = await planWrite(target, opened);
          skipLines = plan.skipLines;
          if (plan.dirty && target.kind === "claude-code") {
            // Prepare, outside the window. (The second plan below never
            // starts a `node --version` probe: it resolves from what the first
            // plan, or an earlier config, already learned.)
            try {
              reservedBackup = await reserveSweepBackup();
            } catch (err) {
              throw new SweepBackupError(err);
            }
            preparedTmp = await prepareAtomicTmp(target.configPath);
            if (process.env.VITEST === "true") await sweepAfterPrepareForTests?.();

            // The authoritative read. The first read only said there is work;
            // every byte written, backed up or logged comes from this one.
            skipLines = [];
            readAt = performance.now();
            const reread = await readConfigForMutation(target.configPath);
            if (reread.status !== "ok") {
              reportUnreadable(target, reread);
              continue targetLoop;
            }
            opened = reread;
            plan = await planWrite(target, opened, false);
            skipLines = plan.skipLines;
            if (plan.dirty) {
              // The exact bytes the re-check compares against, so the backup
              // is what this write replaces. No backup, no write.
              try {
                sweepBackup = await commitReservedBackup(reservedBackup, opened.stamp.bytes);
              } catch (err) {
                throw new SweepBackupError(err);
              } finally {
                reservedBackup = undefined; // committed, or removed by the commit
              }
            }
          }
          if (plan.dirty) {
            // `requireExistingDest` because this is a REPAIR: the file was read
            // moments ago and must still be there. Without it a config deleted
            // mid-sweep would be recreated from our in-memory snapshot,
            // resurrecting every other vendor's entries the user just removed.
            //
            // `expectUnchanged` (#2358 PR 2b): Claude Code rewrites this same
            // file. Re-checked immediately before the rename; a change abandons
            // the write, which is retried from a fresh read up to
            // `SWEEP_WRITE_ATTEMPTS` times, then at the next start. The residual
            // is the bound on #1599.
            const content = JSON.stringify(opened.root, null, 2) + "\n";
            const tmp = preparedTmp;
            preparedTmp = undefined; // atomicWrite owns it from here
            await atomicWrite(content, target.configPath, {
              requireExistingDest: true,
              expectUnchanged: opened.stamp,
              beforeCommitForTests: sweepBeforeCommitForTests,
              preparedTmp: tmp,
              committed,
            });
            if (readAt !== undefined) logSweepWindow(target, readAt, committed.at, "replacing it");
            if (sweepBackup !== undefined) await pruneSweepBackups(sweepBackup);
          }
          for (const line of plan.changeLines) console.error(line);
          if (plan.migration.result.status === "migrated") {
            // One distinct line per migrated config, naming the file — never the
            // token. Logged only after the write landed.
            console.error(
              `[Tandem] Switched the tandem entry in ${target.label} (${target.configPath}) from ` +
                "direct HTTP to Tandem's stdio bridge — Claude Code terminals opened before now keep " +
                "the old entry until they restart.",
            );
          }
          collectEntryScripts(opened.servers, referencedScripts);
          continue targetLoop;
        } catch (err) {
          if (err instanceof ConfigChangedError) {
            if (readAt !== undefined) {
              logSweepWindow(target, readAt, performance.now(), "finding it changed");
            }
            // Thrown before the rename, so nothing was written: the backup is of
            // bytes no Tandem write replaced (hardware smoke, P16). The cap was
            // not applied for it, so removing it evicts nothing.
            if (sweepBackup !== undefined) {
              await discardSweepBackup(sweepBackup, "taken for a write Tandem abandoned");
            }
            if (attempt < SWEEP_WRITE_ATTEMPTS) {
              console.error(
                `[Tandem] ${target.label} changed while Tandem was updating it; trying again ` +
                  `(${attempt + 1} of ${SWEEP_WRITE_ATTEMPTS}).`,
              );
              await new Promise((r) => setTimeout(r, SWEEP_RETRY_DELAY_MS * attempt));
              continue;
            }
            anyConfigUnsettled = true;
            console.error(
              `[Tandem] ${target.label} changed each of the ${SWEEP_WRITE_ATTEMPTS} times Tandem tried ` +
                `to update it (${target.configPath}); left as found — Tandem will try again at its next start.`,
            );
            continue targetLoop;
          }
          anyConfigUnsettled = true;
          if (err instanceof SweepBackupError) {
            console.error(
              `[Tandem] Left ${target.label} untouched: could not back it up first (${err.message}). ` +
                "Tandem will try again at its next start.",
            );
            continue targetLoop;
          }
          if (sweepBackup !== undefined) {
            if (committed.at !== undefined) {
              // The destination changed, or may have (EXDEV's copy): keep the
              // pre-image; the cap still applies.
              await pruneSweepBackups(sweepBackup);
            } else {
              // Nothing reached the config (every throw before the rename), so
              // this backup is of an unchanged file and would only evict a real
              // one from the cap.
              await discardSweepBackup(sweepBackup, "taken for a write that failed before it");
            }
          }
          // Include the target — a Windows box can have Claude Code plus several
          // Desktop/MSIX configs, and an anonymous one-liner does not say which
          // failed. This is also where `assertPathSafe`'s rejection lands, i.e.
          // "someone symlinked this config", which is worth naming.
          console.error(
            `[Tandem] MCP entry refresh failed for ${target.label} (${target.configPath}, non-fatal): ${err instanceof Error ? err.message : err}`,
          );
          continue targetLoop;
        } finally {
          // Whatever this try prepared and did not hand over: a throw or an
          // early exit between preparing and writing must leave neither an
          // empty backup slot nor a temp beside the config.
          if (reservedBackup !== undefined) await discardReservedBackup(reservedBackup);
          if (preparedTmp !== undefined) await discardPreparedTmp(preparedTmp);
        }
      }
    } finally {
      for (const line of skipLines) console.error(line);
    }
  }

  // Linux AppImage only: drop app-data bridge copies of other versions that no
  // config names any more. Skipped whenever a config was left unsettled, since
  // its on-disk entry may still name one.
  if (!anyConfigUnsettled && ownBridgeInstallKind() === "appimage") {
    try {
      const removed = await pruneBridgeCopies({
        appDataDir: resolveAppDataDir(),
        keepVersion: CLI_VERSION,
        referenced: referencedScripts,
      });
      if (removed.length > 0) {
        console.error(`[Tandem] Removed old stdio bridge copies: ${removed.join(", ")}.`);
      }
    } catch {
      // Best-effort; the next start retries.
    }
  }
}

/**
 * How many times the sweep tries one config's write before leaving it for the
 * next start, and the base of the linear back-off between tries. Small on
 * purpose: the sweep is awaited ahead of the launcher's spawn, so the worst
 * case (every try lost) adds about 0.75 s of waiting plus the tries themselves
 * (each try's preparation, on Windows two ACL steps, runs outside the window
 * but still on that path).
 */
const SWEEP_WRITE_ATTEMPTS = 3;
const SWEEP_RETRY_DELAY_MS = 250;

/**
 * Remove the backup a sweep write took when nothing reached the config (an
 * abandoned try, or a write that failed before its rename), naming it either
 * way: a count of the backup directory cannot tell a removed backup from an
 * evicted one (#2358 PR 2b Windows smoke, P16), and a kept one with no
 * matching change to `~/.claude.json` would otherwise leave its reader
 * guessing. `why` completes "Removed backup <name>, …".
 */
async function discardSweepBackup(backupPath: string, why: string): Promise<void> {
  try {
    await unlink(backupPath);
    console.error(`[Tandem] Removed backup ${basename(backupPath)}, ${why}.`);
  } catch (err) {
    console.error(
      `[Tandem] Kept backup ${basename(backupPath)}, ${why} (could not remove it: ` +
        `${err instanceof Error ? err.message : err}).`,
    );
  }
}

/** A failure to reserve or fill the sweep's backup: no backup, no write. */
class SweepBackupError extends Error {
  override readonly name = "SweepBackupError";
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/**
 * The sweep's read-to-rename window for one try, in whole milliseconds: from
 * just before the authoritative read to the rename (`replacing it`) or to the
 * re-check finding the file changed. The measure a hardware run reads to judge
 * the race (#2358 PR 2b). Names the config, never its contents.
 */
function logSweepWindow(
  target: DetectedTarget,
  readAt: number,
  endAt: number | undefined,
  outcome: "replacing it" | "finding it changed",
): void {
  const ms = Math.max(0, Math.round((endAt ?? performance.now()) - readAt));
  console.error(`[Tandem] ${target.label}: ${ms} ms from reading it to ${outcome}.`);
}

/**
 * Apply the sweep backups' cap once a write has landed, never removing the
 * backup that write took. Best-effort: the server's startup backup sweep
 * applies the same cap.
 */
async function pruneSweepBackups(justWritten: string): Promise<void> {
  try {
    await pruneOldBackups(
      backupDir(resolveAppDataDir()),
      SWEEP_BACKUP_PREFIX,
      undefined,
      undefined,
      basename(justWritten),
    );
  } catch {
    // Over the cap until the next start's sweep.
  }
}

/** Test seam: runs inside the sweep's commit guard, just before the re-check
 *  (atomicWrite calls it only under vitest). */
let sweepBeforeCommitForTests: (() => Promise<void>) | undefined;

export function _setSweepBeforeCommitForTests(fn: (() => Promise<void>) | undefined): void {
  if (process.env.VITEST !== "true") throw new Error("test seam");
  sweepBeforeCommitForTests = fn;
}

/** Test seam: runs after the sweep prepares its backup slot and temp file,
 *  before the authoritative read (called only under vitest). */
let sweepAfterPrepareForTests: (() => Promise<void>) | undefined;

export function _setSweepAfterPrepareForTests(fn: (() => Promise<void>) | undefined): void {
  if (process.env.VITEST !== "true") throw new Error("test seam");
  sweepAfterPrepareForTests = fn;
}

/** Add every Tandem entry's script (`args[0]`) in `servers` to `out`. */
function collectEntryScripts(servers: Record<string, unknown>, out: Set<string>): void {
  for (const key of REFRESHABLE_ENTRY_KEYS) {
    const entry = servers[key];
    if (!isPlainObject(entry)) continue;
    const args = entry.args;
    if (Array.isArray(args) && typeof args[0] === "string") out.add(args[0]);
  }
}

/**
 * Conditionally back up `configPath` before `applyConfig` overwrites a
 * user-customised tandem entry. Returns the backup path on write, or
 * `undefined` when no backup was needed (fresh install, token rotation,
 * non-tandem-key changes only).
 *
 * Atomicity contract: if this throws, the caller MUST abort before
 * touching the destination. The original config and any prior backup
 * remain intact.
 */
async function maybeBackupExistingConfig(
  configPath: string,
  existing: { mcpServers?: Record<string, McpEntry> },
  ops: ApplyOps,
): Promise<string | undefined> {
  const existingTandem = existing.mcpServers?.tandem;
  if (!shouldBackup(existingTandem, ops.create.tandem)) return undefined;
  return backupConfigBytes(readFileSync(configPath));
}

/**
 * The app-data root's backup directory, created and tightened. Shared by
 * `applyConfig`'s conditional backup ({@link backupConfigBytes}) and the boot
 * sweep's ({@link reserveSweepBackup}, #2358 PR 2b), so the two cannot disagree
 * about where a backup lands or how it is protected.
 */
function preparedBackupDir(): string {
  const dir = backupDir(resolveAppDataDir());
  // assertPathSafe defeats app-data-dir poisoning: `resolveAppDataDir()` is
  // env-derived (`TANDEM_APP_DATA_DIR`, else `env-paths`, which reads
  // `XDG_DATA_HOME` on Linux), so a hostile value would otherwise choose the
  // directory this writes a COPY OF THE USER'S CONFIG into — bearer tokens and
  // all. (This comment used to cite the broken-JSON backup path as the matching
  // precedent; that path was deleted with #1802's refusal, so this is now the
  // only backup writer in the file.)
  assertPathSafe(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  // mkdirSync's `mode` only applies on creation. If the dir already
  // existed at a more permissive mode (older umask, manual creation,
  // user fiddling), tighten it now. POSIX-only; on Windows the file's
  // own ACL — set by setRestrictiveAcl inside writeBackup — is the
  // protection. Filenames in a broader dir leak timestamps, not
  // bytes; failing closed here would block legit setups for that.
  if (process.platform !== "win32") {
    try {
      const dirStat = statSync(dir);
      if ((dirStat.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
    } catch {
      // stat/chmod failure is non-fatal — proceeds with the wider
      // protection on the file itself.
    }
  }
  return dir;
}

/**
 * Write `content` (a client config's bytes) as a backup and prune to the
 * backup cap. `applyConfig`'s conditional backup.
 *
 * Atomicity contract: if this throws, the caller MUST NOT write the config.
 */
async function backupConfigBytes(content: Buffer): Promise<string> {
  const dir = preparedBackupDir();
  const backupPath = await writeBackup(dir, content);
  // Prune AFTER successful write so we never delete the previous backup
  // before its replacement is on disk — and never the one just written.
  await pruneOldBackups(dir, undefined, undefined, undefined, basename(backupPath));
  return backupPath;
}

/**
 * Reserve the boot sweep's backup of `~/.claude.json` before the read it
 * will hold (#2358 PR 2b): see {@link reserveBackup}. The cap is applied only
 * after the write lands ({@link pruneSweepBackups}).
 */
async function reserveSweepBackup(): Promise<ReservedBackup> {
  return reserveBackup(preparedBackupDir(), SWEEP_BACKUP_PREFIX);
}

/**
 * Install the Tandem skill to ~/.claude/skills/tandem/SKILL.md.
 * Claude Code auto-discovers skills in this directory and uses the description
 * field to trigger them when tandem_* tools are present.
 *
 * `homeOverride` is supported for tests only — the apply HTTP handler
 * MUST NOT thread this from the request body. Same symlink/realpath
 * hardening as `applyConfig`.
 *
 * **It compares before writing (#1790).** An OLDER npm `tandem setup --apply`
 * — which doctor prescribes for several conditions — used to silently downgrade
 * a newer installed skill.
 */
export async function installSkill(
  opts: { homeOverride?: string } = {},
): Promise<SkillInstallResult> {
  const homeOverride = clientConfigHomeOverride(opts.homeOverride);
  const home = homeOverride ?? homedir();
  const skillPath = join(home, ".claude", "skills", "tandem", "SKILL.md");
  assertPathSafe(skillPath, { allowedRoots: homeOverride ? [homeOverride] : undefined });
  await mkdir(dirname(skillPath), { recursive: true });

  // Strictly `>`, not the refresher's `>=`. That belongs to the silent
  // background path; this is the authoritative, consent-bearing installer, and
  // equal is what almost every run is — `>=` would tell a current user that v15
  // is newer than v15, and would remove today's repair path for a hand-mangled
  // SKILL.md that still carries the current version.
  //
  // ENOENT falls through to the write: this is the CREATE path, the one thing
  // it must not inherit from the refresher. Any other read error also falls
  // through, preserving today's behaviour. An unstamped bundle
  // (`BUNDLED_SKILL_VERSION === 0`) cannot be compared, so it writes.
  if (BUNDLED_SKILL_VERSION !== 0) {
    try {
      const current = await readFile(skillPath, "utf8");
      const onDiskVersion = readSkillVersion(current);
      if (onDiskVersion > BUNDLED_SKILL_VERSION) {
        return { written: false, onDiskVersion, bundledVersion: BUNDLED_SKILL_VERSION };
      }
    } catch {
      // Fall through to the write.
    }
  }

  await atomicWrite(SKILL_CONTENT, skillPath);
  return { written: true };
}

/**
 * What {@link installSkill} did. The `written: false` arm exists so the caller
 * can say why nothing changed — it is the return half of the injected
 * `installSkill` seam in `IntegrationsRoutesDeps`, so do not widen it to
 * `Promise<unknown>` to silence a retype: that erases the contract keeping the
 * real `~/.claude/skills/tandem/SKILL.md` out of the suite (#1894).
 */
export type SkillInstallResult =
  | { written: true }
  | { written: false; onDiskVersion: number; bundledVersion: number };

/** Parse the integer `version:` from a skill front-matter block. Returns 0
 * if the file doesn't exist, has no version, or fails to parse — older
 * bundled skills predate the version stamp, so 0 means "definitely upgrade". */
function readSkillVersion(skillContent: string): number {
  const match = skillContent.match(/^version:\s*(\d+)\s*$/m);
  if (!match) return 0;
  const n = parseInt(match[1], 10);
  return Number.isFinite(n) ? n : 0;
}

const BUNDLED_SKILL_VERSION = readSkillVersion(SKILL_CONTENT);
const SKILL_REFRESH_TIMEOUT_MS = 5_000;

/** Module-scoped last-failure record. Cleared on successful refresh; set on
 * path, read, write, or deadline failure. Surfaced via
 * `GET /api/launcher/status` (loopback only) so the palette/settings UI can
 * warn the user that the bundled skill is out of date. `null` when last
 * refresh succeeded or was a no-op. */
let lastSkillRefreshError: SkillRefreshError | null = null;
export function getSkillRefreshError(): SkillRefreshError | null {
  return lastSkillRefreshError;
}
/** Test-only — reset module state between tests. */
export function _resetSkillRefreshErrorForTests(): void {
  if (process.env.VITEST !== "true") return;
  lastSkillRefreshError = null;
}

/**
 * Record what the wizard's {@link installSkill} did on the same channel the
 * refresher uses, so `GET /api/launcher/status` can say it. The apply route
 * answers 200 with every integration `applied` either way — a declined skill
 * is not a failed integration — but without this the decline (#1790) was
 * visible nowhere: only the refresher set `lastSkillRefreshError`, and the
 * route discarded the result. A write clears the record for the same reason
 * the refresher's does: the file was just brought to the bundled version.
 */
export function recordSkillInstallOutcome(result: SkillInstallResult): void {
  if (result.written) {
    lastSkillRefreshError = null;
    return;
  }
  // Same wording and the same delete-the-file remedy as `tandem setup --apply`
  // prints: no Tandem version moves a `version: 999` file, so "upgrade Tandem"
  // would be a dead-end fix line.
  lastSkillRefreshError = {
    code: "newer-on-disk",
    message:
      `kept the installed skill (v${result.onDiskVersion} on disk is newer than this ` +
      `install's v${result.bundledVersion}) — delete ~/.claude/skills/tandem/SKILL.md and ` +
      "re-run to replace it",
  };
}

/**
 * Idempotently refresh an existing setup-managed skill.
 *
 * Compares the bundled `version:` against the on-disk file. Writes only
 * if bundled > on-disk. A missing file is an intentional no-op: generic
 * server startup must not install a standalone copy for plugin-only users.
 * Failures are recorded for the loopback launcher-status route but never
 * thrown. A cancellation deadline reaches signal-aware file writes and
 * Windows ACL subprocesses, and an abort check immediately before rename
 * prevents those phases from committing after cancellation. Node does not
 * make every filesystem primitive cancellable, so this is not an absolute
 * wall-clock bound. The wizard-driven `installSkill()` remains the
 * authoritative, consent-bearing installer.
 */
export async function refreshExistingSkillIfStale(
  opts: {
    homeOverride?: string;
    /** Cancellation deadline for signal-aware phases. Production defaults to five seconds. */
    timeoutMs?: number;
    /** Filesystem-boundary test seam; ignored outside Vitest. */
    _writeSkillForTests?: (content: string, dest: string, signal: AbortSignal) => Promise<void>;
    /** Test-only seam immediately before the existing-file commit guard. */
    _beforeSkillCommitForTests?: () => Promise<void>;
  } = {},
): Promise<void> {
  if (BUNDLED_SKILL_VERSION === 0) return; // Bundled skill has no version stamp — nothing to compare.
  if (opts.homeOverride === undefined && !mayTouchDefaultClientConfigs()) return;
  const homeOverride = clientConfigHomeOverride(opts.homeOverride);
  const home = homeOverride ?? homedir();
  const skillPath = join(home, ".claude", "skills", "tandem", "SKILL.md");
  try {
    assertPathSafe(skillPath, {
      allowedRoots: homeOverride ? [homeOverride] : undefined,
    });
  } catch (err) {
    lastSkillRefreshError = {
      code: "path-rejected",
      message: err instanceof Error ? err.message : String(err),
    };
    console.error(
      `[Tandem] Skill refresh rejected unsafe path (non-fatal): ${err instanceof Error ? err.message : err}`,
    );
    return;
  }
  const timeoutMs = opts.timeoutMs ?? SKILL_REFRESH_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort(
      new DOMException(`Skill refresh timed out after ${timeoutMs}ms`, "TimeoutError"),
    );
  }, timeoutMs);
  timeout.unref?.();
  const { signal } = controller;
  let stage: "read" | "write" = "read";
  try {
    const current = await readFile(skillPath, { encoding: "utf8", signal });
    const onDiskVersion = readSkillVersion(current);
    if (onDiskVersion >= BUNDLED_SKILL_VERSION) {
      lastSkillRefreshError = null;
      return;
    }

    stage = "write";
    await mkdir(dirname(skillPath), { recursive: true });
    throwIfAborted(signal);
    const writeSkill =
      process.env.VITEST === "true" && opts._writeSkillForTests
        ? opts._writeSkillForTests
        : (content: string, dest: string, writeSignal: AbortSignal) =>
            atomicWrite(content, dest, {
              signal: writeSignal,
              requireExistingDest: true,
              beforeCommitForTests: opts._beforeSkillCommitForTests,
            });
    await writeSkill(SKILL_CONTENT, skillPath, signal);
    lastSkillRefreshError = null;
    console.error(
      `[Tandem] Refreshed bundled skill at ${skillPath} (v${onDiskVersion} → v${BUNDLED_SKILL_VERSION}).`,
    );
  } catch (err) {
    // Generic server startup must never cross the standalone-skill install
    // boundary. Only the wizard / `tandem setup` may create this file.
    if (stage === "read" && (err as NodeJS.ErrnoException).code === "ENOENT") {
      lastSkillRefreshError = null;
      return;
    }
    const timedOut = signal.aborted;
    const message = timedOut
      ? `Skill refresh timed out after ${timeoutMs}ms`
      : err instanceof Error
        ? err.message
        : String(err);
    lastSkillRefreshError = {
      code: timedOut ? "timed-out" : stage === "read" ? "read-failed" : "write-failed",
      message,
    };
    console.error(`[Tandem] Skill refresh failed (non-fatal): ${message}`);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Returns true if the channel-shim build artifact exists at the given path.
 * Exported so the prereq check can be tested without spawning runSetup.
 */
export function validateChannelShimPrereq(channelPath: string): boolean {
  return existsSync(channelPath);
}

/**
 * Single source of truth for "should this target get the stdio channel shim?".
 *
 * **The shim is opt-in (Track E, 2026-08-07). It used to be default-on for the
 * Claude Code target, and that default was doing active harm.**
 *
 * `runChannel` calls `startEventBridge` unconditionally, without asking whether
 * the host negotiated `claude/channel` — and the SDK has no case for
 * `notifications/claude/channel` in `assertNotificationCapability`, so delivery
 * never throws, the stream never tears down, and a shim whose host ignores the
 * notification holds its subscriber slot forever. For every user who had run
 * setup, something was therefore **attached and inert**.
 *
 * That is not merely wasteful. `subscribers === 0` is the only SOUND negative
 * Tandem has — a positive count never proves delivery, but a zero does prove
 * its absence — so a permanently-attached inert consumer suppressed every
 * signal keyed on the count, including the "nothing is notifying Claude"
 * notice built to warn exactly the users it was silently failing. Restoring a
 * reachable zero is the point of this change; the shim itself was never the
 * thing delivering for the mainstream.
 *
 * The two paths that DO deliver are unaffected: launcher-spawned sessions are
 * woken by the supervisor writing to the child's stdin (#1266, measured), and
 * hand-launched sessions can arm their own watch (ADR-047).
 *
 * - `targetPushSupport(kind) === "none"` (today: `claude-desktop`, the Cowork
 *   stdio path — the node-process shim does not apply there) → always false,
 *   ahead of the override, because no flag can conjure a transport that does
 *   not exist. That predicate lives in `shared/integrations/contract.ts` rather
 *   than as a bare `=== "claude-desktop"` here so the WIZARD can read the same
 *   fact and say it out loud. It could not before, which is how a Claude
 *   Desktop user came to be told "AI connected" and then ignored (#1299).
 * - `override` (explicit `--with-channel-shim`) wins when provided. Opting in
 *   is still fully supported. NOTE there is no wizard checkbox: the wizard's
 *   apply route calls this with no override, so the CLI flag is the only way
 *   to turn it on.
 * - Otherwise → **false**. Absent an explicit request, no shim is written.
 *
 * The old default also consulted `validateChannelShimPrereq`, and that call is
 * gone along with the default it guarded — but the function is deliberately
 * still exported and still used by the CLI: an explicit opt-in whose build
 * artifact is missing should be reported to the user, not silently honoured
 * into an unstartable entry.
 */
export function shouldRegisterChannelShim(
  targetKind: TargetKind,
  _channelPath: string,
  override?: boolean,
): boolean {
  if (targetPushSupport(targetKind) === "none") return false;
  return override ?? false;
}

/** Re-exported for `tandem setup` orchestration in `src/cli/setup.ts`. */
export { CHANNEL_DIST, PACKAGE_ROOT, STDIO_BRIDGE_DIST };

/**
 * Does this config already carry a `tandem-channel` entry?
 *
 * Answers "what is registered", which is a different question from
 * `shouldRegisterChannelShim`'s "what should a fresh setup register" — see the
 * note on `applyConfigWithToken`. Absent, oversized and malformed configs
 * answer `false`: there is nothing to preserve in any of them, because
 * `applyConfig` refuses the file before any op is applied.
 *
 * An UNREADABLE config is the one input that does NOT answer `false` — it
 * THROWS. `readConfigForMutation` rethrows every non-ENOENT read error, so an
 * EACCES/EBUSY/EPERM propagates out of here to the caller's per-target `try`.
 * That is load-bearing, not incidental: `false` means REMOVE (see
 * `resolveChannelShimIntent`), so collapsing "I could not read it" into "there
 * is nothing there" turns a transient antivirus lock on `~/.claude.json` into a
 * silent deletion of the user's entry. Never wrap this call in a
 * `.catch(() => false)`, and never drop the surrounding per-target `try` as
 * redundant.
 */
async function targetHasChannelEntry(configPath: string): Promise<boolean> {
  const read = await readConfigForMutation(configPath);
  return read.status === "ok" && "tandem-channel" in read.servers;
}

/**
 * Does the preserved `tandem-channel` entry hold a token this rotation has
 * superseded?
 *
 * The gate on `applyConfigWithToken`'s stale-token warning, and it exists
 * because the warning makes a factual claim and prints a DESTRUCTIVE remedy
 * (security review of #1760, round 3). The old gate was `preserveShim &&
 * !writeShim && token !== null` — structural only, never looking inside the
 * entry — so a hand-registered shim pointing at the user's own script, with no
 * `env.TANDEM_AUTH_TOKEN` at all, was told it "still holds the OLD token and
 * will be rejected" (false of it) and offered `setup --apply --target=...
 * --without-channel-shim`, which DELETES it. That is the implicit-deletion
 * outcome #1760 was filed to eliminate, re-entering through the fix-it line
 * rather than through the resolver.
 *
 * Two conditions, both necessary: the entry carries a string
 * `env.TANDEM_AUTH_TOKEN`, and that string is not the token just written. The
 * second costs nothing and rules out the entry that is already current.
 *
 * An unreadable config answers `true`, opposite to {@link
 * targetHasChannelEntry}'s throw, because the consequences are opposite: there,
 * "I could not tell" collapsing to `false` DELETES an entry; here it would
 * SUPPRESS the warning that a superseded bearer token is sitting on disk, after
 * a command the user runs in response to a leak. The write for this target has
 * already landed by the time this runs, so throwing would also report a target
 * that really was updated as an error.
 */
async function channelEntryHoldsSupersededToken(
  configPath: string,
  newToken: string,
): Promise<boolean> {
  let read: ConfigReadResult;
  try {
    read = await readConfigForMutation(configPath);
  } catch {
    return true;
  }
  if (read.status !== "ok") return false;
  const entry = read.servers["tandem-channel"];
  if (entry === null || typeof entry !== "object") return false;
  const env = (entry as { env?: unknown }).env;
  if (env === null || typeof env !== "object") return false;
  const stored = (env as Record<string, unknown>).TANDEM_AUTH_TOKEN;
  return typeof stored === "string" && stored !== newToken;
}

/**
 * Should this target carry a `tandem-channel` entry after this write?
 *
 * The single resolver for a question two loops used to answer separately, and
 * drifted on: `applyConfigWithToken` and `tandem setup`'s `writeTargets`. Both
 * pass `undefined` when the user gave no flag, and `applyOpsForCli` turns a
 * `false` into an explicit REMOVE — so "no opinion" silently meant "delete it".
 *
 * Three-way, in priority order (#1760):
 *
 *  1. **Explicit `true`** → register, EXCEPT on a kind with no push transport
 *     (today `claude-desktop`, the Cowork stdio path), where `targetPushSupport
 *     === "none"` is a ceiling on CREATION only: an entry that is already there
 *     is preserved, none is conjured (#1299), and none is deleted. A `none`
 *     kind is never a licence to remove — nothing on disk distinguishes a
 *     legacy artifact from a deliberate opt-in.
 *  2. **Explicit `false`** → remove, on every kind. This is the only removal
 *     path *through this resolver*, and `tandem setup --apply
 *     --without-channel-shim` is the only way to reach it. It is not the only
 *     way the entry can leave a config: `tandem --uninstall-scrub` deletes it
 *     via `removeConfigEntries` along with every other Tandem key, and the
 *     wizard's apply route deletes it when the user confirms a diff that lists
 *     it. Both are explicit user acts elsewhere; what #1760 fixed is that no
 *     *implicit* path removes it any more.
 *  3. **No flag** → preserve what is registered, on every kind. A read failure
 *     THROWS rather than answering `false`: "I could not tell" and "there is
 *     nothing there" must not collapse, or a transient `EBUSY` from an
 *     antivirus scanner becomes a deletion. Both callers run this inside their
 *     per-target `try`, so a throw records an error and skips that target —
 *     which is the honest outcome for a config you could not read.
 *
 * The answer is "should this entry EXIST after the write". Whether its body may
 * be re-derived is a second question, and both callers gate that separately on
 * `targetPushSupport` so a preserved hand-registered entry is never rewritten.
 */
export async function resolveChannelShimIntent(
  targetKind: TargetKind,
  configPath: string,
  override: boolean | undefined,
): Promise<boolean> {
  if (override === true) {
    return targetPushSupport(targetKind) === "none"
      ? await targetHasChannelEntry(configPath)
      : true;
  }
  if (override === false) return false;
  return await targetHasChannelEntry(configPath);
}

/**
 * Write the given token into all detected Claude MCP config files.
 * Returns the number of configs successfully updated and any per-target errors.
 *
 * CLI-shaped semantics: when `withChannelShim` is false, any existing
 * `tandem-channel` entry is removed (legacy install artifact). The
 * wizard's apply endpoint uses an explicit-confirmation code path
 * instead; this helper is for `tandem rotate-token` / `tandem setup`
 * where the flag already captures user intent.
 *
 * **When `withChannelShim` is ABSENT, the existing REGISTRATION is preserved.**
 * The entry BODY is still re-derived from `resolveNodeBinary()` and
 * `CHANNEL_DIST` — this heals a stale Node path the way `refreshMcpEntryBinary`
 * does, and a hand-customised `command`/`args` will be overwritten. What is
 * preserved is whether the entry exists at all. These are different questions and conflating them is a
 * data-loss bug. `shouldRegisterChannelShim` answers "what should a fresh
 * setup write?", which since Track E is `false` — and `applyOpsForCli` turns a
 * `false` into an explicit REMOVE. So calling it here made `tandem
 * rotate-token`, whose whole job is to change the token and nothing else,
 * silently delete a shim the user had deliberately opted into. `tandem setup`
 * always passes the flag explicitly and is unaffected; rotation is the caller
 * that omits it.
 *
 * **Preserve and write are separate (#1760).** On a `targetPushSupport ===
 * "none"` kind the resolver can now answer `true` for an entry that is already
 * there, but `buildMcpEntries` is not target-gated, so re-deriving it would
 * overwrite a hand-registered `command`/`args` with Tandem's own. `writeShim`
 * is the narrower flag and gates only the derivation. Deliberate consequence: a
 * preserved `none`-kind entry is never refreshed, so it keeps a rotated-away
 * `TANDEM_AUTH_TOKEN` where today it is deleted — the price of not destroying a
 * hand-registered entry.
 *
 * That consequence is REPORTED, not merely documented (security review of
 * #1760). Such a target still counts as `updated` — its `tandem` entry really
 * did get the new token — so crediting it silently would let `tandem
 * rotate-token`, the documented remedy for a leaked token, print "Updated 1
 * config file(s)" while a superseded bearer token stays on disk and the shim
 * 401s with nothing said. A preserved-but-not-rewritten target lands in
 * `staleTokenTargets` so the caller can name it — but only when its entry
 * actually carries a superseded `env.TANDEM_AUTH_TOKEN`
 * (`channelEntryHoldsSupersededToken`), because the caller's remedy deletes the
 * entry and a hand-registered one holding no Tandem token has nothing stale
 * about it.
 *
 * **The `kind` rides along with the label, and it is load-bearing rather than
 * informational.** The remedy the caller prints for a stale entry is a removal
 * command, and `resolveChannelShimIntent` reads `--without-channel-shim` as
 * "remove, on every detected kind" — so an untargeted remedy for a Claude
 * Desktop entry also deletes a Claude Code shim the user deliberately opted
 * into, which is the implicit-deletion class #1760 exists to eliminate. The
 * caller needs the `--target=` value, not a display label.
 */
export async function applyConfigWithToken(
  token: string | null,
  opts: { force?: boolean; withChannelShim?: boolean; homeOverride?: string } = {},
): Promise<{
  updated: number;
  errors: string[];
  staleTokenTargets: { label: string; kind: TargetKind }[];
}> {
  // `homeOverride` exists for tests only, and it earns its keep: the
  // preserve-vs-re-derive distinction below is a property of the WIRING, not of
  // either helper, so nothing short of driving the real function against a real
  // config file can catch a regression in it.
  const targets = detectTargets({ force: opts.force, homeOverride: opts.homeOverride });

  let updated = 0;
  const errors: string[] = [];
  const staleTokenTargets: { label: string; kind: TargetKind }[] = [];
  for (const t of targets) {
    try {
      const preserveShim = await resolveChannelShimIntent(
        t.kind,
        t.configPath,
        opts.withChannelShim,
      );
      const writeShim = preserveShim && targetPushSupport(t.kind) !== "none";
      // The async probe (outer timer, SIGKILL), never a synchronous one.
      if (t.kind === "claude-code") await warmClaudeCodeBridge();
      const entries = buildMcpEntries(CHANNEL_DIST, {
        withChannelShim: writeShim,
        token: token ?? undefined,
        targetKind: t.kind,
      });
      await applyConfig(t.configPath, applyOpsForCli(entries, { withChannelShim: preserveShim }));
      updated++;
      // Recorded only AFTER the write lands, and only when a token was being
      // written: a preserved entry we never re-derived keeps whatever
      // `env.TANDEM_AUTH_TOKEN` it already had, which after a rotation is the
      // superseded one. Nothing later heals it — the boot sweep's
      // `repairEntryInPlace` rewrites `command`/`args` and never `env`.
      //
      // The structural conditions are necessary, not sufficient: the caller's
      // warning asserts the entry "still holds the OLD token" and prints a
      // removal command, so the entry BODY decides
      // (`channelEntryHoldsSupersededToken`) — a hand-registered shim with no
      // `env.TANDEM_AUTH_TOKEN` is exactly what #1760 preserved, and must not
      // be sent to a remedy that deletes it.
      if (
        preserveShim &&
        !writeShim &&
        token !== null &&
        (await channelEntryHoldsSupersededToken(t.configPath, token))
      ) {
        staleTokenTargets.push({ label: t.label, kind: t.kind });
      }
    } catch (err) {
      errors.push(`${t.label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { updated, errors, staleTokenTargets };
}
