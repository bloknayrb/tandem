/**
 * `SpawnState`: what the functions of one spawn share. One object per `spawnOnce` call, always
 * named `sp`.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import { type ChildProcess } from "node:child_process";
import { type SpawnPlan, type SpawnRecord, type SpawnRun } from "../supervisor-types.js";

/** What one spawn's functions share: one object per `spawnOnce` call, as
 *  `sp`. A field with no comment here is described in `spawn.ts`, at the line
 *  that assigns it. A field must be assigned there before any function that
 *  reads it can run: the compiler no longer checks that order. */
export class SpawnState {
  constructor(
    readonly plan: SpawnPlan,
    readonly run: SpawnRun | null,
  ) {}
  // Every handler of a spawn reads `sp.spawned`, never the supervisor's mutable
  // `sup.child`. `child` is reassigned by the next spawn (and nulled on exit), so
  // a late callback from THIS process that dereferenced `child` could act on
  // a *different, newer* process — e.g. writing this spawn's bootstrap turn
  // into a freshly restarted Claude's stdin.
  spawned!: ChildProcess;
  record!: SpawnRecord | null;
  killedForDelivery!: boolean;
  onStdinGone!: (err: NodeJS.ErrnoException) => void;
  spawnedAt!: number;
  resumeConfirmed!: boolean;
  noConversationFound!: boolean;
  startRefused!: boolean;
  accountChanged!: boolean;
  withholdStderr!: boolean;
  turnFinished!: boolean;
  exited!: {
    code: number | null;
    epoch: number;
    stopping: boolean;
    /** Was it still `child`? Not, when a stop had already let go of it. */
    current: boolean;
  } | null;
  stdoutSettled!: boolean;
  stderrSettled!: boolean;
  onStreamsSettled!: (() => void) | null;
  noteNoConversation!: (text: string) => void;
  turnInFlight!: boolean;
  lastTurnWrittenAt!: number;
  pendingWake!: boolean;
  latchTimer!: NodeJS.Timeout | null;
  tornDown!: boolean;
  awaitingGreetingResult!: boolean;
  blamedGreeting!: boolean;
  carryOwedWake!: boolean;
  stopCountAtTeardown!: number;
  receiptTimer!: NodeJS.Timeout | null;
  unresolvedTurns!: number;
  idleMs!: number | null;
  idleTimer!: NodeJS.Timeout | null;
  idleGen!: number;
  unsubscribeFromEvents!: () => void;
}
