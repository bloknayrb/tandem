import { writeSync } from "fs";
import type { Server } from "http";
import { isIP } from "net";
import path from "path";
import { fileURLToPath } from "url";
import {
  BYO_MODELS_ENABLED,
  DEFAULT_BIND_HOST,
  DEFAULT_MCP_PORT,
  DEFAULT_WS_PORT,
  LAN_BIND_ENABLED,
  TANDEM_ALLOW_UNAUTHENTICATED_LAN_ENV,
} from "../shared/constants.js";
import { docHash } from "./annotations/doc-hash.js";
import {
  acquireStoreLock,
  ensureAnnotationsDirPrivate,
  getAnnotationsDir,
  isStoreReadOnly,
  releaseStoreLock,
} from "./annotations/store.js";
import { loadOrCreateToken, readTokenFromFile } from "./auth/token-store.js";
import { checkBindConfig, isNonLoopback, resolveBindHostEnv } from "./bind-check.js";
import { installTandemLifecycle } from "./bootstrap/hocuspocus-lifecycle.js";
import { setChatClientWritesUndone } from "./chat-client-writes.js";
import { setChatRowsDeletedListener } from "./chat-row-deletions.js";
import { openFromDisk } from "./documents/open.js";
import { isKnownHocuspocusError } from "./error-filter.js";
import { setDeliveryRoundSeam } from "./events/delivery-state.js";
import { attachCtrlObservers, openRoundsForOwedWork } from "./events/queue.js";
import { requestOwnershipChangedEvent } from "./events/sse.js";
import { requestOwnershipFrame } from "./events/wake-socket.js";
import { sweepDocBackups } from "./file-io/doc-backup.js";
import { reapOrphanedTemps } from "./file-io/reaper.js";
import { unwatchAll } from "./file-watcher.js";
import { isWalkthroughPending } from "./integrations/walkthrough.js";
import { armFirstRunGreeting, isGreetingOwed, markGreeted } from "./launcher/greeting.js";
import { resolveInitialLauncherReason } from "./launcher/initial-reason.js";
import {
  localModelResolvesNow,
  startLocalModelCollaborator,
  stopLocalModelCollaborator,
} from "./local-model/collaborator.js";
import { formatLogLine } from "./log-filter.js";
import { installLogRedaction } from "./log-redact.js";
import {
  documentWaiting,
  handOverDocumentInbox,
  oldestDocumentWaiting,
  onTandemReply,
  ownershipChatSide,
} from "./mcp/awareness.js";
import {
  restoreCtrlSession,
  restoreOpenDocuments,
  saveCurrentSession,
  writeGenerationId,
} from "./mcp/document.js";
import {
  autoSaveAllToDisk,
  broadcastStoreReadOnly,
  docCount,
  getOpenDocs,
} from "./mcp/document-service.js";
import { setGreetingReplyClassifier, snapshotUserChat } from "./mcp/greeting-reply.js";
import { deliveryRegistry } from "./mcp/inbox-cursor.js";
import { shutdownSearchWorker } from "./mcp/search-worker.js";
import {
  APP_VERSION,
  closeMcpSession,
  isOtherMcpClientLive,
  startMcpServerHttp,
  startMcpServerStdio,
} from "./mcp/server.js";
import { readModeState } from "./mode.js";
import { pushNotification } from "./notifications.js";
import {
  requestOwnershipChatPublish,
  requestOwnershipPublish,
  startOwnershipPublishing,
} from "./ownership-publish.js";
import {
  decideStartupAction,
  freePort,
  isTauriSidecar,
  LAST_SEEN_VERSION_FILE,
  probeTandemInstance,
  resolveAppDataDir,
  resolveProbeHost,
  SESSION_DIR,
  waitForPort,
} from "./platform.js";
import { captureFatal, captureWarning, initSidecarCrashReporting } from "./sentry.js";
import {
  cleanupOrphanedAnnotationFiles,
  cleanupSessions,
  cleanupStaleTombstones,
  ensureSessionDirPrivate,
  stopAutoSave,
} from "./session/manager.js";
import {
  applyUserOpenDefaultToDocuments,
  forgetChatMessageOwners,
  keyedDeliveryRounds,
  noteFailedBind,
  noteOwnSpawnStarted,
  noteTandemPresence,
  noteTandemRunStart,
  replayModeKnownAfterSupervisorStart,
  setDeliveryRoundOpener,
  setLauncherFactsSource,
  setOldestWaitingProbe,
  setOpenDocumentIdsSource,
  setOwnershipChatPublishSink,
  setOwnershipChatSide,
  setOwnershipFrameSink,
  setOwnershipInboxHandover,
  setOwnershipPublishSink,
  setOwnershipSeqSource,
  setOwnershipTransportMode,
  setOwnSpawnSource,
  setRequestWakeSink,
  setStartOrWakeSink,
  setTandemPresenceSource,
  setWaitingProbe,
  tandemWorkWaiting,
  undoClientChatWrites,
} from "./sessions/ownership.js";
import { isShuttingDown, markShuttingDown } from "./shutdown-state.js";
import { installSidecarPipeGuard } from "./sidecar-pipe-guard.js";
import { maybeOpenStartupFile } from "./startup-file.js";
import { checkVersionChange } from "./version-check.js";
import { startHocuspocus } from "./yjs/provider.js";

// stdout is exclusively reserved for the MCP JSON-RPC wire protocol (stdio mode).
// Redirect any console.log calls (from Hocuspocus or other libs) to stderr.
// In HTTP mode this is defense-in-depth; in stdio mode it's critical.

// In production (Tauri sidecar, TANDEM_TAURI_SIDECAR=1), suppress known noisy
// warnings from dependencies (mammoth, Y.js). In dev mode, show everything.
// The pattern set and the formatting both live in `./log-filter.ts` — a pure
// module, because this file cannot be imported by a test: importing it runs
// `main()`, which frees the product ports and would kill a running dev server.
// (Spelled without the function's own name on purpose — `platform.test.ts`
// scans this file's SOURCE TEXT for that identifier and requires every
// occurrence to follow `decideStartupAction`, so a prose mention up here reads
// to it as a real call site.)
const isProduction = process.env.TANDEM_TAURI_SIDECAR === "1";

//
// Both shapes go through `installLogRedaction` (#2358 PR 3a, R5.3; Ruling D6):
// every formatted line is scrubbed of owner handles before it reaches stderr,
// unconditionally — a secret filter does not switch off with a flag. The
// installer also covers `console.debug`, `console.trace` and `console.dir`.
const originalStderrWrite = process.stderr.write.bind(process.stderr);
/** One log line to stderr. Never throws: a log line is not worth a crash. */
function writeLogLine(line: string): void {
  try {
    originalStderrWrite(line + "\n");
  } catch {
    // A synchronously failing stderr: the line is lost, as Node's console loses it.
  }
}
if (isProduction) {
  // `formatLogLine`, not `args.map(String).join(" ")`: the old shape printed
  // every `%s`/`%d` placeholder literally and truncated Errors to
  // `name: message`, dropping the stack (#1823 item 1).
  installLogRedaction(console, writeLogLine, formatLogLine);
} else {
  // The plain shape: what Node's own `console.error` prints (colours where it
  // would use them), with `log`, `warn` and `info` going the same way. Node's
  // console ignores errors on the stream it writes to (`ignoreErrors`); this
  // shape used to keep it, so a closed stderr (Claude Code gone in stdio
  // mode, a pager that quit) must stay a lost line, never an uncaught EPIPE.
  // The sidecar shape has `installSidecarPipeGuard` for the same reason.
  process.stderr.on("error", () => {});
  installLogRedaction(console, writeLogLine);
}

