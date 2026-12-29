/**
 * Reading and writing the launcher's settings, and the check that the Claude command is usable.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import {
  type LauncherSettings,
  type LauncherSettingsPatch,
} from "../../../shared/launcher/contract.js";
import { updateLauncherSettings } from "../settings.js";
import { setLastError } from "./flags.js";
import { type SupervisorState } from "./state.js";

/**
 * Nothing startable resolved (#2199): record it where the status shows it,
 * and spawn nothing. Never a bare name in its place — on Windows the
 * reaper's `CreateProcessW` would search the user's working directory for
 * it first. Trips no breaker: there is no child and no loop, and a tripped
 * breaker would make the next setup Apply hold instead of start. Recorded
 * only with no child alive, so a Restart refused here leaves a running
 * Claude's clean status alone.
 */
export function recordCliUnusable(sup: SupervisorState, where: string): void {
  if (sup.child === null) setLastError(sup, "cli-unusable");
  console.error(
    `[Launcher] ${where}: Claude Code was not found (PATH, ~/.local/bin, TANDEM_CLAUDE_CMD) — not spawning`,
  );
}

/** Read the settings for a start (#2195); see `lastGoodSettings`. */
export async function readSettingsNow(sup: SupervisorState): Promise<LauncherSettings> {
  const generation = sup.settingsGeneration;
  const read = await sup.readSettings();
  if (generation !== sup.settingsGeneration && sup.lastGoodSettings) return sup.lastGoodSettings;
  if (read.source === "fallback") {
    // Kept for the start mode's sake, but never the safety-check grant.
    if (!sup.lastGoodSettings) return read.settings;
    sup.lastGoodSettings = { ...sup.lastGoodSettings, skipSafetyCheck: false };
    return sup.lastGoodSettings;
  }
  sup.lastGoodSettings = read.settings;
  return read.settings;
}

/** The newest settings known at spawn time. A Settings change that lands
 * while a start is between its read and its spawn (an unlocked crash restart
 * awaiting its plan) updates `lastGoodSettings` and finds no child to apply
 * to, so the spawn must take it from there rather than from its own read. */
export function latestSettings(sup: SupervisorState, read: LauncherSettings): LauncherSettings {
  return sup.lastGoodSettings ?? read;
}

export function idleMsFor(sup: SupervisorState, settings: LauncherSettings): number | null {
  return settings.lifetime === "idle" ? settings.idleMinutes * sup.idleMinuteMs : null;
}

/** `probeCliUsable`, total and failing OPEN (a probe that could not run is
 * not evidence the CLI is missing). Both breaker trips call it from inside a
 * child `error`/`exit` emit, where a throw is an uncaughtException — see
 * `scheduleRestart`. `fallback` names what is reported instead. */
export function probeCliUsableFailOpen(sup: SupervisorState, fallback: string): boolean {
  try {
    return sup.probeCliUsable();
  } catch (err) {
    console.error(`[Launcher] CLI probe failed; reporting ${fallback}:`, err);
    return true;
  }
}

/** Every settings write. One that lands also saves a safety check that was
 * turned back on when nothing could be saved, or the file's older `true`
 * would come back at the next start. */
export async function writeSettings(
  sup: SupervisorState,
  patch: LauncherSettingsPatch,
): Promise<LauncherSettings> {
  const owed = sup.safetyCheckForcedOn ? { skipSafetyCheck: false, ...patch } : patch;
  sup.lastGoodSettings = await updateLauncherSettings(
    sup.opts.integrationsBase,
    owed,
    sup.lastGoodSettings,
  );
  sup.settingsGeneration += 1;
  if (owed.skipSafetyCheck !== undefined) sup.safetyCheckForcedOn = false;
  return sup.lastGoodSettings;
}
