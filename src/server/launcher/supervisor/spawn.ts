/**
 * `spawnOnce`: starts one Claude under the reaper and wires its handlers.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { DELIVERY_STALL_MS } from "../../../shared/constants.js";
import {
  REAPER_NOT_FOUND_MARKER,
  SUPERVISOR_GREETING_PROMPT,
  SUPERVISOR_INITIAL_PROMPT,
  SUPERVISOR_WAKE_PROMPT,
} from "../../../shared/launcher/contract.js";
import { ownershipEnabled } from "../../ownership-flag.js";
import { sessionIdForLog } from "../../sessions/log-id.js";
import { markSpawnStarted } from "../../sessions/owner-handle-bind.js";
import { launchedClaudeEnv } from "../child-env.js";
import { attachChildStreamErrorHandlers, makeStdinGoneHandler } from "../child-streams.js";
import { saysNoConversation } from "../cli-results.js";
import { saysAccountChanged } from "../cli-verdicts.js";
import { createLineFramer } from "../line-framer.js";
import { resolveLauncherReaperPath } from "../reaper-path.js";
import { runFileReadsBack } from "../run-files.js";
import { buildClaudeArgs } from "../spawn-args.js";
import { RunFileGuardError, type SpawnPlan, type SpawnRun } from "../supervisor-types.js";
import { notifyEach } from "./events.js";
import { onSpawnError, onSpawnExit } from "./exit.js";
import { setLastError, settleStartRefusal } from "./flags.js";
import { greetingOwedNow, readUserChat } from "./greeting-state.js";
import { disarmGapWatch, localHeld, noteSafetyCheckOfSpawn, skipsSafetyCheck } from "./holds.js";
import { accountQuestionPossible, handleStdoutLine, judgeAccountText } from "./output.js";
import { markFactsDirty } from "./presence.js";
import { writeSavedSession } from "./saved.js";
import { SpawnState } from "./spawn-state.js";
import { type SupervisorState } from "./state.js";
import {
  armIdle,
  markDeliveryKill,
  onTandemEvent,
  requestWakeOnSpawn,
  sendTurn,
  teardownTurnDelivery,
} from "./turns.js";

/** `idleLimitMs`: stop the child after this long without a turn, or `null`
 * to keep it running (#2195). */
/** `claudeBin` is the caller's `resolveCommand()` answer — absolute, never a
 * bare name (#2199). The caller resolves it, so a missing CLI is answered on
 * its own terms (`cli-unusable`) rather than as a spawn failure. */
/** `fromRespawn`: called by `respawn` (a Relaunch, Start fresh or Start, or
 * a start nobody clicked that takes the same path). A run-file refusal then
 * schedules no restart — the caller reports the throw (the route's 500, or
 * `recordStartThrow`), as it does every other throw out of `respawn`, so the
 * answer and the status chip agree and the breaker counts nothing. */
