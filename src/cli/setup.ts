import { existsSync } from "node:fs";
import { join } from "node:path";

import {
  applyConfig,
  applyOpsForCli,
  buildMcpEntries,
  CHANNEL_DIST,
  ConfigRefusalError,
  type DetectedTarget,
  detectionRefusal,
  detectTargets,
  installSkill,
  PACKAGE_ROOT,
  PathRejectedError,
  resolveChannelShimIntent,
  TANDEM_MCP_ENDPOINT,
  type TargetKind,
  validateChannelShimPrereq,
  warmClaudeCodeBridge,
} from "../server/integrations/apply.js";
import { applyOpencodeConfig } from "../server/integrations/opencode-config.js";
import {
  forgetOpencodePluginOff,
  installOpencodePlugin,
  switchOffOpencodePlugin,
} from "../server/integrations/opencode-plugin-file.js";
import { loopbackPort } from "../server/integrations/opencode-plugin-read.js";
import { readTokenFromFile } from "../shared/auth/token-file.js";
import { resolveAuthTokenCandidate } from "../shared/cli-runtime.js";
import { CLAUDE_PLUGIN_INSTALL_COMMANDS } from "../shared/constants.js";
import {
  ERROR_CODE_CONFIG_MALFORMED,
  ERROR_CODE_CONFIG_MANUAL_EDIT,
  ERROR_CODE_CONFIG_TOO_LARGE,
  isOtherClient,
  isTargetKind,
  TARGET_KINDS,
  targetPushSupport,
} from "../shared/integrations/contract.js";
import { codexByHandHint, connectCodex } from "./setup-codex.js";

/** The accepted `--target` values, for the messages about one that isn't. */
export const TARGET_LIST = `${TARGET_KINDS.slice(0, -1).join(", ")} or ${TARGET_KINDS.at(-1)}`;

const SETUP_FLAGS: ReadonlySet<string> = new Set([
  "--apply",
  "--force",
  "--with-channel-shim",
  "--without-channel-shim",
  "--with-opencode-wake",
  "--without-opencode-wake",
]);

/**
 * Read what follows `tandem setup`: the clients named by `--target=<kind>` or
 * `--target <kind>` (repeatable), the names that aren't clients (`unknown`, with
 * a missing name as `""`), and every other argument setup doesn't know
 * (`unexpected`). The caller must not write anything when `unexpected` is not
 * empty: a filter that was misread leaves no filter, which means every client.
 */
export function parseTargetArgs(args: string[]): {
  targets: TargetKind[];
  unknown: string[];
  unexpected: string[];
} {
  const named: string[] = [];
  const unexpected: string[] = [];
  const rest = [...args];
  for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
    if (arg.startsWith("--target=")) named.push(arg.slice("--target=".length));
    else if (arg === "--target") {
      const nameless = rest.length === 0 || rest[0].startsWith("-");
      named.push(nameless ? "" : (rest.shift() as string));
    } else if (!SETUP_FLAGS.has(arg)) unexpected.push(arg);
  }
  return {
    targets: named.filter(isTargetKind),
    unknown: named.filter((t) => !isTargetKind(t)),
    unexpected,
  };
}

/**
 * Parse the channel-shim flags into an explicit three-way intent (#1760).
 *
 * `--with-channel-shim` → `true`, `--without-channel-shim` → `false`, neither →
 * `{}` (no opinion, which `resolveChannelShimIntent` reads as "preserve"). Both
 * at once is a `conflict` the caller refuses before any write, rather than
 * silently picking one — the two flags mean opposite things and the wrong guess
 * deletes a deliberate opt-in. Pure + side-effect-free for unit testing.
 */
export function parseChannelShimArgs(args: string[]): { intent?: boolean; conflict: boolean } {
  return parseOnOffArgs(args, "channel-shim");
}

/** The same for `--with-opencode-wake` and `--without-opencode-wake`; neither
 * leaves the plugin as the user last had it. */
export function parseOpencodeWakeArgs(args: string[]): { intent?: boolean; conflict: boolean } {
  return parseOnOffArgs(args, "opencode-wake");
}

function parseOnOffArgs(args: string[], name: string): { intent?: boolean; conflict: boolean } {
  const on = args.includes(`--with-${name}`);
  const off = args.includes(`--without-${name}`);
  if (on && off) return { conflict: true };
  if (on) return { intent: true, conflict: false };
  if (off) return { intent: false, conflict: false };
  return { conflict: false };
}