const transportMode = (process.env.TANDEM_TRANSPORT || "http").toLowerCase();
const wsPort = parseInt(process.env.TANDEM_PORT || String(DEFAULT_WS_PORT), 10);
const mcpPort = parseInt(process.env.TANDEM_MCP_PORT || String(DEFAULT_MCP_PORT), 10);

let httpServer: Server | null = null;
let launcherSupervisor: import("./launcher/supervisor.js").Supervisor | null = null;
let launcherUnavailableReason: import("../shared/launcher/contract.js").LauncherUnavailableReason =
  resolveInitialLauncherReason(process.env, transportMode);

/**
 * Single-flight guard for `startLauncherSupervisor`. Set SYNCHRONOUSLY before
 * the first `await` below — that ordering is the whole point. The body has two
 * dynamic `import()`s plus `supervisor.start()`, so a flag set after any yield
 * would let two concurrent callers each run `createSupervisor()`. The second
 * assignment would orphan the first supervisor's reaper child, and shutdown
 * (which stops only the current reference) could never reap it: a leaked Claude
 * Code process surviving the server.
 */
let launcherStartInflight = false;

/**
 * Create and start the Claude Code supervisor. Idempotent and concurrency-safe.
 *
 * Extracted from `main()` so `POST /api/launcher/start` can promote a
 * `deferred-autostart` launcher once a human opens the window (#1236) — the
 * pre-existing routes all funnel through `requireSupervisor()`, which 503s in
 * exactly that state.
 */
async function startLauncherSupervisor(): Promise<void> {
  if (launcherStartInflight || launcherSupervisor !== null) return;
  launcherStartInflight = true;
  try {
    const { createSupervisor } = await import("./launcher/supervisor.js");
    const { inLocalPeriod, subscribeLocalPeriod } = await import("./models/local-period.js");
    const { resolveAppDataDir } = await import("./platform.js");
    // Assigned before `start()` so a supervisor that spawned a reaper and then
    // threw is still reachable by `shutdown()`. Once a supervisor exists, the
    // status route reads its own `lastError`, which `start()` records on a
    // throw (#2145). `launcherUnavailableReason` (set in the catch below) is
    // read only while the supervisor is null, i.e. when creation itself threw.
    const appData = resolveAppDataDir();
    launcherSupervisor = createSupervisor({
      integrationsBase: appData,
      reportDeliveryTrip: captureWarning,
      // "Not if another AI is on" (#2196): a chat message starts Tandem's
      // Claude only while no other MCP client is live.
      otherAiAttached: isOtherMcpClientLive,
      // The one-time greeting (#2197): its marker, and how the supervisor
      // learns the hello reached the chat.
      greeting: {
        isOwed: () => isGreetingOwed(appData),
        markDone: () => markGreeted(appData, APP_VERSION),
      },
      subscribeTandemReply: onTandemReply,
      // The hello is announced as "Tandem's Claude is ready", not "replied"
      // (#2227): the supervisor decides which reply is it.
      registerGreetingReplyClassifier: setGreetingReplyClassifier,
      userChatSnapshot: snapshotUserChat,
      // Solo, or an unreadable mode, holds the hello for a Tandem-mode start.
      greetingHeldBySolo: () => readModeState() !== "tandem",
      // The v1.0 setup walkthrough holds the boot start until it is done
      // (#2198; Bryan, 2026-10-14) — the same predicate the wizard opens on.
      walkthroughPending: () => isWalkthroughPending(appData, APP_VERSION),
      // Who answers chat (#1123 A2): no automatic start and no wake while a
      // local model answers it. Never held while dark (guard 1 reads Claude
      // until primed, and priming happens only under the flag).
      localPeriod: { held: inLocalPeriod, subscribe: subscribeLocalPeriod },
      // The waiting decision (#2358 PR 3b-2b1c-a): a start-or-wake pass asks
      // it before it wakes or starts anything. Read only flag on.
      workWaiting: tandemWorkWaiting,
      // The address the MCP listener actually bound (#2358 PR 3a, Ruling D14),
      // never the configured host: the run MCP config names it.
      getBoundMcpAddress: () => {
        const addr = httpServer?.address();
        return addr !== null && addr !== undefined && typeof addr === "object"
          ? { address: addr.address, port: addr.port }
          : null;
      },
    });
    // The switch-on (#2358 PR 3b-2b4a): ownership reads the supervisor's
    // presence and own spawn, and hears each presence change and each spawn's
    // start. Before `start()`, so the first spawn is heard. Flag off all of it
    // is inert: the supervisor announces nothing and ownership returns at its
    // flag check.
    const sup = launcherSupervisor;
    setTandemPresenceSource(() => launcherSupervisor?.tandemPresence?.().isPresent() === true);
    sup.tandemPresence?.().subscribe(noteTandemPresence);
    sup.tandemPresence?.().onSpawnStarted(noteOwnSpawnStarted);
    // Take-back, the self re-owe and their wake at each run start (#2358 PR
    // 3b-2b4b), after presence's announcement in the same synchronous run.
    sup.tandemPresence?.().onRunStart(noteTandemRunStart);
    // The failed-bind wake (#2358 PR 3b-2b5; ownership design §8.7): once a
    // later turn sees presence ended, the live unbound child is woken for the
    // work it left unowned. `noteFailedBind` defers itself, so nothing runs
    // inside the supervisor's emit.
    sup.tandemPresence?.().onFailedBind(noteFailedBind);
    // The published state's launcher facts (#2358 PR 5a-3; ownership design
    // §10.2): the badge's hints and stale flag and the composer summary read
    // them, and each change asks a republish. Flag off the facts are null and
    // no change is ever told.
    setLauncherFactsSource(() => launcherSupervisor?.tandemPresence?.().launcherFacts() ?? null);
    sup.tandemPresence?.().onFactsChanged(requestOwnershipPublish);
    requestOwnershipPublish();
    setOwnSpawnSource(
      () => sup.ownSpawn?.() ?? null,
      (id) => sup.isOwnChildSession?.(id) === true,
    );
    await launcherSupervisor.start();
    // The mode observer's ask, if a window wrote the mode before this
    // supervisor could hear it (#2358, the restart question). Flag off: nothing.
    replayModeKnownAfterSupervisorStart();
  } catch (err) {
    launcherUnavailableReason = "spawn-failed";
    console.error(
      `[Tandem] Launcher supervisor failed to start (non-fatal): ${err instanceof Error ? err.message : err}`,
    );
  } finally {
    launcherStartInflight = false;
  }
}

// Swallow known Hocuspocus/ws protocol errors but crash on genuine bugs.
// Async so we can ship the unknown error to Sentry (when crash reporting is
// opt-in-enabled via TANDEM_SENTRY_DSN) and flush BEFORE exiting. captureFatal
// is a bounded no-op when reporting is disabled, so the default-launch exit
// path is unchanged (synchronous-equivalent: it awaits an immediately-resolved
// promise). Reporting can never block exit beyond captureFatal's flush bound.
async function handleFatalError(label: string, value: unknown): Promise<void> {
  if (value instanceof Error && isKnownHocuspocusError(value)) {
    console.error("[Tandem] Known WS error (swallowed):", value.message, value.stack);
    return;
  }
  if (isShuttingDown()) {
    console.error(`[Tandem] ${label} during shutdown (ignored):`, value);
    return;
  }
  if (value instanceof Error) {
    console.error(`[Tandem] ${label} (FATAL):`, value.name, value.message, value.stack);
  } else {
    console.error(`[Tandem] ${label} (FATAL):`, value);
  }
  console.error(`[Tandem] Fatal context: openDocuments=${docCount()}`);
  // Best-effort, bounded ship+flush. Never throws (captureFatal swallows).
  await captureFatal(value);
  process.exit(1);
}
process.on("uncaughtException", (err) => {
  void handleFatalError("uncaughtException", err);
});
process.on("unhandledRejection", (reason) => {
  void handleFatalError("unhandledRejection", reason);
});
process.on("exit", (code) => {
  console.error(`[Tandem] Process exiting with code ${code}`);
});

