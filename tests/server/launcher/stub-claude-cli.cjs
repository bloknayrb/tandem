/**
 * Stub `claude` CLI that speaks the `stream-json` wire protocol.
 *
 * WHY THIS EXISTS: #1267 changed the launcher's spawn arguments and taught the
 * supervisor to write a JSON user turn into the child's stdin — a wire-protocol
 * change on the default-on auto-launcher, i.e. every user on every launch —
 * with zero test coverage. `supervisor.test.ts` could not cover it because the
 * only way to observe the protocol is to *be* the process on the other end.
 * This file is that process.
 *
 * HOW IT IS SPAWNED (the pid-name trick). `spawnOnce()` builds the reaper
 * argument vector as `[String(process.pid), claudeBin, ...claudeArgs]` and
 * execs the reaper directly — no shell. The only executable guaranteed to
 * exist cross-platform in a test run is `process.execPath` (node itself), and
 * Windows cannot exec a `.js`/`.cmd` without `shell: true`. So the test points
 * `TANDEM_REAPER_PATH` at node and copies this file into the spawn cwd under
 * the literal name `String(<supervisor pid>)`. Node then treats the reaper's
 * first argument — the parent pid — as its script path and runs us, leaving
 * `process.argv.slice(2)` equal to exactly `[claudeBin, ...claudeArgs]`.
 * Extensionless files load as CommonJS, hence `.cjs` here and `require` below.
 *
 * This collapses reaper and CLI into one process. That is deliberate: the real
 * reaper is a transparent stdio pass-through whose job (OS-level reaping) is
 * orthogonal to the wire protocol under test.
 *
 * Records are written into `TANDEM_STUB_CLAUDE_RECORD_DIR`:
 *   - `spawn-<pid>.json` — written immediately: the argument vector we were
 *     handed. One file per spawn, so a restart is observable as a second file.
 *   - `turn-<pid>-<seq>.json` — one per user turn arriving on stdin, carrying
 *     the raw line plus a list of protocol violations (empty === well-formed).
 *     Zero-padded seq so lexicographic order is arrival order.
 *
 * The process deliberately does NOT exit after answering: a real stream-json
 * session stays open, and exiting would trip the supervisor's restart backoff
 * mid-assertion. The test kills it via `supervisor.stop()`.
 */

"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const recordDir = process.env.TANDEM_STUB_CLAUDE_RECORD_DIR;

