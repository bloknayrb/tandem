import type { AcpAgentAdapter } from "./adapters/types.js";
import type { AcpCallNews } from "./call-book.js";
import { AcpPromptResultSchema, type AcpSessionUpdateParams } from "./protocol.js";
import { type AcpTransport, AcpTransportClosedError } from "./transport.js";

type AcpUpdate = AcpSessionUpdateParams["update"];

/**
 * One turn of the managed agent (ADR-060): one prompt, settled exactly once.
 *
 * The prompt is always the same text. What the user wrote is never in it:
 * the agent reads that through `tandem_checkInbox`, where Tandem has already
 * decided what this agent may see and records what it was handed.
 */

export const ACP_WAKE_PROMPT =
  "Something is waiting for you in Tandem. Call tandem_checkInbox (passing back the cursor from your last call, if you have one), then handle each item: answer a chat message with tandem_reply, and a comment with tandem_annotationReply in its own thread. Only what you send through those tools reaches the user; anything you write here is not shown. Tandem normally saves .md and .txt files by itself about once a minute, so call tandem_save only when the user asks you to save. If the user denies a save, the changes they allowed are still in the document: say so, and say that Tandem normally writes them to a .md or .txt file on disk anyway, while a .pmd file stays as it is until it is saved, and a scratchpad or an uploaded file has no file on disk until the user saves it as one. When the inbox is empty, stop.";

export type AcpCancelledBy = "user" | "gate";
/** Refusals of the agent's model provider that only the user can put right. */
export type AcpProviderRefusal = "auth-required" | "usage-limit";
export type AcpTurnFailure = "crashed" | "timed-out" | "error" | AcpProviderRefusal;

export function isProviderRefusal(reason: AcpTurnFailure): reason is AcpProviderRefusal {
  return reason === "auth-required" || reason === "usage-limit";
}

export type AcpTurnOutcome =
  | { kind: "done" }
  | { kind: "cancelled"; by: AcpCancelledBy }
  | { kind: "failed"; reason: AcpTurnFailure };

export interface AcpTurnResult {
  outcome: AcpTurnOutcome;
  /** It answered somebody. */
  replied: boolean;
  /** It changed something, so the same turn must not simply run again. */
  changed: boolean;
}

export interface AcpTurnTimings {
  /** Silence allowed between two signs of life. */
  quietMs: number;
  /** The same while a tool call is running. */
  toolMs: number;
  /** How long a cancelled turn has to end before its child is stopped. */
  cancelMs: number;
}

const TURN_TIMINGS: AcpTurnTimings = { quietMs: 3 * 60_000, toolMs: 30 * 60_000, cancelMs: 10_000 };

const REPLY_TOOLS: ReadonlySet<string> = new Set(["tandem_reply", "tandem_annotationReply"]);
/** Tools that leave everything as it was. One not named here counts as a change. */
const READ_TOOLS: ReadonlySet<string> = new Set([
  "tandem_checkInbox",
  "tandem_status",
  "tandem_listDocuments",
  "tandem_switchDocument",
  "tandem_getTextContent",
  "tandem_getOutline",
  "tandem_getContext",
  "tandem_getAnnotations",
  "tandem_getActivity",
  "tandem_search",
  "tandem_resolveRange",
  "tandem_diagnostics",
  "tandem_open",
]);

/** The agent's own retry of its model, and whether it waits on a limit. */
export interface AcpModelRetry {
  limit: boolean;
}

export interface AcpTurnDeps {
  transport: AcpTransport;
  sessionId: string;
  adapter: Pick<AcpAgentAdapter, "classifyTurnError" | "modelRetry" | "cancelsByItself">;
  /** The agent ignored a cancel; its child must go. */
  onStuck: () => void;
  timings?: AcpTurnTimings;
}

export interface AcpTurn {
  readonly settled: Promise<AcpTurnResult>;
  /** Any sign of life, with the tool call it is about if there is one. */
  noteUpdate(update: AcpUpdate, news: AcpCallNews | null): void;
  /** A card is up: the agent is waiting for the user, not stuck. */
  setPaused(paused: boolean): void;
  cancel(by: AcpCancelledBy): void;
  /** Still going, and nobody has ended it: only then may the agent ask. */
  live(): boolean;
}

export function startAcpTurn(deps: AcpTurnDeps): AcpTurn {
  const timings = deps.timings ?? TURN_TIMINGS;
  /** Tool calls seen and not finished. */
  const calls = new Set<string>();
  let replied = false;
  let changed = false;
  let paused = false;
  /** The agent is waiting to retry against a limit. */
  let limited = false;
  /** When the agent last did something other than retry. */
  let lastSign = Date.now();
  let over = false;
  /** Decided by us before the agent answered: it wins over what it answers. */
  let ended: AcpTurnOutcome | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const arm = (): void => {
    // Once ended, the timer is the one that stops an agent ignoring the cancel.
    if (over || ended) return;
    clearTimeout(timer);
    if (paused) return;
    timer = setTimeout(
      () => end({ kind: "failed", reason: limited ? "usage-limit" : "timed-out" }),
      calls.size > 0 ? timings.toolMs : timings.quietMs,
    );
  };

  const end = (outcome: AcpTurnOutcome): void => {
    if (over || ended) return;
    ended = outcome;
    clearTimeout(timer);
    deps.transport.notify("session/cancel", { sessionId: deps.sessionId });
    timer = setTimeout(deps.onStuck, timings.cancelMs);
  };

  const noteToolCall = ({ id, call: { tool }, status }: AcpCallNews): void => {
    calls.add(id);
    if (status !== "completed" && status !== "failed") return;
    calls.delete(id);
    if (status === "failed" || tool === null) return;
    if (REPLY_TOOLS.has(tool)) replied = true;
    else if (!READ_TOOLS.has(tool)) changed = true;
  };

  const ask = async (): Promise<AcpTurnOutcome> => {
    try {
      const raw = await deps.transport.request("session/prompt", {
        sessionId: deps.sessionId,
        prompt: [{ type: "text", text: ACP_WAKE_PROMPT }],
      });
      const { stopReason } = AcpPromptResultSchema.parse(raw);
      // One we asked for never counts: `ended` wins over it.
      return stopReason === "cancelled" && deps.adapter.cancelsByItself
        ? { kind: "failed", reason: "error" }
        : { kind: "done" };
    } catch (err) {
      if (err instanceof AcpTransportClosedError) return { kind: "failed", reason: "crashed" };
      return { kind: "failed", reason: deps.adapter.classifyTurnError(err) };
    }
  };

  arm();
  const settled = ask().then((answer) => {
    over = true;
    clearTimeout(timer);
    return { outcome: ended ?? answer, replied, changed };
  });

  return {
    settled,
    noteUpdate: (update, news) => {
      if (over) return;
      const retry = news ? null : deps.adapter.modelRetry?.(update);
      if (retry) {
        limited = retry.limit;
        // A try that begins gets its full time. Retrying itself is no sign of
        // life, or an agent could go on for hours: two quiet stretches at most.
        if (!limited && Date.now() - lastSign < timings.quietMs) arm();
        return;
      }
      limited = false;
      lastSign = Date.now();
      if (news) noteToolCall(news);
      arm();
    },
    setPaused: (next) => {
      paused = next;
      lastSign = Date.now();
      arm();
    },
    cancel: (by) => end({ kind: "cancelled", by }),
    live: () => !over && !ended,
  };
}