/**
 * Has `main()` finished restoring the session and the open documents?
 *
 * The stdin-EOF handler below is armed at MODULE scope, while
 * `restoreCtrlSession()` / `restoreOpenDocuments()` are awaited inside
 * `main()`. The gate is not optional and is invisible at the call site: an EOF
 * arriving during boot would reach `shutdown()` → `saveCurrentSession()` →
 * `saveCtrlSession`, which `session/manager.ts` persists with NO restore guard
 * — cloning a freshly-created, still-empty CTRL doc over the user's real chat
 * history. So before the restore completes the process leaves immediately and
 * writes nothing.
 */
let startupComplete = false;

if (transportMode === "stdio") {
  process.stdin.on("end", () => {
    console.error("[Tandem] stdin ended (MCP transport closed)");
    // `StdioServerTransport` registers only `data`/`error` on stdin, never
    // `end`, so before #1823 item 3 the server simply logged this and outlived
    // its MCP client forever. Accepted scope change: a stdio run whose stdin is
    // already closed at spawn now exits instead of surviving.
    if (startupComplete) void shutdown("stdin EOF");
    else process.exit(0);
  });
}

// Graceful shutdown: save session + stop auto-save before exit
async function shutdown(signal: string) {
  // The latch and the single-flight guard are one call (see
  // `shutdown-state.ts`): `/health` reads the same flag, so a second SIGTERM
  // must not be able to observe it unset.
  if (!markShuttingDown()) return;
  console.error(`[Tandem] ${signal} received, saving session...`);
  try {
    unwatchAll();
    // Abort any in-flight local-model run before tearing down (no-op while dark)
    // so its loop stops issuing writes during shutdown. The run's AbortController
    // cancels the in-flight model fetch, so this unwinds promptly.
    await stopLocalModelCollaborator();
    // Stop the timer BEFORE the flush so it can't fire concurrently with it
    // (the savingDocs lock would make that safe per-doc, but redundant saves
    // during teardown are pure noise).
    stopAutoSave();
    // Flush dirty docs to disk before the session snapshot, so (a) the disk
    // converges with the session instead of lagging up to 60s of edits a user
    // would see opening the file elsewhere, and (b) the session captures the
    // post-save Y_MAP_SAVED_AT_VERSION. Bounded: a hung disk write must not
    // stall SIGTERM past the Tauri shell's 5s health-poll patience. Saves are
    // sequential, so many large dirty docs may not all flush in time — the
    // session save below remains the recovery path, same as before.
    const flushed = await Promise.race([
      autoSaveAllToDisk().then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
    ]);
    if (!flushed) {
      console.error(
        "[Tandem] Shutdown disk flush timed out after 5s — session saved with a stale saved-at version; unflushed edits recover from the session on next launch",
      );
    }
    await saveCurrentSession();
  } catch (err) {
    console.error("[Tandem] Session save on shutdown failed:", err);
  }
  try {
    await closeMcpSession();
  } catch (err) {
    console.error("[Tandem] MCP session close on shutdown failed:", err);
  }
  // MCP is the only producer of search work, so the worker goes right after it.
  // Its OWN try/catch, and not inside the first one: a rejection swallowed up
  // there would be misreported as a failed session save AND would skip
  // autoSaveAllToDisk/saveCurrentSession, while a bare await here would escape
  // into the .catch-less SIGTERM handler and exit(1) past launcherSupervisor,
  // releaseStoreLock and httpServer.close().
  //
  // Raced, for the same reason the disk flush above is. `process.exit(0)` at the
  // bottom is unconditional in SOURCE POSITION, not in reachability: everything
  // after this await — launcherSupervisor.stop(), releaseStoreLock(),
  // httpServer.close() — runs only if the await settles, so a terminate that
  // never settled would strand the store lockfile. Terminating a worker mid-exec
  // was measured at 4.7-9.8 ms, and the whole shutdown at 5 ms against a live
  // `(a+)+$` with the hard timer disabled, so the ceiling should never be
  // reached; it exists so that a wedged terminate costs a leaked handle at exit
  // instead of a lockfile the next launch has to reclaim.
  try {
    let settleTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      shutdownSearchWorker(),
      new Promise<void>((resolve) => {
        settleTimer = setTimeout(resolve, 2000);
      }),
    ]);
    if (settleTimer) clearTimeout(settleTimer);
  } catch (err) {
    console.error("[Tandem] search worker shutdown failed:", err);
  }
  // Stop the launcher BEFORE we tear down everything else — supervisor.stop()
  // signals the reaper, which reaps Claude. If we skip this and just
  // process.exit(0), the OS-level Job Object (Windows) / PDEATHSIG (Linux) /
  // kqueue (macOS) still kills Claude.
  //
  // The flush window is POSIX-ONLY, and this comment used to claim it
  // unconditionally (#1823 item 4). On Unix the reaper installs SIGTERM/SIGINT
  // handlers that relay to Claude and escalate after `GRACE_PERIOD_SECS`
  // (`reaper/src/linux.rs`, `reaper/src/macos.rs`), so the SIGTERM really does
  // buy a flush. On Windows there are no POSIX signals: `kill("SIGTERM")` is
  // `TerminateProcess`, `reaper/src/windows.rs` installs no signal handler at
  // all, and the reaper's death closes the job handle so KILL_ON_JOB_CLOSE
  // kills Claude outright — no flush window. `SIGTERM_GRACE_MS`
  // (`launcher/supervisor.ts`) is NOT dead code there; the reaper exits at once
  // so the wait resolves immediately, and only the SIGKILL escalation below it
  // is unreachable on Windows.
  if (launcherSupervisor) {
    try {
      await launcherSupervisor.stop();
    } catch (err) {
      console.error("[Tandem] Launcher stop on shutdown failed:", err);
    }
  }
  // Release the durable-annotation store lockfile last so a crash between
  // session save and lock release still leaves the lockfile reclaimable on
  // next boot (the reclaim path checks liveness via PID).
  try {
    await releaseStoreLock();
  } catch (err) {
    console.error("[Tandem] releaseStoreLock on shutdown failed:", err);
  }
  if (httpServer) {
    httpServer.close();
  }
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
// The desktop shell died and took its pipe ends with it (#1988): see
// `sidecar-pipe-guard.ts` for why an unhandled EPIPE here spins forever.
if (isTauriSidecar()) {
  installSidecarPipeGuard([process.stdout, process.stderr], () => {
    void shutdown("shell pipe closed (EPIPE)");
  });
}

/** Report the boot-time orphan sweep's counts (kept files are not news). */
function logOrphanSweep(counts: Awaited<ReturnType<typeof cleanupOrphanedAnnotationFiles>>): void {
  const { cleaned, trimmed, raced, failed } = counts;
  if (cleaned > 0) console.error(`[Tandem] Cleaned up ${cleaned} orphaned annotation file(s)`);
  if (trimmed > 0)
    console.error(`[Tandem] Trimmed ${trimmed} stale annotation file(s) to their deletion records`);
  if (raced > 0) console.error(`[Tandem] ${raced} orphaned annotation file(s) cleaned by peer`);
  if (failed > 0)
    console.error(`[Tandem] Failed to clean up ${failed} orphaned annotation file(s) — see above`);
}