/** Write-then-rename so a polling reader never observes a half-written file. */
function writeRecord(name, value) {
  if (!recordDir) return;
  const final = path.join(recordDir, name);
  const tmp = `${final}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(tmp, final);
}

// --- delayed, non-zero exit on SIGTERM (opt-in, default off) ---------------
//
// #1995 needs a spawn whose `exit` lands AFTER the supervisor has already
// replaced it, and whose code is NON-ZERO: a default SIGTERM death sets
// `code = null`, which `shouldClearSession` short-circuits on, so it cannot
// discriminate the superseded-exit guards at all. Installing the handler only
// when the variable is SET keeps every other case's exit shape untouched.
// It stands before the first record: a test stops the stub as soon as it sees one,
// and a SIGTERM with no handler yet leaves no `exited-` record to wait for.
const exitDelayRaw = process.env.TANDEM_STUB_CLAUDE_EXIT_DELAY_MS;
if (exitDelayRaw !== undefined) {
  process.on("SIGTERM", () => {
    setTimeout(() => {
      // Written before exiting so a test can wait on the exit itself rather
      // than on a timeout it guessed.
      writeRecord(`exited-${process.pid}.json`, { at: Date.now(), code: 3 });
      process.exit(3);
    }, Number(exitDelayRaw));
  });
}

const argv = process.argv.slice(2);
writeRecord(`spawn-${process.pid}.json`, {
  pid: process.pid,
  // Node consumed the reaper's first argument as our script path, so its
  // basename IS that argument — the supervisor's own pid.
  reaperFirstArg: path.basename(process.argv[1]),
  claudeBin: argv[0],
  claudeArgs: argv.slice(1),
  startupFailureResults: process.env.CLAUDE_CODE_STARTUP_FAILURE_RESULTS,
  cwd: process.cwd(),
});

// --- the run files (#2358 PR 3a), opt-in by their presence in argv ----------
//
// The stub reads the run MCP config and the run settings file from the paths
// in ITS OWN argv — never by listing `launcher/`, which would pass even when
// the argv named another path or none. What it found is recorded as
// `runfiles-<pid>.json`. With TANDEM_STUB_CLAUDE_START_BRIDGE=1 it then starts
// the entry's REAL bridge from the entry's own `command`, `args` and `env`,
// adding what Claude Code adds for a server it spawns (`CLAUDECODE=1`,
// `CLAUDE_CODE_SESSION_ID` = the session id from its own argv), and runs an
// `initialize` through it, as Claude Code would.
function argAfter(flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}
const mcpConfigPath = argAfter("--mcp-config");
const settingsPath = argAfter("--settings");
const sessionFromArgv = argAfter("--session-id") ?? argAfter("--resume");
if (mcpConfigPath !== undefined || settingsPath !== undefined) {
  const read = (p) => {
    try {
      return { ok: true, value: JSON.parse(fs.readFileSync(p, "utf8")) };
    } catch (err) {
      return { ok: false, code: err.code ?? String(err) };
    }
  };
  const mcp = mcpConfigPath !== undefined ? read(mcpConfigPath) : undefined;
  writeRecord(`runfiles-${process.pid}.json`, {
    pid: process.pid,
    mcpConfigPath,
    settingsPath,
    mcp,
    settings: settingsPath !== undefined ? read(settingsPath) : undefined,
    sessionId: sessionFromArgv,
  });
  if (process.env.TANDEM_STUB_CLAUDE_START_BRIDGE === "1" && mcp && mcp.ok) {
    const entry = mcp.value.mcpServers.tandem;
    const { spawn } = require("node:child_process");
    const bridge = spawn(entry.command, entry.args, {
      env: {
        ...process.env,
        ...entry.env,
        CLAUDECODE: "1",
        CLAUDE_CODE_SESSION_ID: sessionFromArgv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let bridgeOut = "";
    let bridgeErr = "";
    bridge.stdout.on("data", (b) => {
      bridgeOut += b.toString("utf8");
      if (bridgeOut.includes('"id":1') && bridgeOut.includes("serverInfo")) {
        bridge.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
        );
        writeRecord(`bridge-initialized-${process.pid}.json`, { at: Date.now() });
      }
    });
    bridge.stderr.on("data", (b) => {
      bridgeErr += b.toString("utf8");
      writeRecord(`bridge-stderr-${process.pid}.json`, { text: bridgeErr });
    });
    setTimeout(() => {
      bridge.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "claude-code", version: "stub" },
          },
        })}\n`,
      );
    }, 500);
    const killBridge = () => {
      try {
        bridge.kill();
      } catch {}
    };
    process.on("exit", killBridge);
    process.on("SIGTERM", () => {
      killBridge();
      if (process.env.TANDEM_STUB_CLAUDE_EXIT_DELAY_MS === undefined) process.exit(0);
    });
  }
}

// --- a doomed resume's own message (#2358 S2; opt-in) -----------------------
// Written at start, long before any exit the test drives, so it is read before
// the supervisor's `exit` verdict. It makes a resumed spawn's non-zero exit the
// #1169 shape, which an exit code alone no longer is.
if (process.env.TANDEM_STUB_CLAUDE_NO_CONVERSATION === "1") {
  const i = argv.indexOf("--resume");
  if (i !== -1) process.stderr.write(`No conversation found with session ID: ${argv[i + 1]}\n`);
}

// --- a secret-shaped string on both streams (#2358 PR 3a, R5.3; opt-in) ----
// One stderr line (the supervisor logs each as `[Claude] …`) and one stdout
// line that starts with `{` but does not parse (logged, not dropped).
if (process.env.TANDEM_STUB_CLAUDE_LEAK) {
  process.stderr.write(`leak ${process.env.TANDEM_STUB_CLAUDE_LEAK}\n`);
  process.stdout.write(`{not json ${process.env.TANDEM_STUB_CLAUDE_LEAK}\n`);
}

// --- stdout: the init handshake, split hostilely ---------------------------