export interface SetupOptions {
  /**
   * When false (the default `tandem setup` with no flags) we only print
   * guidance — first-run setup is wizard-driven now (ADR-038 §2b). `--apply`
   * opts into writing the MCP config non-interactively (scriptable path for
   * CI / dotfile users).
   */
  apply?: boolean;
  force?: boolean;
  withChannelShim?: boolean;
  /** `--without-opencode-wake` (false): remove OpenCode's wake plugin and leave it
   *  out from now on. `--with-opencode-wake` (true): add it again after that. */
  opencodeWake?: boolean;
  /**
   * Restrict to specific target kinds (`--target=claude-code|claude-desktop|opencode|codex`).
   * Empty/undefined = all detected targets.
   */
  targets?: TargetKind[];
}

/**
 * `tandem setup` entry point.
 *
 * Auto-configuration of Claude on Tauri startup and the old interactive
 * `tandem setup` flow were removed in #477 PR 3c-ii-c — setup runs through the
 * in-app wizard, with this CLI surviving only as a non-interactive
 * `--apply` escape hatch for scripts. The bare `tandem setup` prints guidance.
 */
export async function runSetup(opts: SetupOptions = {}): Promise<void> {
  if (!opts.apply) {
    printGuidance();
    return;
  }
  await applySetup(opts);
}

function printGuidance(): void {
  console.error(
    "\nTandem setup is wizard-driven.\n\n" +
      "  • Run `tandem` to launch the editor; the first-run wizard connects\n" +
      "    Claude Code, Claude Desktop, OpenCode or Codex for you.\n" +
      "  • Or run `tandem setup --apply` to write the default MCP config\n" +
      "    non-interactively. Honors --force, --target=<kind>,\n" +
      "    --with-channel-shim, --without-channel-shim.\n",
  );
}

/** Only other assistants asked for: nothing of Claude's is set up, its skill included. */
export function leavesClaudeOut(targets: TargetKind[] = []): boolean {
  return targets.length > 0 && targets.every((kind) => isOtherClient({ kind }));
}

function nothingFoundText(targets: TargetKind[] = []): string {
  const lines: string[] = [];
  if (targets.includes("codex")) {
    lines.push(
      "  Codex not found: its settings folder (~/.codex, or CODEX_HOME) doesn't exist yet.",
      "  Start Codex once, then run this again.",
    );
  }
  if (targets.includes("opencode")) {
    lines.push("  OpenCode not found. Connect it anyway with: tandem setup --apply --force");
  }
  if (!leavesClaudeOut(targets)) {
    lines.push(
      "  No matching Claude installations detected.",
      "  If Claude Code is installed, ensure ~/.claude exists.",
      "  Force configuration to default paths with: tandem setup --apply --force",
    );
  }
  return lines.join("\n");
}