async function main() {
  console.error(`[Tandem] Starting server (transport: ${transportMode})...`);

  // ADR-056: listening beyond this computer ships dark. Decided before the
  // probe and every side effect below, so a refused start has claimed,
  // locked and killed nothing. While lit this is the plain env read it replaced.
  const bindDecision = resolveBindHostEnv({
    raw: process.env.TANDEM_BIND_HOST,
    transportMode,
    lanBindEnabled: LAN_BIND_ENABLED,
  });
  if (bindDecision.kind === "refuse") {
    // Synchronous: on a Windows terminal stderr is async, and `exit` would
    // otherwise drop the one line that says why.
    writeSync(2, bindDecision.message);
    process.exit(1);
  }
  if (bindDecision.kind === "ignore") process.stderr.write(bindDecision.message);
  const bindHost = bindDecision.bindHost;
  // Lit, an empty value stays empty until the IP validation rejects it; the
  // probe asks loopback for it, as the env-reading default it replaced did.
  const probeHost = resolveProbeHost(bindHost || DEFAULT_BIND_HOST);

  // Crash reporting (#921) — opt-in, off by default. Enabled only when the
  // Tauri shell forwarded TANDEM_SENTRY_DSN to the sidecar. Awaited so a fatal
  // error early in startup can still be shipped by handleFatalError. No-op
  // (and no @sentry/node load) when the DSN is unset.
  await initSidecarCrashReporting();

  // #1758 — identify the holder of :<mcpPort> BEFORE anything mutates state.
  // `freePort` (further down) looks up a listening PID and SIGKILLs it; it
  // cannot ask whether that PID is a healthy Tandem serving a human. So an
  // npm `tandem` from a terminal used to kill the desktop app's sidecar out
  // from under the user's open documents, leaving the read-only second
  // instance as the survivor.
  //
  // Order across this whole preamble, stated once: probe (HTTP only) → claim →
  // sweep → trial → lock. Nothing has been written at this point — no lock
  // taken, no port killed — which is the point of probing first.
  if (transportMode === "http") {
    const probe = await probeTandemInstance(mcpPort, undefined, probeHost);
    const action = decideStartupAction({
      probe,
      mode: "http",
      isSidecar: isTauriSidecar(),
    });
    if (action === "refuse" && probe) {
      // The message names ALL THREE variables deliberately. An either/or
      // invites the user to move only the MCP port; the probe then finds that
      // port free, startup proceeds, and `freePort(wsPort)` SIGKILLs the
      // desktop's Hocuspocus on the other one — `freePort` keys on the port,
      // not the bind address.
      // `probe.host` is the address actually asked, which is the bind host when
      // `TANDEM_BIND_HOST` moved it off loopback (only while `LAN_BIND_ENABLED`
      // is lit) — naming 127.0.0.1 there would
      // point the user at a port nothing is listening on. `pid` is `null` on
      // that arm (it is loopback-only in `/health`), so the message degrades to
      // the version alone rather than printing "pid null".
      console.error(
        `[Tandem] Tandem is already running at http://${probe.host}:${mcpPort} (v${probe.version}${
          probe.pid === null ? "" : `, pid ${probe.pid}`
        }). ` +
          `Not starting a second instance — quit the running one first, or run on different ports: ` +
          `see "Port already in use" in docs/troubleshooting.md ` +
          `(TANDEM_PORT, TANDEM_MCP_PORT and TANDEM_URL all have to match).`,
      );
      // Exit 1, not 0: this is a refusal to start, and 0 would read as success
      // to a wrapper script.
      process.exit(1);
    }
  }

  // #1787 — claim the app-data root for THIS install before anything writes
  // into it. The sweep, the trial clock and the store lock below all read
  // `resolveAppDataDir()`, so claiming after them would sweep and stamp two
  // different directories. Never throws: an escaping error here reaches
  // `main().catch(...) => process.exit(1)`, which for the desktop is an app
  // that never starts.
  {
    const { claimAppDataDir, refusalMessage } = await import("./app-data-owner.js");
    const appDataDir = resolveAppDataDir();
    const flavor = isTauriSidecar() ? "desktop" : "npm";
    const claim = await claimAppDataDir(appDataDir, APP_VERSION, flavor);
    if (claim !== "claimed") {
      console.error(refusalMessage(appDataDir, claim.refused, flavor));
      process.exit(1);
    }
  }

  // Prune stale `.claude.json` backups left over from a previous run.
  // Idempotent and bounded — only touches Tandem's own `.backups/` dir.
  // Failures are non-fatal (a backup dir we can't sweep is operationally
  // annoying, not a security regression).
  try {
    const { sweepBackupsOnStartup } = await import("./integrations/backup.js");
    const { sweepBrokenIntegrationsBackupsOnStartup } = await import("./integrations/storage.js");
    const { sweepBrokenModelsBackupsOnStartup } = await import("./models/store.js");
    const { resolveAppDataDir } = await import("./platform.js");
    const appDataDir = resolveAppDataDir();
    await sweepBackupsOnStartup(appDataDir);
    await sweepBrokenIntegrationsBackupsOnStartup(appDataDir);
    await sweepBrokenModelsBackupsOnStartup(appDataDir);
  } catch (err) {
    console.error(
      `[Tandem] Warning: backup sweep failed: ${err instanceof Error ? err.message : err}`,
    );
  }

  // Start the trial clock on first boot of a gate-active build (ADR-040 #1116).
  // No-op when the gate is dark. Runs in BOTH http and stdio mode, before any
  // transport bind, so the first /api/license/status read sees a started trial.
  try {
    const { ensureTrialStarted } = await import("./license/license-state.js");
    const { GATE_ENABLED } = await import("./license/gate-flag.js");
    const { resolveAppDataDir } = await import("./platform.js");
    await ensureTrialStarted(resolveAppDataDir(), () => Date.now(), GATE_ENABLED);
  } catch (err) {
    console.error(
      `[Tandem] Warning: trial-clock init failed: ${err instanceof Error ? err.message : err}`,
    );
  }

  // Take the durable-annotation store lock before accepting connections.
  // HTTP mode: retry up to 30s when a live PID holds the lock, logging every 5s.
  // Stdio mode: single attempt only — the MCP init timeout cannot survive a retry loop.
  {
    let lock: "locked" | "readonly" = "readonly";
    let lockErr: unknown;

    if (transportMode === "http") {
      // HTTP mode: retry up to 30s — browser has no init deadline
      const RETRY_INTERVAL_MS = 5_000;
      const RETRY_DEADLINE_MS = 30_000;
      const retryStart = Date.now();
      try {
        lock = await acquireStoreLock();
      } catch (err) {
        lockErr = err;
      }
      while (
        lock === "readonly" &&
        lockErr === undefined &&
        Date.now() - retryStart < RETRY_DEADLINE_MS
      ) {
        const remaining = Math.ceil((RETRY_DEADLINE_MS - (Date.now() - retryStart)) / 1000);
        process.stderr.write(
          `[Tandem] store lock held by another process, retrying in 5s... (${remaining}s remaining)\n`,
        );
        await new Promise<void>((r) => setTimeout(r, RETRY_INTERVAL_MS));
        try {
          lock = await acquireStoreLock();
        } catch (err) {
          lockErr = err;
        }
      }
    } else {
      // Stdio mode: single attempt only — MCP init timeout cannot tolerate a retry loop
      try {
        lock = await acquireStoreLock();
      } catch (err) {
        lockErr = err;
      }
    }

    if (lockErr !== undefined) {
      // acquireStoreLock is designed to degrade internally, but defend against
      // future refactors. A hard throw here would lose the same "nothing is
      // saving" signal, so we still notify.
      console.error("[Tandem] acquireStoreLock threw:", lockErr);
      pushNotification({
        id: `store-lock-error-${Date.now()}`,
        type: "save-error",
        severity: "error",
        message: `Annotation store failed to initialize: ${(lockErr as Error)?.message ?? "unknown error"}. Annotations won't be saved this session.`,
        dedupKey: "annotation-store:lock-error",
        timestamp: Date.now(),
      });
    } else if (lock === "readonly") {
      console.error(
        "[Tandem] Annotation store is read-only (another process holds the lock); writes disabled for this session.",
      );
      pushNotification({
        id: `store-readonly-${Date.now()}`,
        type: "save-error",
        severity: "warning",
        // Past tense on the lock observation — the other process can exit
        // while this notice sits in the tray. The disabled-writes half stays
        // present tense because it is decided at boot and holds for the whole
        // session regardless. See `TandemNotification.severity`.
        message:
          "Annotation store started read-only (another process held the lock); annotation writes are disabled for this session. Close the other Tandem instance and restart.",
        dedupKey: "annotation-store:readonly",
        timestamp: Date.now(),
      });
    }
  }

  // Clean up sessions older than 30 days
  cleanupSessions()
    .then((n) => {
      if (n > 0) console.error(`[Tandem] Cleaned up ${n} stale session(s)`);
    })
    .catch((err) => {
      console.error("[Tandem] Failed to clean up stale sessions:", err);
    });

  // Sweep orphaned atomic-write temp files (`.tandem-tmp-*`) left behind when
  // the process was SIGKILLed between writeFile and rename. Only the app-data
  // dirs we own — never user document dirs. Skipped in read-only mode (another
  // instance holds the store lock). Fire-and-forget with a belt-and-braces
  // .catch(): an escaping rejection would hit the unhandledRejection handler.
  if (!isStoreReadOnly()) {
    // #2266: owner-only store dirs, tightened even if an older build made them
    // wider. Not awaited, for the reason in `ensurePrivateStoreDir`.
    Promise.all([ensureSessionDirPrivate(), ensureAnnotationsDirPrivate()]).catch((err) =>
      console.error(
        `[Tandem] App-data directory hardening failed: ${err instanceof Error ? err.message : err}`,
      ),
    );
    reapOrphanedTemps([getAnnotationsDir(), SESSION_DIR])
      .then(({ cleaned, failed }) => {
        if (cleaned > 0)
          console.error(`[Tandem] Reaped ${cleaned} orphaned temp file(s) from app-data dirs`);
        if (failed > 0) console.error(`[Tandem] Failed to reap ${failed} orphaned temp file(s)`);
      })
      .catch((err) =>
        console.error(
          `[Tandem] Orphaned-temp reaper failed: ${err instanceof Error ? err.message : err}`,
        ),
      );

    // Age-sweep pre-overwrite document snapshots (30 days), same fire-and-
    // forget + read-only-gate discipline as the reaper above.
    sweepDocBackups(resolveAppDataDir())
      .then(({ cleaned, failed }) => {
        if (cleaned > 0) console.error(`[Tandem] Swept ${cleaned} expired document backup(s)`);
        if (failed > 0) console.error(`[Tandem] Failed to sweep ${failed} document backup(s)`);
      })
      .catch((err) =>
        console.error(
          `[Tandem] Document-backup sweep failed: ${err instanceof Error ? err.message : err}`,
        ),
      );
  }

  // Must await before restoreOpenDocuments: the GC unlinks stale envelopes,
  // or rewrites them down to their deletion records (#2009), and
  // wireAnnotationStore reads them. A fire-and-forget chain raced the read and
  // silently emptied annotations (#334).
  try {
    logOrphanSweep(await cleanupOrphanedAnnotationFiles());
  } catch (err) {
    console.error("[Tandem] Failed to clean up orphaned annotation files:", err);
  }

  // Compact stale tombstones (#318). Runs alongside the orphan-file sweep,
  // before restoreOpenDocuments (so no docs are open and the open-doc guard's
  // set is empty — but we pass the live set defensively in case this moves).
  try {
    const openDocHashes = new Set<string>();
    for (const open of getOpenDocs().values()) openDocHashes.add(docHash(open.filePath));
    const compacted = await cleanupStaleTombstones(openDocHashes);
    if (compacted > 0)
      console.error(`[Tandem] Compacted stale tombstones in ${compacted} annotation file(s)`);
  } catch (err) {
    console.error("[Tandem] Failed to compact stale tombstones:", err);
  }

  // Install the Hocuspocus lifecycle (ADR-033) — the keep-alive predicate, the
  // doc swap/unload hooks, the generation gate's token source, and the
  // dirty-mirror eligibility predicate, as one named seam.
  //
  // Two separate reasons it sits HERE and not later, and only the first is
  // obvious: it must precede both `startHocuspocus` call sites below, because a
  // doc that loads before installation silently gets no server-side observers
  // for its lifetime. It must also precede `restoreOpenDocuments`, because until
  // it runs the dirty-mirror predicate is unset and `dirty.ts` defaults to
  // mirroring everything. That default happens to agree with the real predicate
  // for the only thing restore produces today (`source: "file"` docs), so the
  // gap is currently unobservable — which is exactly why it would survive a
  // future restore path that produced an upload-sourced doc.
  installTandemLifecycle();

  // The posts PR (R4.5): whether a client connection's changes to the chat
  // map are undone, which is the ownership flag, read through this seam so
  // the CTRL chat observer never imports it. **Before the boot restore**
  // (#2360): `restoreCtrlSession`'s chat `settles` / `superseded` strip and
  // `restoreOpenDocuments`' envelope trust (`thread-answers-trust.ts`) both
  // read it, and unwired it answers false, so a lit boot would strip every
  // restored row's server-written fields and never trust a restored document.
  setChatClientWritesUndone(undoClientChatWrites);

  // Must complete before Hocuspocus starts to prevent browsers seeing stale openDocuments
  const previousActiveDocId = await restoreCtrlSession().catch((err) => {
    console.error("[Tandem] Failed to restore chat history:", err);
    return null;
  });

  // Re-open documents from previous session before Hocuspocus starts.
  // `.docx` sessions are dropped (ADR-053) only where a tab can be told: an
  // HTTP start that holds the store. stdio mounts no `/api`, so no notice
  // could reach anyone, and it usually runs read-only beside a desktop app.
  await restoreOpenDocuments(previousActiveDocId, {
    dropDarkDocx: transportMode === "http" && !isStoreReadOnly(),
  }).catch((err) => {
    console.error("[Tandem] Failed to restore open documents:", err);
  });

  // From here a stdin EOF may take the graceful shutdown path: the CTRL doc now
  // holds the restored chat history, so saving it can no longer clobber it.
  // Deliberately OUTSIDE the transport branch — see `startupComplete`.
  startupComplete = true;

  // Write a unique ID so clients can detect when the server process has restarted
  writeGenerationId();

  // Broadcast store read-only state so browser clients can show a warning banner
  // when the annotation store is locked by another process.
  broadcastStoreReadOnly(isStoreReadOnly());

  // Attach event queue observers to CTRL_ROOM for channel push notifications
  attachCtrlObservers();

  // Warm the model-registry cache from disk BEFORE the collaborator is wired
  // (#1123 M1a). The collaborator resolves from this cache, synchronously, on
  // every chat event; without this a fresh boot with a valid models.json would
  // read a cold cache and resolve nothing until the next write. Gated on the
  // SAME flag as the collaborator, which is on since 0.32: both are live, and
  // this preserves the "prime before wire" ordering. With the flag false,
  // `start()` early-returns before `wire()` (collaborator.ts), so nothing would
  // read the cache and priming would only add boot-time disk I/O to a build
  // that must not touch models.json. Awaited (like the session/doc restores above).
  if (BYO_MODELS_ENABLED) {
    try {
      const { primeModelStoreCache } = await import("./models/registry.js");
      await primeModelStoreCache();
      // The editing opt-in (#1123) lives beside the registry and is read under
      // the same gate: a dark build never opens `local-model-settings.json`.
      const { primeLocalModelSettings } = await import("./models/local-model-settings.js");
      primeLocalModelSettings();
    } catch (err) {
      console.error(
        `[Tandem] Failed to prime model-registry cache: ${err instanceof Error ? err.message : err}`,
      );
    }
    // Who answers chat (#1123), under the same gate and AFTER the editing
    // prime: that one decides "is this the first lit start?" before anything
    // could write the record, and this one may write it. Its own `try`, so a
    // failed registry prime cannot leave the switch unprimed (it would then
    // read Claude and refuse every change). Until this runs the switch reads
    // Claude and its file is never opened (the dark guard).
    try {
      const { primeChatAnswerer } = await import("./models/chat-answerer.js");
      primeChatAnswerer();
    } catch (err) {
      console.error(
        `[Tandem] Failed to prime who answers chat: ${err instanceof Error ? err.message : err}`,
      );
    }
    // The local period (#1123 A2): Claude is handed nothing while a local
    // model answers chat. Its own `try`, OUTSIDE the prime's, so a failed
    // prime still installs it and still records the selection hold. After the
    // CTRL and document restores, before Hocuspocus binds and before the
    // supervisor starts.
    try {
      const { wireLocalPeriod } = await import("./local-period-wiring.js");
      wireLocalPeriod();
    } catch (err) {
      console.error(
        `[Tandem] Failed to wire the local period: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  // Wire the local-model collaborator (#1123 M1.2). On since 0.32; a no-op while
  // BYO_MODELS_ENABLED is false (it never subscribes) — the gate lives inside.
  startLocalModelCollaborator();

  // ── Bind-host checks (MCP only — Hocuspocus always stays loopback) ──────────
  // Fix 4: Validate TANDEM_BIND_HOST as an IP when it is non-loopback and non-wildcard.
  // Loopback and wildcard values are reserved words handled by checkBindConfig;
  // only concrete IPs need net.isIP validation here.
  const LOOPBACK_AND_WILDCARD = new Set(["127.0.0.1", "localhost", "::1", "0.0.0.0", "::"]);
  if (!LOOPBACK_AND_WILDCARD.has(bindHost) && isIP(bindHost) === 0) {
    process.stderr.write(
      `[tandem] TANDEM_BIND_HOST="${bindHost}" is not a valid IP address. Exiting.\n`,
    );
    process.exit(1);
  }

  // Fix 2: Coerce empty-string TANDEM_LAN_IP to undefined so nullish coalescing
  // in bind-check.ts does not treat "" as a valid IP and add it to the Host allowlist.
  // (An empty Host header would otherwise match "" via includes("") === true.)
  const lanIP = process.env.TANDEM_LAN_IP || undefined;

  // Fix 4: Validate TANDEM_LAN_IP when set.
  if (lanIP && isIP(lanIP) === 0) {
    process.stderr.write(`[tandem] TANDEM_LAN_IP="${lanIP}" is not a valid IP address. Exiting.\n`);
    process.exit(1);
  }

  // Read the existing token (without generating) so the fail-closed check fires
  // when there is no pre-provisioned token. loadOrCreateToken() runs AFTER this
  // check passes — so a first-time LAN bind correctly refuses to auto-generate.
  const existingToken = process.env.TANDEM_AUTH_TOKEN || (await readTokenFromFile());

  const bindCheck = checkBindConfig({
    bindHost,
    port: mcpPort,
    authToken: existingToken,
    // Fix 3: Only treat the env var as truthy when it equals exactly "1".
    allowUnauthLAN: process.env[TANDEM_ALLOW_UNAUTHENTICATED_LAN_ENV] === "1",
    lanIP,
  });

  if (!bindCheck.ok) {
    process.stderr.write(bindCheck.stderrMessage ?? "");
    process.exit(bindCheck.exitCode ?? 1);
  }

  // Load (or create) the auth token after the bind check passes.
  // TANDEM_AUTH_TOKEN env (set by Tauri before sidecar spawn) takes priority.
  const authToken = await loadOrCreateToken();

  if (bindCheck.lanWarning) {
    process.stderr.write(bindCheck.lanWarning);
  }

  if (isNonLoopback(bindHost) && bindCheck.detectedIPs && bindCheck.detectedIPs.length === 1) {
    process.stderr.write(`[tandem] Detected LAN interface: ${bindCheck.detectedIPs[0]}\n`);
  }

  // The resolved LAN IP is used in the Host-header allowlist so browsers on
  // the LAN can connect. undefined for loopback binds.
  const resolvedLanIP = bindCheck.resolvedLanIP;

  // Ownership (#2358, ADR-054; ownership design §2): an ownership entry's
  // `sinceSeq` is the inbox delivery registry's counter. Wired here, before
  // either transport branch, so both modes have it. Only a flag-on
  // `setDocOwner` ever calls it.
  setOwnershipSeqSource(() => deliveryRegistry.counter);
  // The inbox half of a handover (ownership design §6.3), wired beside it for
  // the same reason. Only a flag-on ownership change ever calls it.
  setOwnershipInboxHandover(handOverDocumentInbox);
  // Waiting on a document (#2358 PR 3b-2b1b; ownership design §8.5): what
  // ownership's step 5 asks when a document goes to Tandem's Claude. Beside
  // the handover for the same reason; only a flag-on `setDocOwner` asks it.
  setWaitingProbe(documentWaiting);
  // The forward from step 5 to the supervisor's start-or-wake (#2358 PR
  // 3b-2b1c-a). Reads `launcherSupervisor` at call time: null (stdio, a
  // disabled or deferred launcher, a failed creation, the boot before the
  // supervisor exists) does nothing. Beside the probe for the same reason;
  // only a flag-on `startOrWake` calls it.
  setStartOrWakeSink((cause) => launcherSupervisor?.startOrWake?.(cause));
  // The run start's wake (#2358 PR 3b-2b4b; ownership design §8.2, §8.6): the
  // supervisor's `requestWake`, which asks the licence at its writer. Read at
  // call time like the sink above; only a flag-on `noteTandemRunStart` calls it.
  setRequestWakeSink(() => launcherSupervisor?.requestWake?.());
  // The `ownership` frame on `/api/wake` (#2358 PR 3b-2d; ownership design
  // §4.4, §8.6, §8.7): a change of owner that leaves work waiting for a
  // session other than Tandem's Claude, or for nobody. The writer asks the
  // licence when it writes. In stdio mode no wake socket is attached, so a
  // request does nothing. Only a flag-on change of owner calls it. The same
  // change nudges every `/api/events` stream with the payload-free
  // `ownership-changed` event (#2358 PR 4a; ownership design §8.6, §9.1), so
  // a session reached only by a push stream (the channel shim, the plugin
  // monitor) polls too; its writer asks the licence when it writes, and with
  // no stream open a request does nothing.
  setOwnershipFrameSink(() => {
    requestOwnershipFrame();
    requestOwnershipChangedEvent();
  });
  // The open documents, for the waiting decision's claimable work (#2358 PR
  // 3b-2b1b-claimable): an open document nobody holds counts for Tandem's
  // Claude while no other session is connected. Beside the probe for the same
  // reason; only stored, and read only by a flag-on decision (the
  // supervisor's start-or-wake pass, 3b-2b1c-a).
  setOpenDocumentIdsSource(() => getOpenDocs().keys());
  // The chat side of ownership (the chat owners PR, R2.2): which messages are
  // handled, which are on a document, a row's facts, and the re-owe. And the
  // other direction: a deleted chat row's per-message owner goes (R3.6).
  // Wired beside the others for the same reason; only a flag-on ownership
  // decision calls the first, and the listener returns at the flag.
  setOwnershipChatSide(ownershipChatSide);
  setChatRowsDeletedListener(forgetChatMessageOwners);
  // (`setChatClientWritesUndone` is wired above, before the boot restore.)
  // The delivery-rounds PR (design §6.7): whether delivery rounds are keyed by
  // document and by message, which is the ownership flag, and whether a
  // document is open (a forward on one that is not keys no document round,
  // R1.5). Through this seam so `events/` never imports the flag. Flag off,
  // master's one global round.
  setDeliveryRoundSeam({
    keyed: keyedDeliveryRounds,
    isDocumentOpen: (documentId) => getOpenDocs().has(documentId),
  });
  // Handover gap (d) and the reopen round (#2358 PR 3b-2b5): ownership opens
  // the delivery rounds of work it owed again and woke someone for, or of a
  // reopened document, through this seam. Only a flag-on ownership change,
  // run start or reopen calls it, and it opens nothing while not keyed.
  setDeliveryRoundOpener(openRoundsForOwedWork);
  // The published state (#2358 PR 5a-3; ownership design §10.2, §10.3): the
  // oldest waiting item behind the badge's stale flag and hints (the waiting
  // probe's rule), step 4's republish, and the guard and the stale tick.
  // After the restores, so the first republish sees the restored tabs. Flag
  // off the probe is never asked, the sink never called, and
  // `startOwnershipPublishing` attaches nothing and arms no timer.
  setOldestWaitingProbe(oldestDocumentWaiting);
  setOwnershipPublishSink(requestOwnershipPublish);
  // #2358 PR 5d: a change of a message's owner (or its loss, its carried-over
  // status, a chat handover) asks the chat republish: each unanswered
  // message's facts, the summary's chat, and the documents whose chat waiting
  // changed. Flag off the sink is never called.
  setOwnershipChatPublishSink(requestOwnershipChatPublish);
  startOwnershipPublishing();

  if (transportMode === "http") {
    // Ownership (#2358, ADR-054): this process serves HTTP, so a tool call that
    // arrives with no request context is refused (ownership design §3.1 rule 4).
    // A literal per branch, never the env string: `TANDEM_TRANSPORT=sse` takes
    // the stdio branch below. A no-op while ownership is off.
    setOwnershipTransportMode("http");
    // The composer summary is written only in HTTP mode (#2358 PR 5a-3).
    requestOwnershipPublish();
    // Refresh only a standalone skill that Tandem setup already installed.
    // This is intentionally outside every launcher branch: hand-started
    // Claude sessions are the population that needs the current instructions,
    // including TANDEM_DISABLE_LAUNCHER and deferred-autostart boots. Await it
    // before bind/readiness so a freshly-started session cannot load stale
    // bytes while the refresh is still racing. The operation records ordinary
    // read/write failures itself; this catch keeps even an unexpected module
    // load failure best-effort and non-fatal.
    await import("./integrations/apply.js")
      .then(({ refreshExistingSkillIfStale }) => refreshExistingSkillIfStale())
      .catch((err) =>
        console.error(
          `[Tandem] Skill refresh failed (non-fatal): ${err instanceof Error ? err.message : err}`,
        ),
      );

    // HTTP mode: no startup-order constraint — start both concurrently
    freePort(wsPort);
    freePort(mcpPort);
    try {
      await Promise.all([waitForPort(wsPort), waitForPort(mcpPort)]);
    } catch (err) {
      console.error(`[Tandem] ${err instanceof Error ? err.message : err} — proceeding anyway`);
    }

    // Both blocks below must run BEFORE servers start — the browser auto-opens
    // when MCP binds, and a stale tab reconnecting can CRDT-merge an old
    // openDocuments list that lacks the new tab, closing it.
    const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

    // Open CHANGELOG.md as active tab on first startup after an update.
    // Opened read-only as defense-in-depth — the underlying remark-stringify
    // over-escape was fixed in #605, but CHANGELOG is editorially a release
    // artifact (users shouldn't accidentally edit it) and read-only also
    // guards against any future regression in the serializer.
    try {
      // #1792: the open is the version-change HOOK, not a step after the
      // check — the stamp is written only once it resolves. Stamping first
      // meant a failed open lost that release's notes for good: the next
      // start reads `current`.
      const versionChange = await checkVersionChange(APP_VERSION, LAST_SEEN_VERSION_FILE, {
        onUpgrade: async () => {
          await openFromDisk(path.join(projectRoot, "CHANGELOG.md"), { readOnly: true });
          // Version-change-neutral wording: a downgrade takes this arm too and
          // correctly opens the running build's own CHANGELOG.
          console.error(`[Tandem] Opened CHANGELOG.md (now running v${APP_VERSION})`);
        },
      });
      // The one-time greeting (#2197): owed on a first install, and once for
      // everyone on the first run of v1.0. Before the launcher starts (below),
      // so the first spawn reads it. Not into a read-only store.
      if (!isStoreReadOnly()) {
        await armFirstRunGreeting(resolveAppDataDir(), {
          firstInstall: versionChange === "first-install",
          appVersion: APP_VERSION,
        });
      }
    } catch (err) {
      console.error("[Tandem] Version check / changelog open failed (non-fatal):", err);
    }

    // OS file-association cold start: Tauri's argv parser (lib.rs) exports
    // TANDEM_OPEN_FILE before spawning the sidecar when the user double-clicks
    // a .md/.txt/etc. file. Open it BEFORE bind so stale tabs don't CRDT-merge
    // a doc list missing the requested doc. Skipping welcome.md happens
    // naturally below via docCount() === 0.
    const startupFileRequested = !!process.env.TANDEM_OPEN_FILE?.trim();
    const startupFileOpened = await maybeOpenStartupFile(process.env.TANDEM_OPEN_FILE);

    // Auto-open sample/welcome.md when no documents are open (fresh install or empty restored session).
    if (docCount() === 0 && !process.env.TANDEM_NO_SAMPLE) {
      if (startupFileRequested && !startupFileOpened) {
        // Correlate this fallback with the per-failure log line inside
        // maybeOpenStartupFile so support investigations don't have to
        // infer the link from two unrelated-looking error messages.
        console.error("[Tandem] Falling back to welcome.md after TANDEM_OPEN_FILE failure");
      }
      const sampleBase = process.env.TANDEM_DATA_DIR || projectRoot;
      const samplePath = path.join(sampleBase, "sample/welcome.md");
      try {
        await openFromDisk(samplePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          console.error("[Tandem] Sample file not found (skipping):", samplePath);
        } else {
          console.error("[Tandem] Failed to auto-open sample document:", err);
        }
      }
    }

    // Every document open here — restored, CHANGELOG, TANDEM_OPEN_FILE,
    // welcome.md — was opened on the user's side: neither MCP nor `/api` is
    // listening yet. So this one call is the default rule for all of them
    // (ownership design §4.2). Tandem's Claude is never present at boot
    // (decision 11), so it leaves them unowned unless that changes.
    applyUserOpenDefaultToDocuments(getOpenDocs().keys());

    // Decision 11's boot record point (#1123 A2), again now that every
    // startup document is open (a document opened here can restore a session
    // holding a selection), immediately before Hocuspocus binds. A no-op
    // unless `wireLocalPeriod` ran, which only the flag's block above does.
    {
      const { recordBootSelections } = await import("./models/local-period.js");
      recordBootSelections();
    }

    const [srv] = await Promise.all([
      startMcpServerHttp(
        mcpPort,
        bindHost,
        authToken,
        resolvedLanIP,
        {
          getSupervisor: () => launcherSupervisor,
          unavailableReason: () => launcherUnavailableReason,
          startSupervisor: startLauncherSupervisor,
        },
        wsPort,
        {
          // POST /api/shutdown (#1088): runs the exact same sequence as
          // SIGTERM/SIGINT — the Tauri shell calls this before restart/update
          // so dirty docs flush and the session snapshot stays in sync.
          requestShutdown: (reason) => void shutdown(reason),
        },
        undefined,
        // The chat-answerer GET's "would a local model answer now?" (#1123).
        { localModelResolvesNow },
      ),
      startHocuspocus(wsPort).then(() => {
        console.error(`[Tandem] Hocuspocus WebSocket server running on ws://127.0.0.1:${wsPort}`);
      }),
    ]);
    httpServer = srv;

    console.error("");
    console.error(`  Tandem v${APP_VERSION}`);
    console.error("");
    console.error(`  MCP HTTP:    http://127.0.0.1:${mcpPort}/mcp`);
    console.error(`  WebSocket:   ws://127.0.0.1:${wsPort}`);
    console.error(`  Health:      http://127.0.0.1:${mcpPort}/health`);
    console.error("");
    console.error("  Open your AI client (Claude by default) and ask it to review a document.");
    console.error("");

    // Repair a channel entry whose recorded paths no longer exist (a removed
    // nvm version, a relocated sidecar) — see `refreshMcpEntryBinary` for
    // why write-time validation alone is not enough.
    //
    // Ordered BEFORE the launcher, not after: the supervisor spawns Claude Code
    // with whatever the config currently says, so repairing afterwards would
    // leave the session Tandem just started using the stale entry and fix it
    // only for the next boot — while `tandem doctor` promises that restarting
    // Tandem repairs it. Running first also keeps our read-modify-write of
    // `~/.claude.json` out of the window where Claude Code is writing that same
    // file at ITS startup; `atomicWrite` is a rename, not a compare-and-swap,
    // so an interleaving would silently revert whatever it had just written.
    //
    // Outside the launcher branches for a second reason: config maintenance has
    // nothing to do with supervising a child process, and hanging it off the
    // supervisor would skip it exactly for the user most likely to need it —
    // the one running `TANDEM_DISABLE_LAUNCHER=1` and hand-launching Claude.
    //
    // Read-only gate + belt-and-braces `.catch()` match the two boot sweeps
    // above: another instance holds the store lock, and an escaping rejection
    // would reach the unhandledRejection handler, which `process.exit(1)`s on
    // anything it does not recognise. Best-effort config repair must never be
    // able to take down the server.
    // AWAITED, not fire-and-forget. `void` would defeat both guarantees above:
    // the dynamic import defers to a microtask and the sweep itself yields
    // before its first `stat`, so control would return here and the launcher
    // would spawn Claude Code against the config we are mid-repair of — which
    // is both halves of the failure at once (the session reads the stale entry,
    // AND our rename lands inside Claude Code's own startup write window). The
    // Cost: normally a handful of `stat`s and one read per detected config file,
    // after the server is already listening. A Claude Code entry that needs its
    // Node picked (#2358 PR 2b: the HTTP→bridge migration, a dead or bundled
    // Node, an older install's script) also costs a bounded `node --version`
    // probe. That includes every boot of a desktop whose entry is on the
    // bundled Node: it is asked to move to a system Node each time, so with
    // none qualifying it re-walks PATH at every start — only `stat`s when PATH
    // holds no `node` (though a disconnected mapped drive such as `Z:\tools` on
    // PATH can make one wait for the network redirector's timeout), else one
    // probe per candidate (at most four, each bounded at 2 s; a too-old Node
    // answers in milliseconds, only a hanging one costs the bound). A boot whose entry is already on a live system
    // Node probes nothing. The writes are NOT bounded to that on a boot that actually
    // repairs something — an `atomicWrite` here was measured at ~524 ms on
    // Windows, almost all of it a `pwsh Get-Acl` spawn, and the loop is
    // sequential over targets (a Windows box can have Claude Desktop plus
    // several MSIX configs). That is a once-per-affected-install cost, since the
    // repaired entry is a no-op on every later boot — but it is the reason this
    // `await` is worth re-measuring if the sweep ever grows a routine write.
    // A write that loses a race to Claude Code's own (#2358 PR 2b) is retried
    // up to three tries with 0.75 s of back-off in all, so a contended config
    // can cost about three writes plus that. On Windows each try sets two
    // ACLs (the backup's and the temp file's), each an `icacls` plus a
    // PowerShell start to verify it: Windows hardware measured 6.5-24 s a try,
    // so up to about a minute ahead of the launcher if every try loses. Since
    // the window fix those steps run BEFORE the authoritative read, outside
    // the window the re-check guards; the sweep logs that window per try.
    if (!isStoreReadOnly()) {
      await import("./integrations/apply.js")
        .then(({ refreshAllMcpEntryBinaries }) => refreshAllMcpEntryBinaries())
        .catch((err) =>
          console.error(
            `[Tandem] Channel entry refresh failed (non-fatal): ${err instanceof Error ? err.message : err}`,
          ),
        );
    }

    // Auto-launcher: spawn Claude Code as a managed child via tandem-reaper.
    // HTTP mode only. Gated by integrations.json having a claude-code entry
    // with apply !== "skip". Kill switch: TANDEM_DISABLE_LAUNCHER=1 for
    // debugging the server in isolation. PR #477 PR-4.
    // Both branches read the RESOLVED reason, never `process.env` directly.
    // `resolveInitialLauncherReason` is the single authority on this
    // precedence and is the only thing the tests pin; re-testing the raw env
    // var here would be a second source of truth that CI could not catch
    // drifting from the first.
    if (launcherUnavailableReason === "deferred-autostart") {
      console.error(
        "[Tandem] Autostart launch — deferring the Claude Code launcher until the window is opened",
      );
    } else if (launcherUnavailableReason !== "disabled-by-env") {
      await startLauncherSupervisor();
    }
  } else {
    // Ownership (#2358): stdio mode answers every tool call as one `local`
    // record (ownership design §3.1 rule 4). Then the boot default rule, as in
    // the HTTP branch: nothing but the restore can have opened a document yet.
    setOwnershipTransportMode("stdio");
    applyUserOpenDefaultToDocuments(getOpenDocs().keys());

    // Stdio mode: MCP must start before Hocuspocus to beat Claude Code's init timeout
    (async () => {
      // Probed HERE rather than at the top of `main()` so it runs concurrently
      // with `startMcpServerStdio` below: up to ~3.5s of probing ahead of the
      // MCP handshake would threaten the client's init timeout.
      // The decided host, not the env's: an ignored LAN value would probe an
      // address no local Tandem answers and read as "nobody here".
      const probe = await probeTandemInstance(mcpPort, undefined, probeHost);
      const action = decideStartupAction({
        probe,
        mode: "stdio",
        isSidecar: isTauriSidecar(),
      });
      if (action === "skip-freeport") {
        // Do NOT exit: an MCP client's init would fail. This branch already
        // tolerates a Hocuspocus bind failure, so skipping the kill turns
        // "silently killed the desktop" into "MCP works, Hocuspocus did not
        // bind" — the honest outcome.
        console.error(`[Tandem] Another Tandem is serving :${mcpPort} — leaving :${wsPort} alone`);
      } else {
        freePort(wsPort);
        // Only after a kill is there anything to wait FOR: `waitForPort` polls
        // for the port to come free. On the `skip-freeport` arm we have just
        // decided to leave it occupied, so the poll was guaranteed to burn its
        // whole timeout and then proceed anyway (review round 2) — pure startup
        // latency on every stdio launch alongside a running desktop, which is
        // the exact case this branch exists to serve.
        try {
          await waitForPort(wsPort);
        } catch (err) {
          console.error(`[Tandem] ${err instanceof Error ? err.message : err} — proceeding anyway`);
        }
      }
      // Decision 11's boot record point (#1123 A2), immediately before bind;
      // a no-op unless the flag's block wired the local period.
      {
        const { recordBootSelections } = await import("./models/local-period.js");
        recordBootSelections();
      }
      await startHocuspocus(wsPort);
      console.error(`[Tandem] Hocuspocus WebSocket server running on ws://127.0.0.1:${wsPort}`);
    })().catch((err) => {
      console.error("[Tandem] Hocuspocus startup error:", err);
    });

    await startMcpServerStdio({ wsPort, mcpPort });
    console.error("[Tandem] MCP server running on stdio");
  }
}

main().catch((err) => {
  console.error("[Tandem] Fatal error:", err);
  process.exit(1);
});
