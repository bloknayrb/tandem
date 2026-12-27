/** Error handlers for the child's pipes. Nothing here writes to the child. */
import type { ChildProcess } from "node:child_process";

/**
 * Attach the one listener that turns a child-stdin write failure into
 * "this child is gone" instead of an uncaughtException (#1757).
 *
 * Any 'error' on the child's stdin means the pipe peer is gone or has stopped
 * accepting writes; nothing we can do with this child recovers it, and
 * index.ts's fatal handler would otherwise exit the whole server. Codes seen:
 * EOF (Windows, libuv UV_EOF — the write raced the child's exit; measured
 * 12/12 in probe-a5-r1/p10-exit-race.mjs on Node 24.14.1), EPIPE (POSIX). The
 * code is logged verbatim so an unseen one is visible rather than fatal.
 *
 * Ordering, measured: the write CALLBACK in sendTurn fires first (one per
 * queued write), then this event once, in a later tick. Both re-arm the wake;
 * running the pair 1..N times is idempotent because `stdin.writable` is
 * already false by the first callback, so a flushPendingWake() interleaved
 * from a `result` envelope takes sendTurn's early return and leaves the flag
 * set — do not move the re-arm above clearLatch() or relax that guard.
 */
export function attachChildStreamErrorHandlers(
  child: {
    stdin?: NodeJS.WritableStream | null;
    stdout?: NodeJS.ReadableStream | null;
    stderr?: NodeJS.ReadableStream | null;
  },
  onChildGone: (err: NodeJS.ErrnoException) => void,
): void {
  if (child.stdin) {
    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      console.error(
        `[Launcher] Claude stdin write failed (${err.code ?? err.name}) — treating the session as gone`,
      );
      onChildGone(err);
    });
  }
  // The READ halves are log-only and deliberately NOT routed through
  // onChildGone: a read error is not evidence the child stopped accepting
  // writes, and killing on one would be new behaviour with nothing measured
  // behind it. They still need a listener — a Readable emitting 'error' with
  // zero listeners throws by EventEmitter contract, which is #1757's exact
  // mechanism and exact blast radius, one stream over.
  for (const [name, stream] of [
    ["stdout", child.stdout],
    ["stderr", child.stderr],
  ] as const) {
    stream?.on("error", (err: NodeJS.ErrnoException) => {
      console.error(
        `[Launcher] Claude ${name} error (${err.code ?? err.name}) — logged only; a read error is not evidence this child stopped accepting writes, so it is not killed here`,
      );
    });
  }
}

// Exported rather than an inline arrow inside `spawnOnce` so each guard is
// driven directly: as an anonymous arrow its guards would be reachable only
// through a full spawn and testable only through a mirror asserting nothing
// about the shipped code. `isCurrent` is a thunk, not a captured boolean:
// `child` is reassigned by later spawns and a snapshot would freeze the
// identity check into always-true, which is the guard's whole point.
export function makeStdinGoneHandler(
  spawned: Pick<ChildProcess, "exitCode" | "signalCode" | "kill">,
  isCurrent: () => boolean,
  /** Told that THIS handler is about to end the child, after both guards
   * passed. The caller counts it (#1868); it may be called more than once for
   * one child, because `signalCode` is only set at exit. */
  onKill?: () => void,
): (err: NodeJS.ErrnoException) => void {
  return () => {
    // A child whose stdin refuses writes can never be woken again, alive or
    // not: end it and let the exit handler run the restart ladder. Identity- and
    // liveness-guarded like the identity resets in `spawnOnce`'s exit handler
    // (supervisor.ts); try/catch because this
    // runs inside a stream 'error' emit and a throw here IS an
    // uncaughtException (the stream-emit throw hazard, measured in probe-a5-r1/p2-throw.mjs).
    // ZERO-ARG on purpose. Root tsconfig sets `noUnusedParameters: true` and
    // tsconfig.server.json extends it, so naming an unread `err` here is a
    // day-one TS6133 (measured on the repo's own toolchain: typescript 5.9.3,
    // `'err' is declared but its value is never read`, exit 2; renaming to
    // `_err` clears it). A zero-arg function is assignable to
    // `(err: NodeJS.ErrnoException) => void`, and it also documents that this
    // handler ignores the error object — the logging already happened in
    // attachChildStreamErrorHandlers. Round 6 widened this parameter's TYPE;
    // nobody attacked the PARAMETER.
    if (!isCurrent()) return;
    if (spawned.exitCode !== null || spawned.signalCode !== null) return;
    onKill?.();
    try {
      spawned.kill("SIGTERM");
    } catch {
      // best-effort, same as stopInternal
    }
  };
}