export async function spawnOnce(
  sup: SupervisorState,
  plan: SpawnPlan,
  idleLimitMs: number | null,
  claudeBin: string,
  run: SpawnRun | null = null,
  fromRespawn = false,
): Promise<ChildProcess> {
  const sp = new SpawnState(plan, run);
  // A throw before `spawn()` returns ends this spawn's run state (R4.4):
  // "already running", a missing reaper, the run files' read-back, a
  // synchronous spawn throw.
  if (sup.child) {
    sp.run?.discard();
    throw new Error("Supervisor already running — call stop() first");
  }

  // A missing reaper throws here, before `child` is set (#2145). Recorded as
  // `binary-not-found` — the code the ENOENT spawn path uses for the same
  // fault — so a boot or crash-restart start that fails this way is not read
  // as a clean stop. No breaker trip: nothing schedules a retry from here.
  // Like the ENOENT branch it overwrites any earlier code, `stop-failed`
  // included; a reaper that vanished is the more actionable of the two.
  let reaper: string;
  try {
    reaper = resolveLauncherReaperPath();
  } catch (err) {
    sp.run?.discard();
    setLastError(sup, "binary-not-found");
    throw err;
  }
  // Read here, with nothing awaited before `spawn`, not from the caller's
  // settings: the user may have turned it off since that read.
  const skipCheck = skipsSafetyCheck(sup);
  const claudeArgs = buildClaudeArgs(sp.plan, sp.run ?? undefined, skipCheck);

  const reaperArgs = [String(process.pid), claudeBin, ...claudeArgs];

  // The run files' read-back (smoke S1; Bryan, 2026-11-26, "Guard it before
  // the flip (Recommended)"): Claude Code silently ignores a `--settings`
  // file it cannot parse, so the plugin's Tandem toolset would load beside
  // the launcher's. Synchronous and as late as it can be, with no `await`
  // from here to `spawn()`. It cannot see a file changed after this point
  // and before Claude Code reads it, about half a second after start
  // (`runFileReadsBack`'s TOCTOU paragraph). A read held by another process
  // (EBUSY, EPERM, EACCES) is retried once there, after a synchronous wait of
  // at most 100 ms, so the invariant holds. A refusal is one line naming the
  // kind and the closed-set reason, then the crash path the long-lived
  // "error" handler (`onSpawnError`, exit.ts) takes for a failed spawn: `spawn-failed` and a
  // restart under the breaker, unless a stop is under way or the spawn came
  // from `respawn` (`fromRespawn`: its caller reports the throw, and a
  // restart a moment later would contradict that report — #2599 review).
  // The throw ends this spawn's run state like any other throw before
  // `spawn()` (R4.4).
  if (sp.run) {
    const mcpCheck = runFileReadsBack(sp.run.mcpConfigPath, sp.run.mcpConfigText);
    const settingsCheck = mcpCheck.ok
      ? runFileReadsBack(sp.run.settingsPath, sp.run.settingsText)
      : mcpCheck;
    const err = !mcpCheck.ok
      ? new RunFileGuardError("MCP config", mcpCheck.reason)
      : !settingsCheck.ok
        ? new RunFileGuardError("settings file", settingsCheck.reason)
        : null;
    if (err !== null) {
      sp.run.discard();
      console.error(`[Launcher] Not spawning: ${err.message}`);
      setLastError(sup, "spawn-failed");
      if (!sup.stopRequested && !fromRespawn) sup.up.scheduleRestart();
      throw err;
    }
  }

  console.error(
    `[Launcher] Spawning Claude via reaper. cwd=${sp.plan.cwd} session=${sessionIdForLog(sp.plan.sessionId)} resuming=${sp.plan.resuming}`,
  );

  try {
    sp.spawned = spawn(reaper, reaperArgs, {
      cwd: sp.plan.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      // NOT `process.env` — see `childEnv`. The desktop's app-data root must
      // not reach a session whose own `tandem` would then claim it.
      env: launchedClaudeEnv(),
      windowsHide: true,
    });
  } catch (err) {
    sp.run?.discard();
    throw err;
  }
  sup.child = sp.spawned;
  sup.latestSpawned = sp.spawned;
  noteSafetyCheckOfSpawn(sup, skipCheck);
  markFactsDirty(sup);
  if (sp.run) {
    // The child is started: this spawn is now the current one (Terms), and
    // only now can its handle bind. Its own exit or error ends it, attached
    // here before anything else can throw, so a throw between here and the
    // long-lived handlers below cannot leave a live handle behind.
    markSpawnStarted(sp.run.bind);
    sp.spawned.once("exit", sp.run.discard);
    sp.spawned.once("error", sp.run.discard);
  }
  // This spawn's run-state record (#2358 PR 3b-1, Rulings C, F4): flag on
  // only, created here and nowhere earlier, so a spawn that threw or was held
  // before this point has none. The latest spawn is the highest number.
  sp.record = null;
  if (ownershipEnabled()) {
    sp.record = {
      n: ++sup.spawnRecordSeq,
      hasRunFiles: sp.run !== null,
      everBound: false,
      windowStarted: false,
      cause: undefined,
      windowTimer: null,
      tornDown: false,
      judged: false,
    };
    sup.latestRecord = sp.record;
    if (sp.run) sup.recordBySerial.set(sp.run.bind.serial, sp.record);
  }

  // In `spawnOnce`, TWO bare statements at the same indentation as
  // `sup.child = sp.spawned;`. NEVER the single-statement
  // `attachChildStreamErrorHandlers(sp.spawned, makeStdinGoneHandler(...))`
  // form: biome rewraps it with the handler nested inside the call, which no
  // source-order pin can match.
  //
  // The POSITION — above the bootstrap write below — is what covers it, not
  // merely the presence: the listeners beside stdout/stderr further down run
  // AFTER that first write, so a seam placed there leaves the first write's
  // error to reach uncaughtException.
  //
  // This kill is a SIGTERM to the reaper, which relays it to Claude and
  // SIGKILLs Claude after 5 s, inside `SIGTERM_GRACE_MS` (`reaper/src/relay.rs`,
  // #1994; Windows: the job object). On macOS that is proven only by CI's
  // `reaper/tests/term_relay.rs`, not on hardware, and a SIGKILLed reaper
  // (`stopInternal`'s escalation, `kill -9`) still orphans Claude there.
  //
  // `killedForDelivery` marks that THIS spawn was ended for refusing turns.
  // A boolean, counted once in the exit handler, because one broken child
  // can call `onKill` more than once before it exits (#1868).
  sp.killedForDelivery = false;

  sp.onStdinGone = makeStdinGoneHandler(
    sp.spawned,
    () => sup.child === sp.spawned,
    () => markDeliveryKill(sup, sp),
  );
  attachChildStreamErrorHandlers(sp.spawned, sp.onStdinGone);

  // A spawn that reached this point supersedes whatever went wrong before it;
  // leaving the old code set would make it resurface on the next clean stop
  // (see the note on SupervisorStatus).
  setLastError(sup, undefined);
  sup.accessDenied = false;
  sup.actionsUnchecked = undefined;
  sup.lastRefusal = null;
  sup.deliveryKillAt = undefined;
  sup.up.setStandby(undefined);
  sup.heldStarts.clear();
  sup.ownChildSessionIds.add(sp.plan.sessionId);

  // One timestamp for the spawn: the exit handler's `ranFor` and the status
  // route's attachment match must agree on when this child started.
  sp.spawnedAt = Date.now();
  sup.currentCwd = sp.plan.cwd;
  sup.currentSessionId = sp.plan.sessionId;
  sup.currentSpawnedAt = sp.spawnedAt;
  sup.currentResuming = sp.plan.resuming;
  sup.lastSpawnIgnoredWorkingDirectory = sp.plan.workingDirectoryIgnored;
  // The spawn-started event (#2358 PR 3b-2b4a): flag on only (a record).
  if (sp.record !== null) {
    notifyEach(sup.spawnStartedListeners, "spawn-started", {
      n: sp.record.n,
      sessionId: sp.plan.sessionId,
    });
  }

  // Persist the session id on first successful spawn. We mark it as
  // "current" immediately; if Claude crashes during the resume window we'll
  // drop it in the exit handler.
  if (!sp.plan.resuming) {
    writeSavedSession(sup, sp.plan.sessionId, sp.plan.cwd);
    sup.uncommandedDeaths = null;
  }

  // Track whether this spawn has run long enough to be considered a
  // successful resume. Fresh spawns are inherently "confirmed" — only a
  // --resume that exits early (conversation not found) should clear the
  // saved session. The timer is cancelled in the exit handler and in
  // stopInternal() so it never fires on a deliberate stop.
  sp.resumeConfirmed = !sp.plan.resuming;
  /** Claude said it has no conversation under this spawn's id
   * (`saysNoConversation`), on stderr or in a `result` envelope. Read once,
   * by the exit verdict, which waits for both streams to end when this could
   * still decide it (`exitStreamDrainMs`). */
  sp.noConversationFound = false;
  /** Claude Code said why it would not start (#2339), or that this
   * conversation belongs to another sign-in (#2727). */
  sp.startRefused = false;
  sp.accountChanged = false;
  /** Its account text began on stderr: the rest is withheld from the log,
   * because it names a sign-in or an organization. */
  sp.withholdStderr = false;
  /** This spawn has finished a turn, so Claude Code did run the conversation:
   * account text after that is something Claude or an MCP server quoted. */
  sp.turnFinished = false;
  /** Set at the exit, for what is learned about this spawn afterwards. */
  sp.exited = null;
  /** Whether each of the child's output streams has ended or closed. An
   * absent stream counts as ended. */
  sp.stdoutSettled = !sp.spawned.stdout;
  sp.stderrSettled = !sp.spawned.stderr;
  /** The exit verdict waiting for both streams to settle, if any. */
  sp.onStreamsSettled = null;
  const streamSettled = (which: "stdout" | "stderr"): void => {
    if (which === "stdout") sp.stdoutSettled = true;
    else sp.stderrSettled = true;
    if (sp.stdoutSettled && sp.stderrSettled && sp.onStreamsSettled !== null) {
      const decide = sp.onStreamsSettled;
      sp.onStreamsSettled = null;
      decide();
    }
  };
  sp.noteNoConversation = (text: string): void => {
    if (!sp.noConversationFound && saysNoConversation(text, sp.plan.sessionId)) {
      sp.noConversationFound = true;
    }
  };
  if (sp.plan.resuming) {
    // The callback nulls the SHARED slot only while it still owns it (#1995):
    // a superseded spawn's leaked timer would otherwise clear the successor's
    // handle out of the slot, leaving `stopInternal` nothing to cancel.
    // Recorded consequence: a superseded spawn's timer is then cancelled by
    // nothing and stays pending until it fires (at most `resumeConfirmMs`).
    // Deliberate and harmless — it sets only its own dead spawn's
    // `resumeConfirmed` and cannot touch the slot.
    const timer = setTimeout(() => {
      sp.resumeConfirmed = true;
      if (sup.child === sp.spawned) settleStartRefusal(sup, null);
      if (sup.confirmTimer === timer) sup.confirmTimer = null;
      // This id loads: earlier unexplained deaths were one-offs. Only while this
      // spawn is current: a superseded spawn's leaked timer (above) proves
      // nothing about the successor resuming the same id, and would hand it
      // a second retry.
      if (sup.child === sp.spawned && sup.uncommandedDeaths?.sessionId === sp.plan.sessionId) {
        sup.uncommandedDeaths = null;
      }
    }, sup.resumeConfirmMs);
    sup.confirmTimer = timer;
  }

  // --- Turn delivery -----------------------------------------------------
  //
  // The supervisor, not the channel shim, is what turns Tandem activity into
  // a Claude turn. Measured 2026-08-04 against a real binary
  // (docs/spikes/channel-push-stream-json.md): under these flags a channel
  // notification does NOT become a turn. The shim loads and receives the
  // event — `push.subscribers` rises while the child runs, and a raw read of
  // `/api/events` shows the frame — but the session then sits silent. An
  // aliveness control (a second turn written by hand onto the same idle
  // session, answered normally) rules out "the process was dead". So the
  // last hop is the broken one, and this is the replacement for it.
  //
  // In-process, by direct subscription: no SSE hop, no localhost round-trip,
  // and no dependence on the shim being installed at all.

  /** True between writing a turn and seeing that turn's `result` envelope. */
  sp.turnInFlight = false;
  /** When the latest turn was written (#2358 PR 3b-2e2): read only by
   *  `wokenAt`, and only while `turnInFlight`. */
  sp.lastTurnWrittenAt = 0;
  /** An event arrived mid-turn; wake once the current turn finishes. */
  sp.pendingWake = false;
  sp.latchTimer = null;
  /** `teardownTurnDelivery` has run for this spawn. A write callback that
   * lands after it cannot re-arm `pendingWake` — nothing reads this spawn's
   * flag any more — so it must hand the wake to `wakeOwedAcrossSpawns`
   * directly (#1866). */
  sp.tornDown = false;
  /** This spawn wrote the greeting and has not seen its turn end (#2197). */
  sp.awaitingGreetingResult = false;
  /** This spawn's teardown blamed its crash on the greeting. */
  sp.blamedGreeting = false;
  /** Latched at the FIRST teardown: may a wake owed by this spawn cross to the
   * next one? False when the teardown came from a user `stop()`. Latched rather
   * than read live, because a callback can land after `start()` has already
   * lowered `userStopped` again. */
  sp.carryOwedWake = true;
  /** `userStopCount` at this spawn's first teardown; see `carryOwedWake`. */
  sp.stopCountAtTeardown = 0;
  /** Armed by a write to a known-idle child; cleared by ANY parsed envelope
   * (#1867). If it fires, the child accepted the write into its pipe and never
   * read it. */
  sp.receiptTimer = null;
  /** Turns written on this spawn that no `result` has closed yet. While
   * above zero, a further write goes to a child that may be mid-turn, so it is
   * not receipt-checked. A count, not a flag: the latch-expiry flush writes a
   * second turn while the first is open, and the first one's `result` must
   * not make the child read as idle while the second may still be running.
   * If the CLI instead folds such a write into the running turn and answers
   * both with one `result`, the count stays above zero and receipt checks stop
   * for the rest of this spawn. The latch still recovers that spawn, so the
   * error is toward the pre-#1867 behaviour, never toward killing a live turn.
   * A stuck count has one more reader: a relaunch of this spawn carries a
   * wake to its successor (`teardownTurnDelivery`, #2181). */
  sp.unresolvedTurns = 0;

  // --- Idle stop (#2195) -------------------------------------------------
  //
  // The clock runs from the END of the last turn — its `result` — or from the
  // spawn when no turn was written (Bryan, 2026-10-13). It never runs while a
  // turn is in flight, and never once a latch expiry has left a turn
  // unresolved: that errs toward staying up, which is the old behaviour.
  // Tool calls need no clock of their own: under `-p` stream-json the child
  // acts only inside a turn.
  /** This spawn's idle limit; `setIdlePolicy` replaces it. */
  sp.idleMs = idleLimitMs;
  sp.idleTimer = null;
  /** Bumped whenever the clock is reset, so a timer that fired just before a
   * turn — whose stop then waited on the op lock while that turn ran and
   * ended — cannot stop Claude moments after the turn it should have been
   * reset by. */
  sp.idleGen = 0;

  sp.unsubscribeFromEvents = sup.subscribeToEvents((event) => onTandemEvent(sup, sp, event));
  // Synchronously after the subscribe above, so no event falls between the
  // gap watch and this spawn's own subscription (#2181).
  disarmGapWatch(sup);

  sup.activeTurnDelivery = {
    spawned: sp.spawned,
    teardown: () => teardownTurnDelivery(sup, sp),
    isBusy: () => sp.turnInFlight,
    setIdlePolicy: (ms) => {
      sp.idleMs = ms;
      armIdle(sup, sp);
    },
    clearOwedWakes: () => {
      sp.pendingWake = false;
    },
    record: sp.record,
    requestWake: () => requestWakeOnSpawn(sup, sp),
    // A wake queued behind the turn in flight is written when that turn
    // ends (`flushPendingWake`), so it reads as woken now. Not while a local
    // model answers chat: the flush writes nothing then. And not once the
    // turn in flight has run as long as the stall threshold: a stuck turn
    // would otherwise hide the banner until the wake latch fired, and again
    // for each message sent meanwhile, so the hide is capped at one
    // threshold per written turn.
    wokenAt: () => {
      if (!sp.turnInFlight || sp.tornDown || localHeld(sup)) return null;
      const now = Date.now();
      if (now - sp.lastTurnWrittenAt >= DELIVERY_STALL_MS) return null;
      return sp.pendingWake ? now : sp.lastTurnWrittenAt;
    },
  };

  // Written on spawn, NOT gated on the CLI's `init` line. Measured against a
  // real `claude` binary on 2026-08-04 (docs/spikes/channel-push-stream-json.md):
  // under `-p --input-format stream-json` the CLI emits no turn envelope until it has received a
  // turn (2.1.333+ `keep_alive` lines are liveness only), and `init` then follows the write by
  // <1s. Gating the write on `init` is therefore a deadlock — each side waits for the other, and
  // the observed result was a session that sat silent for 200s and produced no output at all.
  //
  // Still fresh-spawn only: a resumed session already carries its history, so
  // a second copy of the prompt would be a duplicate turn.
  //
  // (`init` is also emitted once PER TURN, not once per session, so it could
  // not have served as a one-shot session-ready signal even if it arrived
  // first.)
  //
  // A resumed session gets no bootstrap turn but IS subscribed above, so it
  // wakes on the next piece of Tandem activity. That is the whole reason the
  // resume path is not inert: before this subscription existed it depended on
  // channel push, which finding 2 of the spike shows does not arrive.
  // The one-time greeting (#2197) takes the place of this spawn's first turn:
  // the bootstrap when fresh, the wake / sign-in re-check when resumed. It
  // asks for `tandem_checkInbox` first, so it discharges an owed wake too.
  const greetNow = greetingOwedNow(sup);
  // A spawn that does not greet retires the last greeting's note: the user
  // restarted (the note's own advice) or Claude came back by itself, and an
  // old turn's "hasn't said hello" no longer describes this child.
  if (!greetNow) sup.greeting = null;
  const writeGreeting = (): void => {
    if (!sendTurn(sup, sp, SUPERVISOR_GREETING_PROMPT)) return;
    sup.greeting = { phase: "pending", sentAt: Date.now(), userChatAtStart: readUserChat(sup) };
    sp.awaitingGreetingResult = true;
    sup.wakeOwedAcrossSpawns = false;
  };
  if (!sp.plan.resuming) {
    // The bootstrap prompt already tells Claude to call `tandem_checkInbox`,
    // which surfaces anything that accumulated while nothing was listening —
    // so it discharges any owed wake by itself. That holds only while the
    // prompt asks Claude to answer replies as well as chat and comments: a
    // reply on one of Claude's threads can be what the wake was owed for.
    if (greetNow) {
      writeGreeting();
    } else {
      sendTurn(sup, sp, SUPERVISOR_INITIAL_PROMPT);
    }
    sup.wakeOwedAcrossSpawns = false;
  } else {
    // A re-check owed by a previous Tandem run (see
    // `SavedSession.loginRecheckOwed`), adopted so a signed-in `result`
    // clears the persisted copy too.
    if (sp.plan.loginRecheckOwed) sup.loginRecheckOwed = true;
  }
  if (sp.plan.resuming && greetNow) {
    writeGreeting();
  } else if (
    sp.plan.resuming &&
    // While a local model answers chat (#1123 A2, R4.2, R4.4) no owed wake
    // is written — only the sign-in re-check, which is not a wake.
    ((sup.wakeOwedAcrossSpawns && !localHeld(sup)) || sup.loginRecheckOwed)
  ) {
    // `loginRecheckOwed` (#1780): a resumed CLI is silent until it is sent a
    // turn, so Check again after a sign-in refusal must send one. A fresh
    // spawn's bootstrap turn above already is that re-check.
    if (sendTurn(sup, sp, SUPERVISOR_WAKE_PROMPT)) sup.wakeOwedAcrossSpawns = false;
  }
  // A spawn that wrote no turn starts its idle clock now; one that did starts
  // it at that turn's `result`.
  armIdle(sup, sp);

  // setEncoding, not chunk.toString(): the decoder is stateful and holds back
  // a partial multi-byte sequence until its remaining bytes arrive. Decoding
  // each chunk independently replaces any non-ASCII character straddling a
  // chunk boundary with U+FFFD.
  //
  // Scope, stated honestly because it was measured: U+FFFD inside a JSON
  // string is still valid JSON, and the only fields dispatched on today
  // (`type`, `subtype`) are ASCII — so per-chunk decoding does NOT currently
  // drop protocol messages, and no end-to-end test can detect it. What it
  // corrupts is every *content* field: the `result` text logged below, and
  // anything a future branch reads. Silent, unrecoverable downstream, and one
  // line to prevent. See `createLineFramer`'s unit tests for the mechanism.
  sp.spawned.stdout?.setEncoding("utf8");
  const stdoutFramer = createLineFramer((line) => handleStdoutLine(sup, sp, line));
  sp.spawned.stdout?.on("data", (text: string) => stdoutFramer.push(text));
  // A stream can end mid-line (no trailing newline). Without this the last
  // message — often the `result` envelope — would never be seen.
  // `close` too: a destroyed stream closes without ending. Both are
  // idempotent, and either one releases a waiting exit verdict.
  const stdoutDone = () => {
    stdoutFramer.flush();
    streamSettled("stdout");
  };
  sp.spawned.stdout?.on("end", stdoutDone);
  sp.spawned.stdout?.on("close", stdoutDone);

  // stderr is line-buffered for the same reason stdout is: a per-chunk
  // console.error splits one Claude diagnostic across two log lines and
  // glues unrelated ones together.
  sp.spawned.stderr?.setEncoding("utf8");
  const stderrFramer = createLineFramer((line) => {
    const text = line.trimEnd();
    if (!text || sp.withholdStderr || sp.accountChanged) return;
    if (accountQuestionPossible(sp) && saysAccountChanged(text, sp.plan.allowAccountSwitch)) {
      // Decides nothing for a Claude still running: its MCP servers print
      // here too. The exit does, or this line itself if it came after.
      sp.withholdStderr = true;
      console.error(
        "[Launcher] Claude Code printed a message about the account this conversation belongs to. The rest of its error output is left out of this log, because it can name the account.",
      );
      judgeAccountText(sup, sp);
      return;
    }
    console.error(`[Claude] ${text}`);
    // Where a text-mode `--resume` prints its no-conversation message.
    sp.noteNoConversation(text);
  });
  sp.spawned.stderr?.on("data", (text: string) => stderrFramer.push(text));
  const stderrDone = () => {
    stderrFramer.flush();
    streamSettled("stderr");
  };
  sp.spawned.stderr?.on("end", stderrDone);
  sp.spawned.stderr?.on("close", stderrDone);

  sp.spawned.on("error", (err: NodeJS.ErrnoException) => onSpawnError(sup, sp, err));

  sp.spawned.on("exit", (code, signal) => onSpawnExit(sup, sp, code, signal));

  // Await the immediate spawn outcome so an exec failure reaches the caller
  // (relaunch/startFresh) instead of resolving `{ ok: true }` while the error
  // lands only on stderr. `spawn()` reports exec failures ASYNCHRONOUSLY via
  // "error" — without this race the route's try/catch never sees them.
  // Resolve on "spawn" (the process actually started; later errors/exits then
  // flow through the long-lived handlers above). Reject on an "error" that
  // beats "spawn". The "exit" guard only fires in the pathological
  // exit-without-spawn case — without it that case would hang this await
  // *while holding withLock*, permanently wedging the supervisor.
  // Bound to this spawn's `sp.spawned`, not the supervisor's `sup.child` (the
  // long-lived error handler nulls `child`, which would defuse cleanup).
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      sp.spawned.off("spawn", onSpawn);
      sp.spawned.off("error", onEarlyError);
      sp.spawned.off("exit", onEarlyExit);
    };
    const onSpawn = () => {
      cleanup();
      resolve();
    };
    const onEarlyError = (err: NodeJS.ErrnoException) => {
      cleanup();
      // The long-lived child.on("error") handler (registered earlier) has
      // already cleared state (and, for ENOENT, tripped the breaker); we
      // only translate the error for the caller here.
      if (err.code === "ENOENT" || err.code === "EACCES" || err.code === "EISDIR") {
        // The reaper binary is present-but-unrunnable → same user-actionable
        // class as "not found". Reuse the shared marker so api-routes maps it
        // to LAUNCHER_ERROR_REAPER_NOT_FOUND + the "reinstall Tandem" hint.
        reject(new Error(`${REAPER_NOT_FOUND_MARKER} (spawn ${err.code}: ${err.message})`));
      } else {
        reject(err);
      }
    };
    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`reaper exited before spawn (code=${code} signal=${signal})`));
    };
    sp.spawned.once("spawn", onSpawn);
    sp.spawned.once("error", onEarlyError);
    sp.spawned.once("exit", onEarlyExit);
  });
  return sp.spawned;
}
