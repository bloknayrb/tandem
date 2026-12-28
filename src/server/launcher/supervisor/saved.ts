/**
 * What the supervisor reads from and writes to disk about a session: the integration, the saved
 * session file, the working directory.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import fs from "node:fs";
import path from "node:path";
import {
  type ClaudeCodeIntegration,
  type IntegrationConfig,
} from "../../../shared/integrations/contract.js";
import { type WorkingDirectoryIgnored } from "../../../shared/launcher/contract.js";
import { createIntegrationsStore } from "../../integrations/storage.js";
import { sanitizeForLog } from "../../log-sanitize.js";
import { classifyRouteCwd, resolveSafeCwd } from "../safe-cwd.js";
import { homeCwd, isLaunchableClaudeCode } from "../spawn-args.js";
import { SESSION_FILE_NAME, UUID_V4_PATTERN } from "../supervisor-timing.js";
import { type SavedSession, type SpawnPlan } from "../supervisor-types.js";
import { type SupervisorState } from "./state.js";

export async function readIntegration(
  sup: SupervisorState,
  throwIfMalformed: boolean,
): Promise<ClaudeCodeIntegration | null> {
  const store = createIntegrationsStore(sup.opts.integrationsBase);
  const file = await (throwIfMalformed ? store.readOrThrowIfMalformed() : store.read());
  const found = file.integrations.find(isLaunchableClaudeCode);
  return found ?? null;
}

function sessionFilePath(sup: SupervisorState): string {
  return path.join(sup.opts.integrationsBase, SESSION_FILE_NAME);
}

export function readSavedSession(sup: SupervisorState): SavedSession | undefined {
  try {
    const raw = fs.readFileSync(sessionFilePath(sup), "utf8");
    const parsed = JSON.parse(raw) as {
      sessionId?: unknown;
      cwd?: unknown;
      loginRecheckOwed?: unknown;
    };
    if (typeof parsed.sessionId !== "string") return undefined;
    // UUID-shape gate: anything else is either corruption or tampering.
    if (!UUID_V4_PATTERN.test(parsed.sessionId)) {
      console.error("[Launcher] launcher-session.json sessionId is not UUID-shaped — ignoring");
      return undefined;
    }
    // Absent is the documented legacy case. Present-but-not-a-string is
    // corruption or tampering — only this module writes the file, and it
    // always writes a string. Both end up on the permissive "resume anywhere"
    // branch, so the corrupt one gets a log line for symmetry with the
    // sessionId gate above; without it a tampered file changes launcher
    // behaviour leaving no trace at all.
    if ("cwd" in parsed && typeof parsed.cwd !== "string") {
      console.error("[Launcher] launcher-session.json cwd is not a string — treating as unknown");
    }
    return {
      sessionId: parsed.sessionId,
      // Deliberately `undefined` rather than defaulted — `sessionCwdMatches`
      // decides what an unknown origin means, in one place.
      cwd: typeof parsed.cwd === "string" ? parsed.cwd : undefined,
      loginRecheckOwed: parsed.loginRecheckOwed === true,
    };
  } catch (err) {
    // ENOENT is the normal "no session yet" path and must stay silent.
    // Anything else — malformed JSON, EACCES, a file truncated by a kill
    // mid-write (this is not an atomic write) — silently drops the user's
    // conversation, so say so.
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.error("[Launcher] Could not read launcher-session.json — starting fresh:", err);
    }
    return undefined;
  }
}

/** `cwd` is written alongside the id because a Claude Code session is only
 * resumable from the directory it was created in — see `sessionCwdMatches`. */