// The line is written as two chunks 25 ms apart. A supervisor that parses raw
// `data` chunks instead of framing on newlines sees two JSON fragments, never
// recognises the init handshake, and never sends a turn — the test then times
// out. That is the regression signal this split produces.
//
// The split additionally lands INSIDE a multi-byte UTF-8 sequence, which
// exercises `setEncoding("utf8")` but does NOT detect its absence: per-chunk
// decoding yields U+FFFD, which is still valid JSON inside a string, and the
// supervisor dispatches only on ASCII fields. Measured, not assumed.
const initLine = `${JSON.stringify({
  type: "system",
  subtype: "init",
  cwd: "café — ✓ 日本語",
  tools: [],
})}\n`;
const initBytes = Buffer.from(initLine, "utf8");

/** First index that is a UTF-8 continuation byte (0b10xxxxxx). Splitting there
 * severs a multi-byte character. */
function firstContinuationByteIndex(buf) {
  for (let i = 1; i < buf.length; i++) {
    if ((buf[i] & 0xc0) === 0x80) return i;
  }
  return Math.floor(buf.length / 2);
}

const splitAt = firstContinuationByteIndex(initBytes);

/** Emit the `init` line, deliberately split mid-UTF-8-character across two
 * chunks 25 ms apart so a byte-wise (rather than decoder-backed) reader would
 * corrupt it.
 *
 * Emitted only AFTER a turn arrives, because that is what the real CLI does.
 * An earlier version of this stub wrote `init` on startup, which made the
 * suite green while the shipped supervisor deadlocked against the real binary:
 * the supervisor waited for `init` before writing a turn, and the CLI waits for
 * a turn before writing `init`. The stub was modelling the supervisor's
 * assumption instead of the CLI's behaviour, so it could only ever confirm it.
 * Measured 2026-08-04 — see docs/spikes/channel-push-stream-json.md. */
function emitInit() {
  process.stdout.write(initBytes.subarray(0, splitAt));
  setTimeout(() => {
    process.stdout.write(initBytes.subarray(splitAt));
  }, 25);
}

// --- stdin: assert the user turn -------------------------------------------

/** Returns the list of ways `line` fails to be a well-formed stream-json user
 * turn. Empty array === well-formed. */
function turnProblems(line) {
  const problems = [];
  let obj;
  try {
    obj = JSON.parse(line);
  } catch (err) {
    return { problems: [`stdin line is not JSON: ${err.message}`], text: null };
  }
  if (obj === null || typeof obj !== "object") {
    return { problems: ["stdin line is not a JSON object"], text: null };
  }
  if (obj.type !== "user") problems.push(`type is ${JSON.stringify(obj.type)}, expected "user"`);
  // #2627: every supervisor turn is Tandem-authored, so it must carry the
  // top-level marker, strictly `true`, where the Agent SDK's SDKUserMessage
  // declares it (a truthy value or a copy under `message` does not pass).
  if (obj.isSynthetic !== true) {
    problems.push(`isSynthetic is ${JSON.stringify(obj.isSynthetic)}, expected true at the top level`);
  }
  const message = obj.message;
  let text = null;
  if (message === null || typeof message !== "object") {
    problems.push("message is missing or not an object");
  } else {
    if (message.role !== "user") {
      problems.push(`message.role is ${JSON.stringify(message.role)}, expected "user"`);
    }
    if (!Array.isArray(message.content) || message.content.length === 0) {
      problems.push("message.content is not a non-empty array");
    } else {
      for (const block of message.content) {
        if (block === null || typeof block !== "object") {
          problems.push("message.content contains a non-object block");
        } else if (block.type !== "text") {
          problems.push(`content block type is ${JSON.stringify(block.type)}, expected "text"`);
        } else if (typeof block.text !== "string" || block.text.length === 0) {
          problems.push("content block has no non-empty text");
        } else if (text === null) {
          text = block.text;
        }
      }
    }
  }
  return { problems, text };
}

let stdinBuffer = "";

/** Answered-turn counter. Every turn is recorded, not just the first: wake
 * coalescing is defined by how MANY turns arrive, so a one-shot stub could not
 * tell "coalesced into one" from "never sent at all". Zero-padded so readdir's
 * lexicographic order is arrival order. */
let turnSeq = 0;

/** How long a turn stays "in flight" before its `result` lands.
 *
 * The supervisor coalesces wake turns while a turn is in flight, so a test that
 * needs two events to land inside one window has to be able to widen it. The
 * default is short enough that ordinary tests don't pay for it. */
const turnDelayMs = Number(process.env.TANDEM_STUB_CLAUDE_TURN_DELAY_MS ?? 50);

