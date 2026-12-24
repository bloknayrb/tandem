/**
 * Waking a Codex the user opened, wired to the running server: when a comment,
 * a reply or a chat message is waiting for a Codex session, Tandem runs the
 * user's own `codex queue --thread <id> --message <text>`, which starts a turn
 * in that session (measured on codex-cli 0.179.0).
 *
 * **An AI surface** (Critical Rule 9). An event is only a reason to look. What
 * may reach an AI now (the licence, Solo, a local model answering, the user's
 * setting) is asked here ({@link codexWakeAllowance}), right before each command.
 *
 * It subscribes as `"internal"`, so it never counts as somebody hearing pushes:
 * that count is what decides whether the user's *Claude* sessions are told that
 * nothing reaches them, and this reaches none of those.
 */

import { execFile } from "node:child_process";
import path from "node:path";

import type { CodexWakeProblem, CodexWakeResponse } from "../../shared/codex/contract.js";
import { resolveCodexCommand } from "../../shared/integrations/detect-codex-cli.js";
import { generateNotificationId } from "../../shared/utils.js";
import { isUnansweredAsk } from "../events/delivery-state.js";
import { subscribe, unsubscribe } from "../events/queue.js";
import type { TandemEvent } from "../events/types.js";
import { childEnv } from "../launcher/supervisor.js";
import { aiRefusal } from "../license/ai-refusal.js";
import type { McpSessionEntry } from "../mcp/transport-registry.js";
import { readModeState } from "../mode.js";
import { inLocalPeriod } from "../models/local-period.js";
import { ownWindowSubscriberCount, pushNotification } from "../notifications.js";
import { resolveAppDataDir } from "../platform.js";
import { readCodexCall, recordCodexThread, wakeableCodexes } from "./session.js";
import { type CodexWakeSetting, createCodexWakeSetting } from "./setting.js";
import { NOTHING_KNOWN, workWaitingFor } from "./waiting.js";
import { type CodexWaker, createCodexWaker, type WakeAllowance } from "./waker.js";

/** Constant text: no document name and nothing the user wrote. */
export const CODEX_WAKE_MESSAGE =
  "Something may be waiting for you in Tandem. Call tandem_checkInbox once and handle what it returns. If it returns nothing, stop without replying.";

export const FIRST_WAKE_NOTICE =
  "Tandem woke your Codex session so it could see what you wrote. Each wake uses your OpenAI plan. You can turn this off in Settings → AI Assistant.";

const COMMAND_TIMEOUT_MS = 10_000;

let entries: () => ReadonlyArray<McpSessionEntry> = () => [];
let setting: CodexWakeSetting | undefined;
let waker: CodexWaker | undefined;
let problem: CodexWakeProblem | undefined;
/** Kills the command in flight, at shutdown. */
let abort = new AbortController();

export function codexWakeSetting(): CodexWakeSetting {
  setting ??= createCodexWakeSetting(resolveAppDataDir());
  return setting;
}

export function codexWakeStatus(): CodexWakeResponse {
  // Installed since: the next wake will find it.
  if (problem === "not-found" && resolveCodexCommand() !== null) problem = undefined;
  return {
    enabled: codexWakeSetting().enabled(),
    sessions: wakeableCodexes(entries()).length,
    ...(problem !== undefined ? { problem } : {}),
  };
}

/** What may reach an AI now. Chat is the one thing Solo does not hold. */
export function codexWakeAllowance(): WakeAllowance {
  if (!codexWakeSetting().enabled() || inLocalPeriod() || aiRefusal() !== null) return "none";
  return readModeState() === "tandem" ? "all" : "chat-only";
}

/**
 * Run `codex queue`. No shell; resolves to whether the message was stored, or
 * may have been: one that ran out of time is not sent again as if it had failed.
 */
function queueWake(threadId: string): Promise<boolean> {
  const command = resolveCodexCommand();
  if (command === null) {
    problem = "not-found";
    return Promise.resolve(false);
  }
  const { signal } = abort;
  return new Promise((resolve) => {
    execFile(
      command,
      ["queue", "--thread", threadId, "--message", CODEX_WAKE_MESSAGE],
      {
        // Not the working directory of this process, which may be a folder
        // whose own Codex settings the user never agreed to.
        cwd: path.dirname(command),
        env: childEnv(),
        timeout: COMMAND_TIMEOUT_MS,
        killSignal: "SIGKILL",
        windowsHide: true,
        signal,
      },
      (err) => {
        // Tandem is stopping, which says nothing about Codex.
        if (signal.aborted) return resolve(false);
        const maybeStored = err?.killed === true;
        problem = err && !maybeStored ? "failed" : undefined;
        if (err)
          console.error(`[Codex] codex queue failed (${err.code ?? err.signal ?? "error"}).`);
        else tellOnce();
        resolve(!err || maybeStored);
      },
    );
  });
}

/** Notices are not replayed, so it waits for a wake with a Tandem window open. */
function tellOnce(): void {
  if (ownWindowSubscriberCount() === 0 || !codexWakeSetting().claimFirstNotice()) return;
  pushNotification({
    id: generateNotificationId(),
    type: "launcher",
    severity: "warning",
    message: FIRST_WAKE_NOTICE,
    dedupKey: "codex-wake:first",
    timestamp: Date.now(),
  });
}

function onEvent(event: TandemEvent): void {
  if (isUnansweredAsk(event)) waker?.look();
}

/** Every request a user's Codex makes, before it is dispatched. Never throws: the request matters more. */
export function noteCodexRequest(...args: Parameters<typeof noteRequest>): void {
  try {
    noteRequest(...args);
  } catch (err) {
    console.error(
      `[Codex] Could not note a Codex request (${err instanceof Error ? err.name : "error"}).`,
    );
  }
}

function noteRequest(
  sessions: () => ReadonlyArray<McpSessionEntry>,
  entry: McpSessionEntry,
  body: unknown,
  peerIsLoopback: boolean,
): void {
  if (!entry.userCodex || !peerIsLoopback) return;
  const call = readCodexCall(body);
  if (call === null) return;
  entries = sessions;
  const before = entry.codexThreadId;
  if (call.threadId !== undefined) recordCodexThread(sessions(), entry, call.threadId);
  if (entry.codexThreadId === undefined) return;
  if (waker === undefined) {
    waker = createCodexWaker({
      sessions: () => wakeableCodexes(entries()),
      allowance: codexWakeAllowance,
      // A poll hands out nothing while a local model answers.
      waiting: (ownerId, documents) =>
        inLocalPeriod() ? NOTHING_KNOWN : workWaitingFor(ownerId, documents),
      wake: queueWake,
    });
    subscribe(onEvent, "internal");
  }
  if (entry.ownerId !== undefined) waker.noteCall(entry.codexThreadId, entry.ownerId, call.poll);
  // What was written before this Codex could be woken brings no event of its own.
  if (entry.codexThreadId !== before) waker.look();
}

/** Work can be waiting with no event: a change of owner, or the setting switched on. */
export function lookForCodexWork(): void {
  waker?.look();
}

/** The MCP server is closing: no wake starts after this, and one in flight is ended. */
export function stopCodexWakes(): void {
  waker?.stop();
  unsubscribe(onEvent);
  abort.abort();
  abort = new AbortController();
  waker = undefined;
  setting = undefined;
  problem = undefined;
  entries = () => [];
}
