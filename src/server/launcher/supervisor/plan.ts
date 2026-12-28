/**
 * Building a spawn's plan and its run files.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { STDIO_BRIDGE_DIST } from "../../integrations/apply.js";
import { ownershipEnabled } from "../../ownership-flag.js";
import { endSpawn, registerSpawn, type SpawnBind } from "../../sessions/owner-handle-bind.js";
import { childEnv } from "../child-env.js";
import { sessionCwdMatches } from "../cli-results.js";
import { runFileContents } from "../run-file-contents.js";
import {
  buildRunMcpConfig,
  ensureLauncherDir,
  launcherDirFor,
  loopbackBaseUrl,
  type PluginListLookup,
  RunFileError,
  sweepRunFiles,
  writeRunFile,
} from "../run-files.js";
import { mintOwnerHandle } from "../spawn-args.js";
import { type SpawnPlan, type SpawnRun } from "../supervisor-types.js";
import { setConfigured } from "./flags.js";
import { deleteRunFileTracked } from "./holds.js";
import { deferredRunStart } from "./presence.js";
import { readIntegration, readSavedSession, resolveCwd } from "./saved.js";
import { type SupervisorState } from "./state.js";

/**
 * Mint this spawn's owner handle and write its run files (#2358 PR 3a,
 * Requirement 1). Called only while ownership is on, after admission (no
 * handle is minted for a spawn refused before the write, R1.1). The spawn's
 * state is registered BEFORE the files are written (R4.1), and is not
 * current until its child starts (`markSpawnStarted` in `spawnOnce`).
 *
 * `null` means "launch with neither flag" (R1.5, Rulings D4 and D11): no
 * usable bridge script, a bound address that is not a loopback literal, or
 * any fail-closed step of R1.6. One line names the failed step, never a
 * file's contents, and nothing is left behind.
 *
 * The settings file's keys include every `tandem@…` key Claude Code itself
 * reports installed (`claudeBin plugin list --json`, smoke S1 on Windows: an
 * account-synced `tandem@synced` is in no settings file). The lookup runs
 * beside the directory checks and the creation and ACL check of both run
 * files (#2440), and is bounded by `PLUGIN_LIST_DEADLINE_MS`. Both files stay
 * empty until it settles: the owner handle is on disk no longer than before. It falls back to S1's pre-fix
 * state, not to safety: no answer writes only the keys the settings files and
 * `ALWAYS_DISABLED_PLUGIN_KEY` give, after one line naming the reason, so an
 * account-synced key it would have found stays enabled for that run.
 */
