/**
 * Which MCP sessions are a Codex the user opened, and which Codex thread each
 * one is. Codex names itself `codex-mcp-client` at `initialize` and puts its
 * thread id in the `_meta` of every `tools/call` (measured on codex-cli
 * 0.179.0); that id is what `codex queue --thread` takes.
 *
 * The id is what a client says about itself. It is used for one thing: as an
 * argument of the user's own `codex`, which refuses a thread it does not know.
 * It is held on the session entry, in memory, and never logged.
 */

import type { IncomingHttpHeaders } from "node:http";

import type { McpSessionEntry } from "../mcp/transport-registry.js";
import type { Poll } from "./waker.js";

const CODEX_CLIENT_NAME = "codex-mcp-client";

/** Anchored, so nothing that could read as an option or a name gets through. */
const THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Every header by which a client presents one of Tandem's own session handles. */
const HANDLE_HEADER_RE = /^x-tandem-(?:[a-z]+-)*handle$/;

type CodexEntry = Pick<
  McpSessionEntry,
  "sessionId" | "openStreams" | "lastSeenAt" | "ownerId" | "userCodex" | "codexThreadId"
>;

/**
 * Whether an `initialize` came from a Codex the user opened. One that presents
 * a Tandem handle, valid or not, is an agent Tandem started, and Tandem has
 * its own way of waking that.
 */
export function isUserCodex(headers: IncomingHttpHeaders, clientName: string | undefined): boolean {
  return (
    clientName === CODEX_CLIENT_NAME &&
    !Object.keys(headers).some((name) => HANDLE_HEADER_RE.test(name))
  );
}

/** The parts of a `tools/call` this file reads. Client-supplied, so each is checked. */
interface CallParams {
  name?: unknown;
  arguments?: { documentId?: unknown } | null;
  _meta?: { threadId?: unknown; sessionId?: unknown } | null;
}

function threadOf(meta: CallParams["_meta"]): string | undefined {
  const thread = meta?.threadId;
  if (typeof thread !== "string" || !THREAD_ID_RE.test(thread)) return undefined;
  // A thread that is not its session's own is a helper agent's: waking that
  // would start a turn nobody is looking at.
  if (meta?.sessionId !== undefined && meta.sessionId !== thread) return undefined;
  return thread.toLowerCase();
}

function pollOf(params: CallParams): Poll | undefined {
  if (params.name !== "tandem_checkInbox") return undefined;
  const documentId = params.arguments?.documentId;
  return typeof documentId === "string" && documentId !== "" ? { documentId } : {};
}

export interface CodexCall {
  readonly threadId?: string;
  readonly poll?: Poll;
}

/** What one request body says about its Codex thread, or null for no tool call. */
export function readCodexCall(body: unknown): CodexCall | null {
  let called = false;
  let threadId: string | undefined;
  let poll: Poll | undefined;
  for (const message of Array.isArray(body) ? body : [body]) {
    if (message?.method !== "tools/call") continue;
    const params: CallParams = message.params ?? {};
    called = true;
    threadId = threadOf(params._meta) ?? threadId;
    poll = pollOf(params) ?? poll;
  }
  return called ? { threadId, poll } : null;
}

/**
 * Remember the thread on its session. The latest thread wins (`/new` starts
 * another in the same terminal). A thread another connected session already
 * has is refused, so one client cannot take over another's wakes.
 */
export function recordCodexThread(
  entries: ReadonlyArray<CodexEntry>,
  entry: CodexEntry,
  threadId: string,
): void {
  const taken = entries.some(
    (other) =>
      other.sessionId !== entry.sessionId &&
      other.codexThreadId === threadId &&
      other.openStreams > 0,
  );
  if (!taken) entry.codexThreadId = threadId;
}

/** A Codex session Tandem can wake now. */
export interface WakeableCodex {
  readonly threadId: string;
  readonly ownerId: string;
  readonly lastSeenAt: number;
}

/** The connected Codex sessions with a known thread, most recently active first. */
export function wakeableCodexes(entries: ReadonlyArray<CodexEntry>): WakeableCodex[] {
  const found: WakeableCodex[] = [];
  for (const { userCodex, codexThreadId, ownerId, openStreams, lastSeenAt } of entries) {
    if (!userCodex || codexThreadId === undefined || ownerId === undefined) continue;
    if (openStreams > 0) found.push({ threadId: codexThreadId, ownerId, lastSeenAt });
  }
  return found.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
}
