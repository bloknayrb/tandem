import type { StartOrWakeCause } from "../launcher/supervisor-options.js";
import type { Supervisor } from "../launcher/supervisor-types.js";
import {
  noteFailedBind,
  noteTandemPresence,
  replayModeKnownAfterSupervisorStart,
} from "../ownership/changes.js";
import { noteOwnSpawnStarted, setOwnSpawnSource } from "../ownership/lifecycle.js";
import { noteTandemRunStart } from "../ownership/published.js";
import {
  setLauncherFactsSource,
  setRequestWakeSink,
  setStartOrWakeSink,
  setTandemPresenceSource,
} from "../ownership/seams.js";
import { requestOwnershipPublish } from "../ownership-publish.js";
import { isShuttingDown } from "../shutdown-state.js";
import { isAcpManagedAgentSelected, isAgentSwitching } from "./managed-agent.js";
import type { AcpSupervisor } from "./supervisor.js";

/**
 * Where document ownership meets the agent Tandem runs (#2358, ADR-060).
 *
 * Ownership knows one own agent, the `tandem` record. Which program that is
 * may change while Tandem runs, so nothing here is wired to one of them:
 * every question is put to the agent selected at that moment, and what the
 * other one announces is not passed on. In the middle of a switch nobody is
 * present.
 */

let claude: Supervisor | null = null;
let acp: AcpSupervisor | null = null;
let announced = false;
/** The managed agent's facts as last published. Recomputing every document's
 *  owner for a turn or a card would cost much and change nothing. */
let publishedFacts = "";

function presentNow(): boolean {
  if (isAgentSwitching()) return false;
  if (isAcpManagedAgentSelected()) return acp?.isPresent() === true;
  return claude?.tandemPresence?.().isPresent() === true;
}

/** Tell ownership when presence changed, and only then. At shutdown the
 *  documents keep their owner, as the session saves them. */
function announcePresence(): void {
  if (isShuttingDown()) return;
  const next = presentNow();
  if (next === announced) return;
  announced = next;
  noteTandemPresence(next);
}

function claudeSelected(): boolean {
  return !isAcpManagedAgentSelected() && !isAgentSwitching();
}

function startOrWake(cause: StartOrWakeCause): void {
  if (isAgentSwitching()) return;
  if (isAcpManagedAgentSelected()) acp?.wake({ work: true });
  else claude?.startOrWake?.(cause);
}

function requestWake(): void {
  if (isAgentSwitching()) return;
  if (isAcpManagedAgentSelected()) acp?.wake({ work: true });
  else claude?.requestWake?.();
}

/** Wire ownership's questions once, before either agent exists. */
export function installAgentSeam(): void {
  setTandemPresenceSource(() => announced);
  setStartOrWakeSink(startOrWake);
  setRequestWakeSink(requestWake);
  setLauncherFactsSource(() =>
    isAcpManagedAgentSelected() ? acp?.launcherFacts() : claude?.tandemPresence?.().launcherFacts(),
  );
  // Set even while Claude's launcher does not exist: a connection's owner
  // record must be chosen only after its bind is judged, for both agents.
  setOwnSpawnSource(
    () => claude?.ownSpawn?.() ?? null,
    (id) => claude?.isOwnChildSession?.(id) === true,
  );
}

/** Listen to Claude's launcher. Before its `start()`, so its first spawn is heard. */
export function connectClaude(supervisor: Supervisor): void {
  claude = supervisor;
  const presence = supervisor.tandemPresence?.();
  presence?.subscribe(announcePresence);
  presence?.onSpawnStarted(noteOwnSpawnStarted);
  // After presence's announcement, in the same synchronous run.
  presence?.onRunStart(() => {
    if (claudeSelected()) noteTandemRunStart();
  });
  presence?.onFailedBind(() => {
    if (claudeSelected()) noteFailedBind();
  });
  presence?.onFactsChanged(() => {
    if (claudeSelected()) requestOwnershipPublish();
  });
  requestOwnershipPublish();
}

export function connectAcp(supervisor: AcpSupervisor): void {
  acp = supervisor;
  publishedFacts = "";
  noteAcpChanged();
}

/** The managed agent's presence, facts or status may have changed. */
export function noteAcpChanged(): void {
  if (!isAcpManagedAgentSelected()) return;
  announcePresence();
  const facts = JSON.stringify(acp?.launcherFacts());
  if (facts === publishedFacts) return;
  publishedFacts = facts;
  requestOwnershipPublish();
}

/** A switch began or ended. */
export function noteAgentSwitch(): void {
  announcePresence();
  requestOwnershipPublish();
}

/** Ask again for what was waiting before the selected agent could hear it. */
export function replayWaitingWork(): void {
  replayModeKnownAfterSupervisorStart();
}

export function resetAgentSeamForTests(): void {
  claude = null;
  acp = null;
  publishedFacts = "";
  announced = false;
}
