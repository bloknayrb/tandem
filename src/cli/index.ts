/**
 * Tandem CLI — entry point for the `tandem` global command.
 * Shebang is added by tsup banner at build time.
 *
 * Usage: run `tandem --help` for the full subcommand list. It is built below
 * from a single template literal, so that is the one place the list can go
 * stale — a second copy here had already drifted, omitting `start`,
 * `rotate-token`, `activate`, `license`, `mcp-stdio`, `channel`, `monitor` and
 * `--uninstall-scrub`.
 */

import { nodeVersionError } from "./node-version.js";

// Must run before any Tandem code — npm's `engines` field only warns at
// install time, so an old-Node user otherwise reaches a cryptic runtime
// failure deep in the server. update-notifier is imported dynamically below
// so it can't evaluate ahead of this guard. (In the bundled CLI, tsup's
// splitting:false inlines the subcommand modules and hoists their external
// deps — zod, the MCP SDK, env-paths — above this guard; those all load
// cleanly on Node 18/20, so the guard still fires before anything breaks.)
const versionError = nodeVersionError(process.version);
if (versionError) {
  console.error(versionError);
  process.exit(1);
}

process.once("uncaughtException", (err: unknown) => {
  const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
  try {
    process.stderr.write(`[tandem cli] uncaughtException: ${msg}\n`);
  } catch {
    /* EPIPE */
  }
  process.exit(1);
});
process.once("unhandledRejection", (reason: unknown) => {
  const detail = reason instanceof Error ? reason.message : String(reason);
  process.stderr.write(`[tandem cli] unhandledRejection: ${detail}\n`);
  process.exit(1);
});

// Injected at build time by tsup define; declared here for TypeScript
declare const __TANDEM_VERSION__: string;
const version = typeof __TANDEM_VERSION__ !== "undefined" ? __TANDEM_VERSION__ : "0.0.0-dev";

const args = process.argv.slice(2);

if (args.includes("--help") || args.includes("-h")) {
  console.log(`tandem v${version}

Usage:
  tandem                            Start the Tandem server (prints the editor URL)
  tandem start                      Explicit alias for bare \`tandem\`
  tandem setup                      Print first-run setup guidance (setup is wizard-driven)
  tandem setup --apply              Write MCP config to detected AI clients non-interactively
  tandem setup --apply --force      Apply to default paths regardless of detection
  tandem setup --apply --target=<client>
                                    Restrict --apply to claude-code, claude-desktop,
                                    opencode or codex (repeatable)
  tandem setup --apply --with-channel-shim
                                    Also register the stdio channel shim (legacy opt-in)
  tandem setup --apply --without-channel-shim
                                    Remove the stdio channel shim registration
  tandem setup --apply --target=opencode --without-opencode-wake
                                    Remove the plugin that wakes OpenCode when
                                    something new arrives in Tandem, and leave
                                    it out of later setups
  tandem setup --apply --target=opencode --with-opencode-wake
                                    Add that plugin again after leaving it out
  tandem doctor                     Diagnose setup issues (Node version, MCP config,
                                    ports, server health, push path, annotation
                                    store)
  tandem doctor --json              Same checks, emit a single JSON report on stdout
  tandem rotate-token               Rotate the auth token with a 60-second grace window
  tandem activate <license|path>    Activate a signed license (string or file path)
  tandem deactivate                 Remove this device's license (local only; nothing
                                    is sent, no seat released)
  tandem license                    Show the current license / trial status
  tandem --uninstall-scrub          Remove Tandem's MCP entries, skill, and Cowork
                                    registration from Claude configs. Run it
                                    yourself before uninstalling — no uninstaller
                                    runs it; the Windows one runs the desktop
                                    app's own scrub, which leaves MCP entries and
                                    the skill in place
  tandem mcp-stdio                  Run as a stdio MCP server proxying to local HTTP
                                    (used by the plugin, and as the fallback
                                    Claude Desktop entry; requires
                                    tandem server running on the host)
  tandem channel                    Run the Tandem channel shim (stdio MCP)
                                    (used by the plugin's tandem-channel entry)
  tandem monitor                    Run the Tandem plugin monitor: stream wake
                                    lines to stdout for Claude Code to surface as
                                    notifications (used by the plugin's
                                    experimental.monitors entry, which starts it
                                    when the tandem skill is first used in a
                                    session; needs no flag)
  tandem --version
  tandem --help
`);
  process.exit(0);
}

if (args.includes("--version") || args.includes("-v")) {
  console.log(version);
  process.exit(0);
}

// --help/--version exit above without paying the import. Skipped for stdio
// subcommands — the output is machine-consumed by Claude Desktop's plugin
// loader, and any incidental write risks corrupting the MCP wire or producing
// log noise no human will ever read.
const isStdioMode = args[0] === "mcp-stdio" || args[0] === "channel" || args[0] === "monitor";
if (!isStdioMode) {
  const { default: updateNotifier } = await import("update-notifier");
  updateNotifier({ pkg: { name: "tandem-editor", version } }).notify();
}