export async function prepareRun(
  sup: SupervisorState,
  plan: SpawnPlan,
  claudeBin: string,
): Promise<SpawnRun | null> {
  const baseUrl = loopbackBaseUrl(sup.getBoundMcpAddress());
  if (baseUrl === null) {
    console.error(
      "[Launcher] Not passing the run files: this server's MCP address is not 127.0.0.1 or ::1",
    );
    return null;
  }
  const bridgeScript = sup.opts.stdioBridgeScript ?? STDIO_BRIDGE_DIST;
  if (!fs.existsSync(bridgeScript)) {
    console.error(
      "[Launcher] Not passing the run files: the stdio bridge script is missing from this install",
    );
    return null;
  }
  const handle = mintOwnerHandle();
  const written: string[] = [];
  let ended = false;
  let bind: SpawnBind | undefined;
  const discard = (): void => {
    if (ended) return;
    ended = true;
    if (bind) endSpawn(bind);
    for (const file of written) deleteRunFileTracked(sup, file);
  };
  try {
    let mcpConfigPath = "";
    bind = registerSpawn({
      handle,
      sessionId: plan.sessionId,
      // Probe 11: the file is read only at start, so it goes at first bind.
      onFirstBind: () => {
        if (mcpConfigPath) deleteRunFileTracked(sup, mcpConfigPath);
        // #2358 PR 3b-1, R2.8: latch "ever bound" here; the run start is
        // decided and announced at the deferred bind point, a microtask that
        // runs once `confirmBind` has returned and `noteOwnerHandleBind`
        // has recorded the transport's bind.
        const rec = bind ? sup.recordBySerial.get(bind.serial) : undefined;
        if (rec) {
          rec.everBound = true;
          queueMicrotask(() => deferredRunStart(sup, rec));
        }
      },
    });
    const dir = launcherDirFor(sup.opts.integrationsBase);
    const env = childEnv();
    // Started first, awaited only once both files are created and checked: it
    // never rejects, so leaving it in flight when a check throws loses nothing.
    const installedLookup = sup
      .listInstalledPlugins({ claudeBin, env, cwd: plan.cwd })
      .catch((): PluginListLookup => ({ ok: false, reason: "spawn" }));
    await ensureLauncherDir(dir, { create: true, acl: sup.runFileAcl });
    // #2440: the two files' per-file checks (on Windows each a PowerShell
    // `Get-Acl` read) run at the same time. Everything that could throw is
    // evaluated first, so no write starts unless both start. The contents are
    // deferred: each file is created and checked while the plugin lookup is
    // still running (about a second on Windows, longer than the checks), and
    // written once it has settled. `allSettled`,
    // never `Promise.all`: both writes have settled before anything is
    // decided, so a file created by the one still in flight is always in
    // `written` for `discard`, and a second rejection is never unhandled.
    const mcpValue = buildRunMcpConfig({
      nodePath: process.execPath,
      bridgeScript,
      baseUrl,
      handle,
    });
    const contents = runFileContents({
      installedLookup,
      mcpValue,
      env,
      cwd: plan.cwd,
      settingsHome: sup.opts.claudeSettingsHome,
    });
    const mcpSuffix = sup.opts.runFileNameSuffix?.("mcp");
    const settingsSuffix = sup.opts.runFileNameSuffix?.("settings");
    const [mcpResult, settingsResult] = await Promise.allSettled([
      writeRunFile(dir, "mcp", contents.mcp, sup.runFileAcl, mcpSuffix),
      writeRunFile(dir, "settings", contents.settings, sup.runFileAcl, settingsSuffix),
    ]);
    if (mcpResult.status === "fulfilled") {
      mcpConfigPath = mcpResult.value;
      written.push(mcpConfigPath);
    }
    if (settingsResult.status === "fulfilled") written.push(settingsResult.value);
    // Both failed: mcp's step is the one logged, whichever rejected first.
    if (mcpResult.status === "rejected") throw mcpResult.reason;
    if (settingsResult.status === "rejected") throw settingsResult.reason;
    const settingsPath = settingsResult.value;
    if (sup.opts.runFileWriteHold) await sup.opts.runFileWriteHold();
    const run: SpawnRun = {
      bind,
      mcpConfigPath,
      settingsPath,
      ...contents.texts(),
      args: ["--mcp-config", mcpConfigPath, "--settings", settingsPath],
      discard,
    };
    return run;
  } catch (err) {
    discard();
    const step = err instanceof RunFileError ? err.step : "unexpected";
    console.error(`[Launcher] Not passing the run files: ${step} failed`);
    return null;
  }
}

/** The boot sweep (R1.9): once per supervisor, before its first spawn, only
 * while ownership is on and this process holds the store lock. Never throws. */
export async function sweepRunFilesOnce(sup: SupervisorState): Promise<void> {
  if (sup.runFilesSwept || !ownershipEnabled()) return;
  sup.runFilesSwept = true;
  try {
    if (!sup.storeLockHeld()) return;
    await sweepRunFiles(launcherDirFor(sup.opts.integrationsBase), { acl: sup.runFileAcl });
  } catch (err) {
    console.error(
      `[Launcher] Run-file sweep failed (non-fatal): ${err instanceof RunFileError ? err.step : "error"}`,
    );
  }
}

/** `throwIfMalformed`: a start nobody is watching (a crash restart, a licence
 * resume). A half-written `integrations.json` read as empty would say "no
 * integration" and stay stopped with no error and no retry (#2145). */
export async function buildPlan(
  sup: SupervisorState,
  cwdOverride?: string,
  throwIfMalformed = false,
): Promise<SpawnPlan | null> {
  const integration = await readIntegration(sup, throwIfMalformed);
  setConfigured(sup, integration !== null);
  if (!integration) return null;

  const { cwd, fromOverride, workingDirectoryIgnored } = resolveCwd(sup, integration, cwdOverride);
  // The last exit's verdict may clear the session; let it land first.
  if (sup.pendingExitVerdict !== null) await sup.pendingExitVerdict;
  const saved = readSavedSession(sup);

  // The resume decision is made HERE, against the planned cwd, rather than at
  // each caller — see `sessionCwdMatches`. `spawnOnce` rewrites the session
  // file whenever `resuming` is false, so a mismatch self-heals.
  let sessionId: string;
  let resuming: boolean;
  let loginRecheck = false;
  if (saved !== undefined && sessionCwdMatches(saved.cwd, cwd)) {
    sessionId = saved.sessionId;
    resuming = true;
    loginRecheck = saved.loginRecheckOwed === true;
  } else {
    if (saved !== undefined) {
      console.error(
        `[Launcher] Saved session belongs to ${saved.cwd} — starting a fresh session in ${cwd}`,
      );
    }
    sessionId = randomUUID();
    resuming = false;
  }

  return {
    integration,
    cwd,
    cwdFromOverride: fromOverride,
    workingDirectoryIgnored,
    sessionId,
    resuming,
    loginRecheckOwed: loginRecheck,
  };
}