// --- permission_denials on the result line (opt-in, default absent) --------
//
// #2286: the supervisor logs a non-empty `permission_denials` array from each
// `result` envelope. The real CLI always carries the field (often `[]`); the
// stub omits it unless the test sets this to a JSON array, so every other
// case's result line stays byte-identical.
const permissionDenials =
  process.env.TANDEM_STUB_CLAUDE_PERMISSION_DENIALS !== undefined
    ? { permission_denials: JSON.parse(process.env.TANDEM_STUB_CLAUDE_PERMISSION_DENIALS) }
    : {};

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuffer += chunk;
  let newline = stdinBuffer.indexOf("\n");
  while (newline >= 0) {
    const line = stdinBuffer.slice(0, newline);
    stdinBuffer = stdinBuffer.slice(newline + 1);
    newline = stdinBuffer.indexOf("\n");
    if (!line.trim()) continue;
    const seq = turnSeq++;
    const { problems, text } = turnProblems(line);
    writeRecord(`turn-${process.pid}-${String(seq).padStart(3, "0")}.json`, {
      pid: process.pid,
      seq,
      // Wall-clock arrival. `seq` restarts at 0 in every new process, so it
      // orders turns only WITHIN one spawn — across a restart two records can
      // share seq 0 and sorting by it alone is ambiguous.
      at: Date.now(),
      raw: line,
      problems,
      text,
    });
    // #1757 end-to-end trigger (POSIX only, default off). On the first stdin
    // line — the bootstrap turn on child #1, the owed wake on a respawned
    // child #2, which re-closing is harmless for — the stub closes its own fd
    // 0 and keeps lingering, so the supervisor's NEXT write fails with EPIPE.
    //
    // Windows measurement behind the recipe: after pause(); destroy() alone,
    // reopening os.devNull returned fd 3, not 0 — i.e. destroy() had NOT freed
    // fd 0, the pipe read end survived, and no error was ever produced. Hence
    // the explicit closeSync(0) as the very next statement in the same
    // synchronous block (nothing can interleave to steal the freed slot), and
    // the reopened devNull fd is RECORDED, not assumed. The test asserts
    // devNullFd === 0 on POSIX.
    if (process.env.TANDEM_STUB_CLAUDE_CLOSE_STDIN_AFTER_FIRST_TURN === "1" && seq === 0) {
      process.stdin.pause();
      process.stdin.destroy();
      try {
        fs.closeSync(0);
      } catch {
        /* destroy may already have closed it */
      }
      const devNullFd = fs.openSync(os.devNull, "r"); // 0 on POSIX — asserted, not assumed
      writeRecord(`closed-stdin-${process.pid}.json`, { at: Date.now() }); // written FIRST, before the block below
      writeRecord(`alive-${process.pid}.json`, { devNullFd, at: Date.now() }); // first record AFTER the close, synchronous
      setInterval(() => writeRecord(`alive-${process.pid}.json`, { devNullFd, at: Date.now() }), 250)
        .unref?.();
    }
    // #2358 PR 3a (opt-in): the FIRST stub process in this record dir answers
    // its first turn with Claude Code's not-signed-in refusal, so the
    // supervisor's sign-in trip kills it; later processes answer normally.
    if (process.env.TANDEM_STUB_CLAUDE_NOT_SIGNED_IN_ONCE === "1" && seq === 0 && recordDir) {
      const marker = path.join(recordDir, "not-signed-in-used");
      let first = false;
      try {
        fs.writeFileSync(marker, String(process.pid), { flag: "wx" });
        first = true;
      } catch {}
      if (first) {
        writeRecord(`not-signed-in-${process.pid}.json`, { at: Date.now() });
        process.stdout.write(
          `${JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" })}\n`,
        );
        continue;
      }
    }
    // Real ordering: the turn arrives, THEN `init`, then the result.
    emitInit();
    setTimeout(() => {
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: problems.length === 0 ? "success" : "error_during_execution",
          is_error: problems.length > 0,
          result: problems.length === 0 ? "ok" : problems.join("; "),
          ...permissionDenials,
        })}\n`,
      );
    }, turnDelayMs);
  }
});

// Hard stop so a crashed test run cannot leave this process behind. Well above
// the suite's 15 s per-test timeout; the happy path is killed by stop().
setTimeout(() => process.exit(0), 30_000);