async function installClaudeSkill(): Promise<void> {
  // Skill install is per-user, not per-integration — run it on any --apply
  // invocation (contrarian review S5), even when no targets were written.
  console.error("\nInstalling Claude Code skill...");
  try {
    const result = await installSkill();
    if (!result.written) {
      // The remedy names DELETING the file, never "upgrade Tandem to move it":
      // no Tandem version moves a `version: 999` file, so that would be a
      // dead-end fix line.
      console.error(
        `  \x1b[33m⚠\x1b[0m kept the installed skill (v${result.onDiskVersion} on disk is newer ` +
          `than this install's v${result.bundledVersion}) — delete ` +
          "~/.claude/skills/tandem/SKILL.md and re-run to replace it",
      );
    } else {
      console.error("  \x1b[32m✓\x1b[0m ~/.claude/skills/tandem/SKILL.md");
    }
  } catch (err) {
    console.error(
      `  \x1b[33m⚠\x1b[0m Could not install skill: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// #1811 — the command that CREATES the duplication was the one surface that
// never mentioned it. Gated on a `claude-code` target because the plugin is a
// Claude Code plugin: `--target=claude-desktop` writes no Claude Code entry
// and duplicates nothing, so the notice there would be a false statement
// prescribing the uninstall of a working plugin. Dynamic import, mirroring
// `src/cli/index.ts`, so other `tandem setup` paths do not pay for doctor's
// dependency graph.
//
// The write still happens: `--apply` is the scriptable path whose contract is
// "write the config", and silently skipping would strand a user who later
// disables the plugin with no output saying why.
async function warnIfPluginProvidesTools(): Promise<void> {
  const pluginKey = (await import("./doctor.js")).detectEnabledTandemPluginKey();
  if (pluginKey !== null) {
    console.error(
      `\n  \x1b[33m⚠\x1b[0m The Tandem plugin (${pluginKey}) is installed and already provides ` +
        "the tandem_* tools.\n" +
        "    Writing this config too makes every tool appear twice — keep one:\n" +
        `    claude plugin uninstall ${pluginKey}`,
    );
  }
}

async function applySetup(opts: SetupOptions): Promise<void> {
  console.error("\nTandem Setup (--apply)\n");

  if (opts.withChannelShim && !validateChannelShimPrereq(CHANNEL_DIST)) {
    console.error(
      `Error: --with-channel-shim requires dist/channel/index.js at ${CHANNEL_DIST}\n` +
        `Run 'npm run build' first, or drop --with-channel-shim and use the Tandem plugin.`,
    );
    process.exit(1);
  }

  console.error("Detecting AI assistants...");

  let targets = detectTargets({ force: opts.force });
  if (opts.targets && opts.targets.length > 0) {
    const wanted = new Set(opts.targets);
    targets = targets.filter((t) => wanted.has(t.kind));
  }

  if (targets.some((t) => t.kind === "claude-code")) await warnIfPluginProvidesTools();

  let outcome: WriteOutcome = {
    failures: 0,
    refusals: [],
    pathRejections: [],
    shimRegisteredFor: [],
  };
  if (targets.length === 0) {
    // `detectTargets` returns an empty list for two very different reasons, and
    // the generic hint is actively wrong for one of them: when the home
    // directory itself was refused (#1417 — a UNC or device-namespace
    // `%USERPROFILE%`), `--force` writes to paths derived from that same
    // rejected root, so it re-runs the refusal rather than working around it.
    // Say what was refused instead of sending the user down a dead end.
    const refusal = detectionRefusal({});
    if (refusal !== null) {
      console.error(
        `  Detection refused: your home directory is not a supported path.\n  ${refusal}\n` +
          "  --force will not help — it derives the same paths from the same root.",
      );
    } else {
      console.error(nothingFoundText(opts.targets));
    }
  } else {
    for (const t of targets) {
      console.error(`  Found: ${t.label} (${t.configPath})`);
    }

    console.error("\nWriting MCP configuration...");
    outcome = await writeTargets(targets, opts);

    if (outcome.failures === targets.length) {
      // "Check file permissions" is a dead end when the file was REFUSED rather
      // than unwritable (#1802): a malformed or oversize `~/.claude.json`
      // throws `ConfigRefusalError` out of `applyConfig`, lands here, and the
      // user goes and checks permissions that were fine all along. `doctor` and
      // the wizard both name the real remedy; this was the third surface.
      // Branch over the UNION of the two declined-to-write classes (#1823
      // item 9). `assertPathSafe` throws `PathRejectedError`, which is NOT a
      // `ConfigRefusalError`, so a symlinked `~/.claude.json` failed the
      // single-class equality and fell through to "Check file permissions" —
      // the very dead end #1802 removed for the other two classes, on a file
      // whose permissions are fine.
      //
      // The union rather than a third single-class arm: one symlinked file
      // plus one malformed file is 1 + 1 = 2, which both single-class
      // equalities miss, sending a mixed run back to the generic dead end.
      const declined = outcome.refusals.length + outcome.pathRejections.length;
      if (declined === outcome.failures) {
        if (outcome.refusals.length > 0) console.error(refusalSummary(outcome));
        if (outcome.pathRejections.length > 0) {
          console.error(pathRejectionSummary(outcome.pathRejections));
        }
      } else {
        console.error(
          "\nSetup failed — could not write any configuration. Check file permissions.",
        );
      }
    } else if (outcome.failures > 0) {
      console.error(
        `\nSetup partially complete (${outcome.failures} target(s) failed). Start Tandem with: tandem`,
      );
    } else {
      console.error("\nSetup complete! Start Tandem with: tandem");
      if (targets.some((t) => !isOtherClient(t))) {
        console.error("Then in Claude, your tandem_* tools will be available.");
      }
    }
  }

  if (!leavesClaudeOut(opts.targets)) await installClaudeSkill();

  if (targets.some((t) => !isOtherClient(t)) && outcome.failures < targets.length) {
    printPushStatus(outcome.shimRegisteredFor);
  }

  // Non-zero exit only when we attempted writes and every one failed, so
  // `tandem setup --apply` stays scriptable (CI can branch on exit code).
  if (targets.length > 0 && outcome.failures === targets.length) {
    process.exit(1);
  }
}

/**
 * The all-failed summary for a run where every failure was a refusal.
 *
 * Branches on the REASON, not merely on the count. `ConfigRefusalError` covers
 * two conditions with nothing in common but the decision to leave the file
 * alone, and a count-only branch printed the malformed remedy for both: a user
 * whose `~/.claude.json` has outgrown the cap — the routinely-multi-megabyte
 * population #1801 exists for — was told to fix JSON that parses perfectly and
 * to restore a backup they have no reason to have, then to re-run the identical
 * command. The wizard already branches on `err.reason`
 * (`resultErrorText`); this is the CLI half of the same
 * fact.
 */
function refusalSummary({ refusals }: WriteOutcome): string {
  const lead =
    "\nSetup failed — Tandem refused to rewrite the config file(s) above and left them\n" +
    "exactly as found.";
  // Codex's file is TOML, so only its own line above fits it.
  if (refusals.some((r) => r.kind === "codex")) {
    return `${lead} Each line above says what its file needs.`;
  }
  const kinds = new Set(refusals.map((r) => r.reason));
  if (kinds.size === 1 && kinds.has(ERROR_CODE_CONFIG_TOO_LARGE)) {
    // No "fix the JSON" and no backup: nothing is broken. The per-target line
    // above already printed the size and the cap, so this only has to say what
    // to do about it — and honestly, which means naming the hand-registration
    // route rather than implying the file can simply be shrunk.
    return (
      `${lead} The file is larger than Tandem will rewrite safely — it is not\n` +
      "corrupt. Register Tandem by hand in that file, or reduce its size, then re-run:\n" +
      "  tandem setup --apply"
    );
  }
  if (kinds.size === 1 && kinds.has(ERROR_CODE_CONFIG_MALFORMED)) {
    // "must be a JSON object" rather than "fix the JSON": the same reason
    // covers a file that parses perfectly and is an array, a string or `null`
    // at its root, and telling that user to fix their JSON describes nothing
    // wrong with it. The per-target line above already said which of the two
    // it was.
    return (
      `${lead} It must be a JSON object — fix it, or restore the file from a\n` +
      "backup, then re-run:\n" +
      "  tandem setup --apply"
    );
  }
  if (kinds.size === 1 && kinds.has(ERROR_CODE_CONFIG_MANUAL_EDIT)) {
    return `${lead} Nothing is broken: make the change named above by hand.`;
  }
  // Mixed reasons across several targets: no single remedy is true of all of
  // them, so point at the per-target lines rather than guessing.
  return `${lead} Each line above says what its file needs.`;
}

/**
 * The all-failed summary for a run whose failures were PATH rejections (#1823
 * item 9).
 *
 * `assertPathSafe` refuses a config path that is a symlink, resolves outside
 * `$HOME`, is unreadable, or is UNC. None of those is fixed by changing
 * permissions, which is exactly what the generic branch used to prescribe.
 *
 * The reasons are the `PathRejectedError["reason"]` values themselves — the
 * same string the exported `pathRejectionReason` yields for this class, read
 * off the stored reason rather than by retaining the error object — so the line
 * names the real refusal instead of guessing at one.
 *
 * **The remedy branches on the reason too** (review round 1). Naming the enum
 * value and then printing one hardcoded symlink remedy underneath it merely
 * relocates the dead end this item exists to remove: the reason set is four
 * wide and `assertPathSafe` reaches three of them — `unc` (:618),
 * `symlink` (:631) and `outside-home` (:652) — so a Windows box with a
 * redirected `%APPDATA%` was told to replace a symlink it does not have, and a
 * UNC `%USERPROFILE%` (#1417) likewise. Only `symlink` and `outside-home` are
 * safe to call "not a permissions problem"; `unreadable` is constructed
 * nowhere in `src/` today but is part of the exported union, so it gets the
 * one remedy that IS about permissions rather than inheriting a false denial.
 */
const PATH_REJECTION_REMEDIES: Record<PathRejectedError["reason"], string> = {
  symlink:
    "This is not a permissions problem. A symlinked config is refused\n" +
    "deliberately, because writing through it would land outside your home\n" +
    "directory; replace the symlink with a real file, or point Tandem at the\n" +
    "real path, then re-run:\n" +
    "  tandem setup --apply",
  "outside-home":
    "This is not a permissions problem. The path resolves outside your home\n" +
    "directory, which Tandem will not write to — a redirected profile folder is\n" +
    "the usual cause. Register Tandem by hand in that file, or point Tandem at a\n" +
    "config under your home directory, then re-run:\n" +
    "  tandem setup --apply",
  unc:
    "This is not a permissions problem. A UNC or device-namespace path is\n" +
    "refused deliberately, and --force will not help — it derives the same paths\n" +
    "from the same root. Run Tandem from a local profile, or register it by hand\n" +
    "in that file.",
  unreadable:
    "Tandem could not read the path to check it, so it wrote nothing. Check that\n" +
    "the file and every directory above it are readable by this user, then\n" +
    "re-run:\n" +
    "  tandem setup --apply",
};

function pathRejectionSummary(reasons: readonly PathRejectedError["reason"][]): string {
  const kinds = [...new Set(reasons)];
  const lead =
    "\nSetup failed — Tandem refused the config path(s) above and left them\n" +
    `untouched. Reason: ${kinds.join(", ")}. `;
  // Mixed reasons across several targets: no single remedy is true of all of
  // them, so point at the per-target lines rather than prescribing one — the
  // same shape `refusalSummary` uses for its own mixed case.
  if (kinds.length !== 1) return `${lead}Each line above says what its path needs.`;
  return lead + PATH_REJECTION_REMEDIES[kinds[0] as PathRejectedError["reason"]];
}

interface WriteOutcome {
  failures: number;
  /** The `reason` of each failure that was a `ConfigRefusalError` — Tandem
   *  declining to rewrite a malformed or oversize config — rather than an I/O
   *  error. The summary branches on the reasons, so a refusal never sends the
   *  user to check permissions on a file whose permissions are fine, nor to fix
   *  JSON in a file that parses. */
  refusals: { kind: TargetKind; reason: ConfigRefusalError["reason"] }[];
  /** The `reason` of each failure that was a `PathRejectedError` — the target
   *  path failed realpath/symlink validation, so nothing was written. Kept
   *  SEPARATE from `refusals` because it is a different class with a different
   *  remedy; the all-failed branch then tests their UNION against the failure
   *  count, which is what a mixed run needs (#1823 item 9). */
  pathRejections: PathRejectedError["reason"][];
  /** Targets that actually got a channel-shim entry written. `printPushStatus`
   *  reports off THIS, not off a file-existence check — `shouldRegisterChannelShim`
   *  returns false for every Claude Desktop target, so a run that registered no
   *  shim anywhere was still announcing push as enabled. */
  shimRegisteredFor: string[];
}

/**
 * The token-file read for {@link writeTargets}, with the failure mode the raw
 * reader does not have (review round 1).
 *
 * `readTokenFromFile` answers null ONLY for ENOENT and rethrows every other
 * errno: EACCES on a token file left root-owned by one `sudo tandem` run,
 * EPERM/EBUSY on Windows while antivirus or a concurrent `rotate-token` holds
 * it, EISDIR on a mangled data dir. The read sits ABOVE the per-target `try`,
 * and neither `applySetup`, `runSetup` nor `src/cli/index.ts`'s dispatch wraps
 * it — so an unguarded throw escaped to the CLI's top-level catch and
 * `tandem setup --apply` exited 1 having written ZERO configs for ANY target,
 * blaming the token file rather than naming the configs it never touched.
 *
 * The header is a convenience bounded to off-loopback clients (the auth
 * middleware exempts loopback), so an UNUSABLE token file must degrade to
 * today's no-header behaviour exactly as an ABSENT one does. Warn, and let the
 * configure path finish.
 */
async function readTokenOrWarn(): Promise<string | undefined> {
  try {
    return (await readTokenFromFile()) ?? undefined;
  } catch (err) {
    console.error(
      `  \x1b[33m⚠\x1b[0m Could not read the auth token file ` +
        `(${err instanceof Error ? err.message : String(err)}) — writing entries\n` +
        "    without an Authorization header. Clients on this computer are unaffected.",
    );
    return undefined;
  }
}

async function setUpOpencode(
  target: DetectedTarget,
  authToken: string | undefined,
  wake: boolean | undefined,
): Promise<void> {
  const { configPath, label } = target;
  const withoutWake = wake === false;
  if (wake === false) await removeWakePlugin(configPath);
  if (wake === true) await forgetWakePluginOff(configPath);
  try {
    const res = await applyOpencodeConfig(configPath, { url: TANDEM_MCP_ENDPOINT, authToken });
    console.error(`  \x1b[32m✓\x1b[0m ${label}`);
    if (res.switchedOff) {
      console.error(
        "    Its tandem entry says `enabled: false`, which was kept: OpenCode won't connect until you remove it.",
      );
    } else if (!withoutWake) {
      await addWakePlugin(configPath);
    }
  } catch (err) {
    // The user is about to add the entry by hand, so the plugin is still wanted.
    const byHand =
      err instanceof ConfigRefusalError && err.reason === ERROR_CODE_CONFIG_MANUAL_EDIT;
    if (byHand && !withoutWake) await addWakePlugin(configPath);
    throw err;
  }
}

/** The plugin is an extra: a problem adding it is a warning, never a failed setup. */
function warnAboutPlugin(what: string, reason: string): void {
  console.error(`    \x1b[33m⚠\x1b[0m Could not ${what} the OpenCode wake plugin: ${reason}`);
}

async function addWakePlugin(configPath: string): Promise<void> {
  const port = loopbackPort(TANDEM_MCP_ENDPOINT);
  if (port === null) return;
  try {
    const outcome = await installOpencodePlugin(configPath, port);
    if (outcome.result === "left") return warnAboutPlugin("add", outcome.reason);
    if (outcome.result === "off") {
      console.error(
        "    Left out the OpenCode wake plugin, which you switched off. To add it again:\n" +
          "    tandem setup --apply --target=opencode --with-opencode-wake",
      );
      return;
    }
    if (outcome.result !== "installed") return;
    console.error(
      "    Added a plugin, plugins/tandem-wake.js in OpenCode's settings folder. Restart OpenCode\n" +
        "    (1.4 or newer), and new comments, replies and messages in Tandem wake a session that has used it.\n" +
        "    OpenCode 1 downloads a helper package at its next start, which can take several minutes;\n" +
        "    while it can't reach the internet, each start waits about 70 seconds.\n" +
        "    To remove it: tandem setup --apply --target=opencode --without-opencode-wake",
    );
  } catch (err) {
    warnAboutPlugin("add", err instanceof Error ? err.message : String(err));
  }
}

async function forgetWakePluginOff(configPath: string): Promise<void> {
  try {
    await forgetOpencodePluginOff(configPath);
  } catch (err) {
    warnAboutPlugin("add", err instanceof Error ? err.message : String(err));
  }
}

/** The user asked for this, so a plugin that stays makes the run exit 1. */
async function removeWakePlugin(configPath: string): Promise<void> {
  let kept: string | undefined;
  try {
    const outcome = await switchOffOpencodePlugin(configPath);
    if (outcome.result === "removed") console.error("    Removed the OpenCode wake plugin.");
    if (outcome.result === "left") kept = outcome.reason;
  } catch (err) {
    kept = err instanceof Error ? err.message : String(err);
  }
  if (kept === undefined) return;
  warnAboutPlugin("remove", kept);
  process.exitCode = 1;
}

async function writeTargets(targets: DetectedTarget[], opts: SetupOptions): Promise<WriteOutcome> {
  let failures = 0;
  const refusals: WriteOutcome["refusals"] = [];
  const pathRejections: PathRejectedError["reason"][] = [];
  const shimRegisteredFor: string[] = [];

  // #1823 item 10. `writeTargets` called `buildMcpEntries` with NO token, while
  // `applyConfigWithToken` (the `rotate-token` path) passes one. The builder
  // emits the `Authorization` header / `TANDEM_AUTH_TOKEN` env only
  // `if (opts.token)`, and `applyConfig` merges WHOLE-ENTRY at the `tandem`
  // key — so `setup --apply` after a `rotate-token` replaced the authenticated
  // entry with an unauthenticated one. Bounded: the auth middleware exempts
  // loopback, so only an off-loopback (Cowork/LAN) client then 401s, and while
  // ADR-056 ships the non-loopback bind dark there is none.
  //
  // Behind the SAME env-token refusal `rotate-token.ts` encodes. When the token
  // comes from `TANDEM_AUTH_TOKEN` or `CLAUDE_PLUGIN_OPTION_AUTH_TOKEN` (Tauri,
  // and Claude Code's plugin host) we deliberately write none: env wins at
  // runtime, so writing the FILE's token would put a superseded header on disk
  // that nothing later heals. No token file = today's behaviour, no header.
  // Called with no override, so `resolveAuthTokenCandidate` reports a source
  // only for those two env vars — presence of the token IS the refusal test.
  const { token: envToken } = resolveAuthTokenCandidate();
  const token = envToken !== undefined ? undefined : await readTokenOrWarn();

  for (const t of targets) {
    try {
      if (t.kind === "opencode") {
        await setUpOpencode(t, token, opts.opencodeWake);
        continue;
      }
      if (t.kind === "codex") {
        await connectCodex(t.configPath);
        continue;
      }
      // Opt-in since Track E: absent the flag this writes the tandem HTTP entry
      // and nothing else. It was default-on for Claude Code from #985 until an
      // inert shim was found suppressing the very signal built to warn about it.
      // An explicit `--with-channel-shim` with a missing build artifact already
      // hard-errored above.
      //
      // `resolveChannelShimIntent`, NOT `shouldRegisterChannelShim`, and the
      // difference is data loss. `setup --apply` is a re-run/heal command in
      // practice — `tandem doctor` prescribes it for a malformed config, a
      // missing entry and a stale Node path — and it arrives with
      // `withChannelShim: undefined` whenever the flag is absent. Re-deriving
      // from that turns "no opinion" into `false`, which `applyOpsForCli`
      // turns into an explicit REMOVE: a user who had opted in with
      // `--with-channel-shim` lost it the next time doctor sent them here.
      // Absent a flag, preserve; `--with-channel-shim` turns it on and
      // `--without-channel-shim` is the one `tandem setup` flag that removes it
      // (#1760). `--uninstall-scrub` and a confirmed wizard diff remove it too,
      // by their own explicit routes — what #1760 fixed is that no IMPLICIT
      // path removes it any more.
      //
      // `preserveShim` answers "should the entry exist"; `writeShim` answers
      // "may we derive its body". They differ on a `targetPushSupport ===
      // "none"` kind holding a hand-registered entry: `buildMcpEntries` is not
      // target-gated, so deriving there would overwrite the user's own
      // `command`/`args` and re-arm #1299's false "Registered for: Claude
      // Desktop".
      const preserveShim = await resolveChannelShimIntent(
        t.kind,
        t.configPath,
        opts.withChannelShim,
      );
      const writeShim = preserveShim && targetPushSupport(t.kind) !== "none";
      // The async probe (outer timer, SIGKILL), never a synchronous one: a
      // planted `node` that leaves a grandchild holding stdout cannot hang it.
      if (t.kind === "claude-code") await warmClaudeCodeBridge();
      const entries = buildMcpEntries(CHANNEL_DIST, {
        withChannelShim: writeShim,
        targetKind: t.kind,
        token,
      });
      await applyConfig(t.configPath, applyOpsForCli(entries, { withChannelShim: preserveShim }));
      console.error(`  \x1b[32m✓\x1b[0m ${t.label}`);
      // Recorded only on a SUCCESSFUL write — a target whose config failed to
      // save has no shim, whatever we intended for it.
      if (writeShim) shimRegisteredFor.push(t.label);
    } catch (err) {
      failures++;
      if (err instanceof ConfigRefusalError) refusals.push({ kind: t.kind, reason: err.reason });
      else if (err instanceof PathRejectedError) pathRejections.push(err.reason);
      console.error(
        `  \x1b[31m✗\x1b[0m ${t.label}: ${err instanceof Error ? err.message : String(err)}`,
      );
      if (t.kind === "codex") {
        const hint = codexByHandHint(t.configPath);
        if (hint !== null) console.error(hint);
      }
    }
  }
  return { failures, refusals, pathRejections, shimRegisteredFor };
}

/**
 * Report the push path honestly.
 *
 * This previously printed "Enabled — the channel shim is registered; Claude
 * Code receives events in real time" whenever `dist/channel/index.js` existed
 * on disk. Two separate things were wrong with that, and users hit both:
 *
 *   - It reported a FILE, not a WRITE. `shouldRegisterChannelShim` returns
 *     false for every Claude Desktop target, so `setup --apply
 *     --target=claude-desktop` claimed a shim it had never registered.
 *   - Registration is not delivery. The shim only *delivers* into a session
 *     that activated the channel, which needs the dev-channels flag and an
 *     interactive session — which is what made "Enabled" read as a lie.
 *
 * A third thing was wrong and outlived the first fix: this used to add that
 * "sessions Tandem starts pass it automatically." They do not, and never did.
 * The flag is parsed only on Claude Code's interactive path, and the launcher
 * spawns with `-p`; #1266 measured the same outcome end to end. Sessions Tandem
 * starts are woken over the supervisor's stdin instead, so they need nothing
 * from this report. See `src/shared/launcher/contract.ts`.
 */
export function printPushStatus(shimRegisteredFor: string[]): void {
  const pluginManifest = join(PACKAGE_ROOT, ".claude-plugin", "plugin.json");
  const devInstructions = existsSync(pluginManifest)
    ? `  For development you can load the package directly — skill, MCP entries\n` +
      `  and the wake, in an interactive session:\n\n` +
      `    claude --plugin-dir ${PACKAGE_ROOT}\n\n`
    : "";

  let status: string;
  if (shimRegisteredFor.length > 0) {
    status =
      `  \x1b[32mRegistered\x1b[0m for: ${shimRegisteredFor.join(", ")}\n` +
      "  Registered is not delivering. To receive events, a session you start\n" +
      "  yourself needs the channel flag:\n\n" +
      "    claude --dangerously-load-development-channels server:tandem-channel\n\n" +
      "  Without it, your edits and comments still reach Claude — on its next\n" +
      "  tandem_checkInbox rather than immediately. Sessions Tandem launches for\n" +
      "  you are woken directly and need neither the flag nor this shim.\n\n";
  } else if (!validateChannelShimPrereq(CHANNEL_DIST)) {
    status =
      "  \x1b[33mUnavailable\x1b[0m — dist/channel/index.js not found; Claude will see your\n" +
      "  work on its next tandem_checkInbox. Run 'npm run build' and re-run setup.\n\n";
  } else {
    // The Claude-Desktop-only case the old file check papered over.
    status =
      "  \x1b[33mNot registered\x1b[0m — no target in this run takes the channel shim.\n" +
      "  Claude will see your work on its next tandem_checkInbox.\n\n";
  }

  console.error(
    "\n\x1b[1mReal-time push notifications:\x1b[0m\n" +
      // Lead with the path that needs no install. Every other shipped surface
      // (doctor's push-path fix string, the wizard, SKILL.md) puts the
      // self-armed watch first; this file used to open on the channel shim, so
      // a `tandem setup --apply` user heard about two paths that need
      // installing and nothing about the one that does not.
      "  Simplest first: ask Claude to watch for updates. It can arm a watch on\n" +
      "  Tandem's wake stream itself — nothing to install, no flag — where Claude\n" +
      "  Code offers a Monitor tool. That tool is enabled per account, and on\n" +
      "  Bedrock, Vertex or Foundry, or with telemetry or nonessential traffic\n" +
      "  turned off, it also needs Claude Code 2.1.310 or later; on Windows it also\n" +
      "  needs Git Bash. A Claude Code permission rule that denies every Bash\n" +
      "  command removes the tool too, and one that asks about every Bash command\n" +
      "  prompts you each time the watch starts. The channel shim and the plugin\n" +
      "  below never need the tool, and Bash permission rules do not affect them.\n\n" +
      status +
      "  A Tandem plugin is also published (skill, MCP tools and a wake that needs no\n" +
      "  flag on Claude Code 2.1.333+ interactive sessions). It starts listening\n" +
      "  after Claude's first successful use of a Tandem tool in a session — so ask\n" +
      "  for Tandem by name. Its tools need Node on the PATH Claude Code itself\n" +
      "  started with (start `claude` from a terminal).\n" +
      "  Use one or the other — both active in one session deliver every event twice:\n\n" +
      CLAUDE_PLUGIN_INSTALL_COMMANDS.map((cmd) => `    ${cmd}\n`).join("") +
      "  If you added the marketplace before (as bloknayrb/tandem, say), run only the\n" +
      "  second: Claude Code can refuse the first.\n\n" +
      devInstructions,
  );
}