export function writeSavedSession(
  sup: SupervisorState,
  sessionId: string,
  cwd: string | undefined,
  loginRecheck = false,
): void {
  const record: SavedSession = { sessionId, cwd };
  if (loginRecheck) record.loginRecheckOwed = true;
  try {
    fs.writeFileSync(sessionFilePath(sup), JSON.stringify(record, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch (err) {
    console.error("[Launcher] Failed to persist session id:", err);
  }
}

/** Record or drop `loginRecheckOwed` on the saved session (#1780), keeping
 * its id and its CREATED cwd as they are. A no-op when the file no longer
 * names `sessionId` — it was cleared or replaced, so the next spawn is fresh
 * and its bootstrap turn is the re-check anyway. */
export function persistLoginRecheck(sup: SupervisorState, sessionId: string, owed: boolean): void {
  const saved = readSavedSession(sup);
  if (saved?.sessionId !== sessionId || saved.loginRecheckOwed === owed) return;
  writeSavedSession(sup, saved.sessionId, saved.cwd, owed);
}

export function clearSavedSession(sup: SupervisorState): void {
  try {
    fs.unlinkSync(sessionFilePath(sup));
  } catch {
    // best-effort
  }
}

/**
 * Persist an explicitly-requested cwd as the integration's `workingDirectory`.
 *
 * Without this, the first crash silently undoes the move: `scheduleRestart` →
 * `startInternal` → `buildPlan()` is called with NO override, so `resolveCwd`
 * falls back through the integration to `homeCwd()` and Claude reappears in
 * the folder the user just moved it out of. Persisting is what makes "restart
 * Claude here" also mean "and stay here" — across restarts and across a Tandem
 * restart.
 *
 * Called with the RESOLVED `plan.cwd`, not the caller's raw string, so what is
 * stored is exactly what the spawn runs in.
 *
 * Best-effort: a write failure is logged, never thrown. The spawn that follows
 * still uses the requested cwd, so a failed write costs durability only —
 * strictly less than failing the relaunch the user asked for.
 *
 * Deliberately NOT shared with `makeWorkingDirHandler` (`api-routes.ts`), which
 * does the same read-modify-write from the Settings route. That one validates a
 * raw user string, supports clearing to `null`, and 404s on a missing
 * integration; this one takes an already-resolved path and stays silent. It
 * also selects the integration with `readIntegration`'s predicate
 * (`isLaunchableClaudeCode`, i.e. `apply !== "skip"`) rather than the route's
 * looser `kind === "claude-code"`, because the entry to update is the one the
 * supervisor actually launches — both take the FIRST match, so they differ
 * only when the first claude-code entry is skipped and a live one follows it.
 * When those two entries do differ, the Settings UI reads the route's entry
 * while the launcher runs the supervisor's, so Settings can display a working
 * directory the launcher ignores — and every Settings edit then writes
 * somewhere the launcher never reads. Reconciling the two predicates is a
 * Settings-route behaviour change (an entry whose only claude-code
 * integration is `apply: "skip"` would start 404-ing) and is left deliberate
 * here.
 *
 * Known gap: neither path holds a cross-module lock, so any concurrent
 * `integrations.json` writer landing between this read and write loses one of
 * the two updates — not just a Settings save, but the wizard's whole-array
 * `POST /api/integrations`, `applyConfig`, and `tandem setup --apply`, which
 * are likelier collisions. Narrow because the surfaces are single-user and
 * separately inflight-guarded (NOT because they are loopback — since #1293
 * `assertLoopbackForMutation` does gate unconditionally, but a loopback
 * boundary bounds *who* can race, not whether two local writes interleave).
 * Fixing it properly belongs in the store, not here.
 */
async function persistWorkingDirectory(sup: SupervisorState, cwd: string): Promise<void> {
  try {
    const store = createIntegrationsStore(sup.opts.integrationsBase);
    const file = await store.read();
    const idx = file.integrations.findIndex(isLaunchableClaudeCode);
    if (idx === -1) {
      // Expected-impossible: `buildPlan` just found one. Reachable only if the
      // entry was removed or skipped between its read and ours (the wizard's
      // whole-array POST, a hand edit, a sync tool). Loudest branch, not the
      // quietest — silence here reads as a successful move that then reverts.
      console.error(
        "[Launcher] claude-code integration vanished between plan and persist — working directory not saved",
      );
      return;
    }
    const current = file.integrations[idx] as ClaudeCodeIntegration;
    if (current.workingDirectory === cwd) return; // no-op write
    await store.write({
      ...file,
      integrations: file.integrations.map(
        (entry, i): IntegrationConfig =>
          i === idx ? { ...current, workingDirectory: cwd } : entry,
      ),
    });
  } catch (err) {
    console.error("[Launcher] Failed to persist workingDirectory:", err);
  }
}

/**
 * Persist a caller-requested cwd, under TWO conditions. Both are load-bearing
 * and each guards a different way of durably moving Claude somewhere the user
 * never asked for.
 *
 * **1. The caller must have meant it (`persistCwd`).** A cwd on the wire is
 * not evidence of intent. `relaunchClaudeCode()` — the "Restart Claude Code"
 * recovery chip on the status pill, empty state and AI toast — runs
 * `relaunchHere(…, { cwdRequired: false })`, which still *sends*
 * `dirname(activeDocumentPath)` whenever any tab is open; it is bare only in
 * the empty state. Persisting that would mean clicking a RECOVERY button with
 * a stray note open silently repoints Claude at that note's folder forever.
 * Only the palette's explicit "relaunch here" (`cwdRequired: true`) sets this.
 *
 * **2. The request must have been honored.** `resolveCwd` short-circuits on
 * `override ?? workingDirectory`, so a present-but-unresolvable override does
 * NOT fall back to the configured directory — it drops through to
 * `os.homedir()`. Persisting that would overwrite the user's project folder
 * with home. Narrow (both callers pre-validate via `resolveRouteCwd`, so it
 * needs a TOCTOU — a rename, an unmounted drive, an AV hold on
 * `realpathSync`) but silent, durable, and destructive.
 *
 * That second question is answered by `resolveCwd` — the one function that
 * decides it — and carried on `SpawnPlan.cwdFromOverride`, rather than being
 * reconstructed here by resolving the same string a second time. Two
 * independent `realpathSync` calls only have to AGREE for this to be correct,
 * and the direction where the second one succeeds after the first failed is
 * the worse one: it persists a folder the spawn is not running in. One
 * resolution has no second answer to drift from — which also eliminates,
 * rather than merely tolerating, a future change to `resolveCwd`'s fallback
 * order. `plan.cwd` is therefore byte-identical to what the spawn runs in.
 *
 * Residual TOCTOU: `resolveCwd` home-confines too since #1822 item 4a, so
 * the route's check and the spawn's check agree — but both are a realpath
 * taken BEFORE `spawn` `chdir`s by path string. A symlink swap after
 * `buildPlan` still lands the spawn outside home, and a `persistCwd` request
 * records `plan.cwd`, the pre-swap canonical path. That narrows the window;
 * it does not close it. Persisting `plan.cwd` closes only the divergence
 * between the persisted and the resolved value.
 *
 * Note the write lands BEFORE `spawnOnce`, so a spawn that then throws leaves
 * the setting already moved. Deliberate: the user asked to move, and the next
 * restart should still honour it.
 */
export async function persistRequestedCwd(
  sup: SupervisorState,
  plan: SpawnPlan,
  requested: string | undefined,
  persistCwd: boolean | undefined,
): Promise<void> {
  if (!persistCwd || requested === undefined) return;
  if (!plan.cwdFromOverride) {
    // The request did not survive resolution (a rename, an unmounted share,
    // an AV hold on `realpathSync` between the route's check and ours). The
    // spawn is about to run somewhere else; saying so is the whole point —
    // the user asked to move Claude permanently and it did not happen, and
    // this was the only untraced branch in a change whose purpose is
    // removing exactly that.
    console.error(
      `[Launcher] Requested working directory ${sanitizeForLog(requested)} could not be resolved — spawning in ${plan.cwd}, workingDirectory left unchanged`,
    );
    return;
  }
  await persistWorkingDirectory(sup, plan.cwd);
}

export function resolveCwd(
  sup: SupervisorState,
  integration: ClaudeCodeIntegration,
  override?: string,
): {
  cwd: string;
  fromOverride: boolean;
  workingDirectoryIgnored: WorkingDirectoryIgnored | undefined;
} {
  const candidate = override ?? (integration as { workingDirectory?: unknown }).workingDirectory;
  let rejected: WorkingDirectoryIgnored["reason"] | undefined;
  if (typeof candidate === "string") {
    // Home-confined, like the HTTP routes (#1822 item 4a). The saved
    // `workingDirectory` is writable through `POST /api/integrations` and by
    // hand, so the permissive resolver used here before let either point the
    // next spawn at any directory on disk. ONE resolution decides both the
    // cwd and, on refusal, which reason Settings shows — never a second
    // realpath of the same string (see `persistRequestedCwd`). The check is a
    // realpath taken before `spawn` `chdir`s by path string, so a symlink
    // swap is narrowed, not closed.
    const verdict = classifyRouteCwd(candidate, { homeOverride: sup.opts.homeOverride });
    // `override !== undefined`, not truthiness: this must report which INPUT
    // was honored, and an empty-string override (rejected upstream by the
    // routes, but not by this function) would read as "no override".
    if (verdict.ok) {
      return {
        cwd: verdict.cwd,
        fromOverride: override !== undefined,
        workingDirectoryIgnored: undefined,
      };
    }
    rejected = verdict.reason;
  }
  const cwd = sup.opts.homeOverride
    ? (resolveSafeCwd(sup.opts.homeOverride) ?? sup.opts.homeOverride)
    : homeCwd();
  // Reported only for the saved `workingDirectory`. An OVERRIDE that failed
  // is reported by `persistRequestedCwd` when the request asked to persist
  // it; a non-persisting one (relaunch-here) is not logged, which is
  // tolerable only because every route home-confines its override first, so
  // reaching here takes a rename or symlink swap between the two checks. The launch never fails on this — it falls back to home, as an
  // unresolvable directory always has. The log line is for triage; the
  // user's signal is `workingDirectoryIgnored`, which
  // `GET /api/launcher/status` carries (loopback only) to Settings.
  if (override === undefined && typeof candidate === "string" && rejected !== undefined) {
    console.error(
      `[Launcher] workingDirectory ${sanitizeForLog(candidate)} is ${
        rejected === "outside-home" ? "not inside home" : "not a directory that resolves"
      } — spawning in ${cwd}`,
    );
    return {
      cwd,
      fromOverride: false,
      workingDirectoryIgnored: { reason: rejected, workingDirectory: candidate },
    };
  }
  return { cwd, fromOverride: false, workingDirectoryIgnored: undefined };
}