try {
  if (args[0] === "--uninstall-scrub") {
    // Run by hand on any platform before removing the app — nothing invokes it
    // automatically. The Tauri NSIS uninstall hook runs the DESKTOP binary's
    // --uninstall-scrub (src-tauri/src/uninstall_scrub.rs), which never reaches
    // this file. Removes Tandem's MCP config entries + bundled skill
    // everywhere; Cowork plugin entries + firewall rules on Windows. See the
    // docblock in ./uninstall-scrub.ts for how the two scrubs divide.
    const { runUninstallScrub } = await import("./uninstall-scrub.js");
    const exitCode = await runUninstallScrub();
    process.exit(exitCode);
  } else if (args[0] === "setup") {
    const { runSetup, parseTargetArgs, parseChannelShimArgs, parseOpencodeWakeArgs } = await import(
      "./setup.js"
    );
    // `--target=claude-code` / `--target=claude-desktop`, repeatable. Warn on
    // unrecognized values so a typo doesn't silently become a confusing "No
    // matching installations" downstream.
    const { targets, unknown } = parseTargetArgs(args);
    for (const t of unknown) {
      console.error(
        `[tandem] Ignoring unrecognized --target value "${t}" (expected claude-code, claude-desktop or opencode).`,
      );
    }
    // If the user asked for targets but NONE resolved, fail closed rather than
    // falling through to "no filter → apply to every detected client" — writing
    // config to clients they didn't ask for is a surprising side effect on a
    // --apply write path.
    if (unknown.length > 0 && targets.length === 0) {
      console.error(
        "[tandem] No valid --target values given (expected claude-code, claude-desktop or opencode); refusing to apply to all clients. Aborting.",
      );
      process.exit(1);
    }
    // `undefined` when neither flag is given, NOT `false`, and the distinction
    // is data loss: `resolveChannelShimIntent` treats absent as "preserve what
    // is there" and `false` as "remove it", so collapsing the two would make
    // `tandem setup --apply` delete a deliberate opt-in. `--without-channel-shim`
    // is the only `tandem setup` flag that removes it (#1760) — `--uninstall-scrub`
    // and a confirmed wizard diff still remove it by their own explicit routes;
    // refuse both flags at once before any write rather than guessing which one
    // the user meant.
    const shim = parseChannelShimArgs(args);
    if (shim.conflict) {
      console.error(
        "[tandem] --with-channel-shim and --without-channel-shim are mutually exclusive. Aborting.",
      );
      process.exit(1);
    }
    const wake = parseOpencodeWakeArgs(args);
    if (wake.conflict) {
      console.error(
        "[tandem] --with-opencode-wake and --without-opencode-wake are mutually exclusive. Aborting.",
      );
      process.exit(1);
    }
    await runSetup({
      apply: args.includes("--apply"),
      force: args.includes("--force"),
      withChannelShim: shim.intent,
      opencodeWake: wake.intent,
      targets,
    });
  } else if (args[0] === "mcp-stdio") {
    const { runMcpStdio } = await import("./mcp-stdio.js");
    await runMcpStdio();
  } else if (args[0] === "channel") {
    const { runChannelCli } = await import("./channel.js");
    await runChannelCli();
  } else if (args[0] === "monitor") {
    // The plugin's experimental.monitors[] entry runs `npx -y
    // tandem-editor@<v> monitor`. Import the RUNTIME (../monitor/run.js),
    // NOT ../monitor/index.js — index.js carries the standalone auto-run
    // whose isDirectRun guard resolves TRUE inside the bundled CLI, which
    // would fire main() a SECOND time (a doubled SSE subscription emitting
    // every event twice). Dynamic + in-branch so the monitor runtime's
    // module-load console→stderr redirect never fires for other commands.
    const { main } = await import("../monitor/run.js");
    await main();
  } else if (args[0] === "doctor") {
    // The doctor logic is bundled into dist/cli (imported, not spawned):
    // scripts/ is NOT shipped in the npm package, so a spawn would have
    // nothing to run in a global install. See src/cli/doctor.ts for the
    // full rationale. --json emits a single JSON report on stdout.
    const { runDoctorCli } = await import("./doctor.js");
    const exitCode = await runDoctorCli({ json: args.includes("--json") });
    process.exit(exitCode);
  } else if (args[0] === "rotate-token") {
    const { rotateToken } = await import("./rotate-token.js");
    await rotateToken();
  } else if (args[0] === "activate") {
    const { runActivate } = await import("./license.js");
    await runActivate(args);
  } else if (args[0] === "deactivate") {
    const { runDeactivate } = await import("./license.js");
    await runDeactivate();
  } else if (args[0] === "license") {
    const { runLicenseStatus } = await import("./license.js");
    await runLicenseStatus();
  } else if (!args[0] || args[0] === "start") {
    const { runStart } = await import("./start.js");
    runStart();
  } else {
    console.error(`Unknown command: ${args[0]}`);
    console.error("Run 'tandem --help' for usage.");
    process.exit(1);
  }
} catch (err) {
  console.error(`\n[Tandem] Fatal error: ${err instanceof Error ? err.message : String(err)}`);
  console.error("If this persists, try reinstalling: npm install -g tandem-editor\n");
  process.exit(1);
}
