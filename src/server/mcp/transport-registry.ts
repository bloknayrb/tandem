/**
 * Registry of live MCP transport sessions, keyed by `Mcp-Session-Id`.
 *
 * **Scope note (2026-07-30).** MCP `2026-07-28` removes protocol-level sessions
 * and the `Mcp-Session-Id` header, so everything below describes what is now the
 * *legacy* branch. It is not dead code on a deprecation clock: the revision lets
 * a server serve both eras concurrently, and legacy clients have no fall-forward,
 * so this branch has to keep working for as long as un-upgraded clients exist.
 * What it is not is the destination design. See ADR-045's 2026-07-30 amendment —
 * in particular, "one `McpServer`, no registry" is NOT the established stateless
 * shape, because the `Protocol.connect()` constraint below is an SDK property
 * that the spec change does not touch.
 *
 * Replaces the single module-level `currentTransport` that made Tandem a
 * one-client server: every `initialize` used to tear down the previous
 * transport, so the second Claude Code session to start evicted the first
 * one's tool channel (the SDK then 404s the evicted client's requests, which
 * carry a now-unknown session id). See `docs/spikes/per-client-identity-spec.md`
 * §2.1 / §3.2 (issue #438).
 *
 * The SDK already mints a per-session id we were throwing away — this module is
 * the "stop throwing it away" half. Two facts from the SDK shape the design:
 *
 *  1. **One `McpServer` cannot serve two live transports.**
 *     `shared/protocol.js`'s `connect()` throws "Already connected to a
 *     transport" when `this._transport` is set. So each session owns its own
 *     `McpServer` instance — the spec's "Shape 2". Tool registration is pure
 *     and cheap, so this costs little.
 *  2. **`transport.sessionId` is not assigned at construction.** It is minted
 *     while the transport *handles* the initialize request, so an entry can
 *     only be keyed from the `onsessioninitialized` callback, not immediately
 *     after `connect()`. Callers own that ordering; this module just stores
 *     what it's given.
 *
 * This module is deliberately a plain store with no SDK construction in it, so
 * the cap/TTL/lookup rules are unit-testable against fakes. The
 * create-connect-promote wiring lives at the `/mcp` route in `server.ts`.
 *
 * A reaper is **required, not optional** (spec §6.4): the single-transport model
 * never needed one because there was only ever one entry, but a map grows for
 * every client that vanishes without sending `DELETE /mcp` (crash, SIGKILL,
 * closed laptop). It reaps on idleness **and** on having no open SSE stream:
 * idleness alone cannot tell "vanished" from "attached but quiet", and quiet is
 * the normal state of a long-lived desktop client between tool calls.
 */

import type { BoundTransportKind } from "../../shared/launcher/contract.js";
import { sanitizeForLog } from "../log-sanitize.js";
import { sessionIdForLog } from "../sessions/log-id.js";

/** Minimal structural type — the registry only ever closes a session's server. */
export interface ClosableServer {
  close(): Promise<void>;
}

export interface McpSessionEntry<S extends ClosableServer = ClosableServer, T = unknown> {
  /** The SDK-minted `Mcp-Session-Id` this entry is keyed by. */
  sessionId: string;
  server: S;
  transport: T;
  /**
   * The calling Claude Code session id, when the transport carried an
   * `X-Claude-Session-Id` header at initialize time. Absent for direct-HTTP
   * `.mcp.json` entries — see `sessions/context.ts`.
   */
  claudeSessionId?: string;
  /**
   * The client's self-reported `clientInfo.name` from its `initialize`
   * (`readClientName`), when it sent a usable one. Read by
   * {@link hasLiveEntryOtherThan} and by the cap's choice of what to close;
   * never returned by any route.
   */
  clientName?: string;
  createdAt: number;
  lastSeenAt: number;
  /**
   * How many standalone `GET /mcp` SSE streams this session currently holds
   * open. Non-zero pins the entry against `reapIdle()` — see the reaper.
   *
   * A **counter, not a boolean**: a client that reconnects its stream can have
   * the new open observed before the old close, and an unbalanced boolean
   * wedges either at `false` (reaping a live client) or `true` (leaking the
   * session). It lives on the entry rather than in a side map in `server.ts`
   * so it dies with the entry instead of leaking one record per closed session.
   */
  openStreams: number;
  /**
   * The owner record this transport resolved to at `initialize` (#2358,
   * ADR-054). Present only while ownership is on; a dark server never sets it.
   */
  ownerId?: string;
  /**
   * Set once a standalone `GET /mcp` stream on this session was actually
   * established (answered 200), never by a GET the SDK rejected. Ownership
   * reads it to tell "attached and quiet" from "lost its stream" (ownership
   * design §3.4). Written only while ownership is on.
   */
  streamEver?: true;
  /**
   * The bind fact (#2358 PR 3a, R3.5): the serial of the spawn of Tandem's
   * own Claude this transport bound to at `initialize`, never the handle.
   * Counts only while that spawn is live (`isSpawnLive`): teardown does not
   * clear it, so every reader (3b's rule 0 first) must apply that mask. The
   * mask is "live", not "current"; the two agree only because no spawn becomes
   * current while an earlier one is alive (`startOverlaps` in
   * `sessions/owner-handle-bind.ts`, asserted by the spawn suites). A dark server never
   * sets it. Nothing reads it in 3a except tests.
   */
  boundSpawn?: number;
  /**
   * How the bound transport reached Tandem (#2358 PR 3b-2e1, ownership design
   * §3.3's Ruling C): `bridge` when its `initialize` carried the stdio
   * bridge's `X-Tandem-Client-Id`, else `direct-http`. Set with `boundSpawn`
   * and only then, so only while ownership is on; read only for the Settings
   * list of bound transports (`boundTransportKinds` in `server.ts`), under
   * the same `isSpawnLive` mask.
   */
  bindKind?: BoundTransportKind;
  /**
   * The serial of the managed agent's spawn this transport bound to (ADR-060),
   * never the handle. Set once and never cleared, so every call on it passes
   * `refuseAcpRequest` even after that spawn has ended.
   */
  acpSpawn?: number;
  /** A Codex the user opened, not one Tandem started (`codex-wake/session.ts`). */
  userCodex?: boolean;
  /** Its Codex thread, once a tool call has named one. Never logged. */
  codexThreadId?: string;
}

export interface McpSessionRegistryOptions<S extends ClosableServer, T> {
  /**
   * Hard cap on concurrent sessions. Reaching it evicts the least-recently-used
   * entry rather than refusing the new one: a refused `initialize` looks like a
   * broken server to a user who just opened a legitimate session, whereas
   * evicting an LRU entry degrades the same way the old single-transport code
   * did — except it now takes 64 sessions to get there instead of 2.
   */
  maxSessions?: number;
  /**
   * Whether an entry is the agent Tandem itself runs. The cap spares such
   * entries, up to half the slots: a client that keeps opening connections
   * would otherwise push out an agent that is quiet because it is thinking,
   * and one that cannot reconnect is then stopped in the middle of its answer.
   * Past half, the least recently used of them are ordinary, so the cap always
   * finds something to close.
   */
  isOwnAgent?: (entry: McpSessionEntry<S, T>) => boolean;
  /** Idle time after which `reapIdle()` closes a session. */
  idleTtlMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Called whenever a session is dropped, for logging/diagnostics. */
  onEvicted?: (entry: McpSessionEntry<S, T>, reason: "lru" | "idle" | "explicit") => void;
  /**
   * Called synchronously the moment an entry leaves the map, before its server
   * is closed — unlike `onEvicted`, which waits for the close, so a hung close
   * would delay it indefinitely. Ownership's removal hook (#2358). Must not
   * throw: it runs inside `add`, `close`, `reapIdle` and `closeAll`.
   */
  onRemoved?: (entry: McpSessionEntry<S, T>) => void;
}

export interface McpSessionRegistry<S extends ClosableServer = ClosableServer, T = unknown> {
  /**
   * Store a freshly-initialized session, evicting the LRU entry first if the
   * cap is reached. Async because eviction closes the evicted server.
   */
  add(
    entry: Omit<McpSessionEntry<S, T>, "createdAt" | "lastSeenAt" | "openStreams" | "streamEver">,
  ): Promise<void>;
  /** Look up a session without touching its idle clock. */
  get(sessionId: string | undefined): McpSessionEntry<S, T> | undefined;
  /** Mark a session as active now. Call on every request that resolves to it. */
  touch(sessionId: string): void;
  /**
   * Record that a standalone SSE stream opened on this session, pinning it
   * against the idle reaper. No-op for an unknown id.
   */
  noteStreamOpened(sessionId: string): void;
  /**
   * Record that a standalone SSE stream closed. Floored at 0, so a duplicate
   * close (or one arriving after the entry was replaced) cannot drive the
   * count negative and pin the session forever. No-op for an unknown id.
   */
  noteStreamClosed(sessionId: string): void;
  /** Close and drop one session. Safe to call for an unknown id. */
  close(sessionId: string): Promise<void>;
  /**
   * Close and drop every session that has been idle past the TTL and holds no
   * open SSE stream.
   *
   * `idleTtlMsOverride` exists so a caller can force the pass to consider
   * everything stale — the same reason the clock is injectable. Production
   * always omits it.
   */
  reapIdle(idleTtlMsOverride?: number): Promise<number>;
  /** Close and drop everything (graceful shutdown). */
  closeAll(): Promise<void>;
  /** Number of registry entries. `/health` reports `countDistinctClients` instead. */
  readonly size: number;
  /** Snapshot for diagnostics and the connected-sessions surface. */
  list(): ReadonlyArray<McpSessionEntry<S, T>>;
}

/** The one identity rule `countDistinctClients`, `hasLiveEntryFor` and the
 *  ownership module's `claude:` records share, so the count, the attachment
 *  match and the owner record can never disagree on what "the same Claude
 *  session" means. Case-folded because `normalizeSessionId` preserves case and
 *  a UUID may round-trip through the session file in either. */
export function claudeIdKey(id: string): string {
  return id.toLowerCase();
}

/** How recently a request must have STARTED for an entry with no open stream
 *  to still count as live. See `isLiveEntry`. */
export const LIVE_RECENT_MS = 60_000;

/**
 * Whether an entry is evidence of a client that is still there, as opposed to
 * one that went away without `DELETE /mcp` and is waiting for the reaper (up to
 * ~35 min). An open standalone GET stream is the main signal: Claude Code holds
 * it for the life of the session, quiet stretches included (measured
 * 2026-10-11), and it closes when the process exits. The recency arm keeps a
 * client that never opens a stream counted while it is actually calling tools.
 *
 * `lastSeenAt` moves only at the START of a request (`dispatchToSession`), never
 * on SSE traffic, so a stream-less client reads as gone 60 s after its last
 * request began. That is the one population this misreads, and it is unmeasured.
 */
export function isLiveEntry(
  entry: Pick<McpSessionEntry, "openStreams" | "lastSeenAt">,
  now: number,
): boolean {
  return entry.openStreams > 0 || now - entry.lastSeenAt < LIVE_RECENT_MS;
}

/**
 * How many clients a set of entries represents — `/health`'s `sessionCount`
 * passes only the live ones (`isLiveEntry`). Entries sharing a
 * `claudeSessionId` are one Claude session (a stdio bridge that re-initializes
 * leaves its old entry behind under the same id); entries without one count
 * individually.
 *
 * Over the live entries it can still overcount: a client that just exited
 * counts until `LIVE_RECENT_MS` after its last request, a hung client holding
 * its stream open stays counted, and one Claude session wired through both the
 * plugin bridge and a direct-HTTP entry counts twice. It undercounts when two
 * live processes share a Claude id, and stateless `2026-07-28` clients are
 * never in the registry at all (#1249).
 */
export function countDistinctClients(
  entries: ReadonlyArray<Pick<McpSessionEntry, "claudeSessionId">>,
): number {
  const ids = new Set<string>();
  let anonymous = 0;
  for (const e of entries) {
    if (e.claudeSessionId === undefined) anonymous += 1;
    else ids.add(claudeIdKey(e.claudeSessionId));
  }
  return ids.size + anonymous;
}

/**
 * Whether a LIVE connection from a specific Claude session, opened at or after
 * `sinceMs`, is in the registry — how the launcher status route decides that
 * Tandem's own child is attached.
 *
 * All three conjuncts are load-bearing. The stdio bridge never sends
 * `DELETE /mcp`, so a dead child's entry lingers until reaped, and a Restart
 * resumes the next child under the SAME Claude session id: `createdAt` rules
 * out the previous child's entry, and `openStreams > 0` rules out one whose
 * bridge has died (the SDK client opens its standalone GET stream right after
 * initialize, and the bridge re-opens it on reconnect). Ids compare by
 * `claudeIdKey`.
 */
export function hasLiveEntryFor(
  entries: ReadonlyArray<Pick<McpSessionEntry, "claudeSessionId" | "createdAt" | "openStreams">>,
  claudeSessionId: string,
  sinceMs: number,
): boolean {
  const want = claudeIdKey(claudeSessionId);
  return entries.some(
    (e) =>
      e.claudeSessionId !== undefined &&
      claudeIdKey(e.claudeSessionId) === want &&
      e.createdAt >= sinceMs &&
      e.openStreams > 0,
  );
}

/**
 * Claude Desktop's `clientInfo.name` (#2199). Self-reported and unverified;
 * the hand-test list asks for it to be read from the "MCP session established"
 * log line on a real install.
 */
export const CLAUDE_DESKTOP_CLIENT_NAME = "claude-ai";

/**
 * The `clientInfo.name` an `initialize` request carries, or `undefined`.
 * Written to the log, and a log is pasted into bug reports, so a name that
 * `sanitizeForLog` would alter (a control character, a bidi override) or
 * longer than 64 is dropped rather than trimmed — one strip rule, the log's.
 */
export function readClientName(initialize: unknown): string | undefined {
  const name = (initialize as { params?: { clientInfo?: { name?: unknown } } } | null)?.params
    ?.clientInfo?.name;
  if (typeof name !== "string" || name.length === 0 || name.length > 64) return undefined;
  return sanitizeForLog(name) === name ? name : undefined;
}

/** The Claude sessions Tandem ran itself: their ids, or a test for one. */
export type OwnClaudeSessions = ReadonlySet<string> | ((claudeSessionId: string) => boolean);

/**
 * Whether a LIVE entry from any client other than the Claude sessions in
 * `ownClaudeSessionIds` is in the registry — the launcher's "is another AI on?"
 * (#2196), which keeps a chat message from starting Tandem's Claude while the
 * user's own AI is attached to answer it.
 *
 * **Claude Desktop does not count (Bryan, 2026-10-14; #2199).** Tandem has no
 * way to push to it: it sees the chat only when the user asks it something in
 * Desktop and it calls `tandem_checkInbox`. So it is not an AI that will
 * answer the message, and Tandem's own Claude starts beside it. The two then
 * share one inbox ledger — chat `read` stamps and the surfaced-id set are
 * process-wide — so whichever polls first takes a message; that race is the
 * accepted cost. Matched on the exact self-reported name: an unknown or absent
 * name still counts, which fails toward not starting a second AI. A local
 * client claiming the name gains nothing but Tandem's own Claude starting.
 *
 * Liveness is `isLiveEntry`, the same rule `/health`'s `sessionCount` uses, so
 * the chat panel and the launcher agree on who is attached. The own ids are
 * excluded because each of Tandem's stopped children keeps a live-looking entry
 * for up to `LIVE_RECENT_MS`; an entry with NO Claude session id (a client that
 * sends no `X-Claude-Session-Id`) is always someone else, so it counts — which
 * fails toward not starting a second AI.
 */
export function hasLiveEntryOtherThan(
  entries: ReadonlyArray<
    Pick<
      McpSessionEntry,
      "claudeSessionId" | "clientName" | "openStreams" | "lastSeenAt" | "acpSpawn"
    >
  >,
  ownClaude: OwnClaudeSessions,
  now: number,
): boolean {
  const keys = typeof ownClaude === "function" ? null : new Set([...ownClaude].map(claudeIdKey));
  const isOwn = (id: string): boolean =>
    typeof ownClaude === "function" ? ownClaude(id) : keys?.has(claudeIdKey(id)) === true;
  return entries.some(
    (e) =>
      isLiveEntry(e, now) &&
      e.acpSpawn === undefined &&
      e.clientName !== CLAUDE_DESKTOP_CLIENT_NAME &&
      (e.claudeSessionId === undefined || !isOwn(e.claudeSessionId)),
  );
}

/** About 0.3 MB each. One program can hold dozens (see `victimFor`). */
export const DEFAULT_MAX_SESSIONS = 64;
const DEFAULT_IDLE_TTL_MS = 30 * 60 * 1000; // 30 minutes

export function createMcpSessionRegistry<S extends ClosableServer, T>(
  opts: McpSessionRegistryOptions<S, T> = {},
): McpSessionRegistry<S, T> {
  const maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const idleTtlMs = opts.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  const now = opts.now ?? (() => Date.now());
  const sessions = new Map<string, McpSessionEntry<S, T>>();

  /**
   * Close a server without letting a rejection escape. A failed close still
   * drops the entry: keeping an unclosable session in the map would wedge the
   * cap forever, and the caller has no useful recovery either way.
   */
  async function closeEntry(
    entry: McpSessionEntry<S, T>,
    reason: "lru" | "idle" | "explicit",
  ): Promise<void> {
    sessions.delete(entry.sessionId);
    // Guarded here so a generic store never depends on a hook staying total:
    // a throw would skip the close below and reject add/close/reapIdle.
    try {
      opts.onRemoved?.(entry);
    } catch (err) {
      console.error(
        "[Tandem] MCP session removal hook failed:",
        err instanceof Error ? err.message : err,
      );
    }
    try {
      await entry.server.close();
    } catch (err) {
      console.error(
        `[Tandem] Failed to close MCP session ${sessionIdForLog(entry.sessionId)} (${reason}):`,
        err instanceof Error ? err.message : err,
      );
    }
    opts.onEvicted?.(entry, reason);
  }

  /** Edge-trigger for the pinned-skip log in `reapIdle` — see the comment there. */
  let lastPinnedSkipCount = 0;

  /**
   * The entry the cap closes to make room for a client named `incoming`.
   *
   * The least recently used one whose client has gone away. If none has, one of
   * the client with the most connections, because plain LRU lets a program that
   * opens dozens push every quiet client out, over and over: Hermes closed
   * Claude Desktop's and Claude Code's connections 16 times in five minutes.
   * The names are the clients' own word, so this is fairness, not protection.
   * Clients that send no name count as one, or a nameless program could do the same.
   */
  function victimFor(incoming: string | undefined): McpSessionEntry<S, T> | undefined {
    const oldestFirst = [...sessions.values()].sort((a, b) => a.lastSeenAt - b.lastSeenAt);
    const own = oldestFirst.filter((e) => opts.isOwnAgent?.(e));
    const spared = new Set(own.slice(Math.max(0, own.length - Math.floor(maxSessions / 2))));
    const candidates = oldestFirst.filter((e) => !spared.has(e));
    const gone = candidates.find((e) => !isLiveEntry(e, now()));
    if (gone) return gone;
    const counts = new Map([[incoming, 1]]);
    for (const e of candidates) counts.set(e.clientName, (counts.get(e.clientName) ?? 0) + 1);
    const held = candidates.map((e) => counts.get(e.clientName) ?? 0);
    return candidates[held.indexOf(Math.max(...held))];
  }

  return {
    async add(entry) {
      // Re-initialize on an id we already hold: replace rather than stack, so a
      // client that re-handshakes can't hold two servers open.
      const existing = sessions.get(entry.sessionId);
      if (existing) await closeEntry(existing, "explicit");

      while (sessions.size >= maxSessions) {
        const victim = victimFor(entry.clientName);
        if (!victim) break;
        console.error(
          `[Tandem] MCP session cap (${maxSessions}) reached — evicting session ` +
            `${sessionIdForLog(victim.sessionId)} (${victim.openStreams} open stream(s))`,
        );
        await closeEntry(victim, "lru");
      }

      const stamp = now();
      sessions.set(entry.sessionId, {
        ...entry,
        createdAt: stamp,
        lastSeenAt: stamp,
        openStreams: 0,
      });
    },

    get(sessionId) {
      if (sessionId === undefined) return undefined;
      return sessions.get(sessionId);
    },

    touch(sessionId) {
      const entry = sessions.get(sessionId);
      if (entry) entry.lastSeenAt = now();
    },

    noteStreamOpened(sessionId) {
      const entry = sessions.get(sessionId);
      if (entry) entry.openStreams += 1;
    },

    noteStreamClosed(sessionId) {
      const entry = sessions.get(sessionId);
      if (entry) entry.openStreams = Math.max(0, entry.openStreams - 1);
    },

    async close(sessionId) {
      const entry = sessions.get(sessionId);
      if (entry) await closeEntry(entry, "explicit");
    },

    async reapIdle(idleTtlMsOverride) {
      const cutoff = now() - (idleTtlMsOverride ?? idleTtlMs);
      // `openStreams === 0` is load-bearing, not belt-and-braces. `lastSeenAt`
      // only advances in `dispatchToSession`, so a client holding a live GET
      // SSE stream and simply making no tool calls was indistinguishable from
      // one that had been SIGKILLed — and got reaped after 30 minutes, which
      // is what broke Claude Desktop's bridge for the rest of the day. The
      // reaper exists for clients that vanished (crash, SIGKILL, closed
      // laptop); an attached one is none of those.
      const expired = [...sessions.values()].filter((e) => e.lastSeenAt < cutoff);
      const stale = expired.filter((e) => e.openStreams === 0);
      // Narrate the skip, but only on a change. A session that outlives its
      // TTL now looks, from the log alone, exactly like a reaper that stopped
      // running — and "sessions accumulate and are never reaped" is the one
      // new failure mode the pin can produce, bounded only by `maxSessions`.
      //
      // Edge-triggered, not level-triggered: an attached-and-quiet desktop
      // bridge is the *normal* steady state this fix exists to protect, and
      // this pass runs every five minutes, so logging the condition each time
      // would print a line every five minutes for the rest of the day.
      const pinned = expired.length - stale.length;
      if (pinned !== lastPinnedSkipCount) {
        lastPinnedSkipCount = pinned;
        if (pinned > 0) {
          console.error(
            `[Tandem] ${pinned} MCP session(s) past the idle TTL but pinned by an open stream — not reaping`,
          );
        }
      }
      for (const entry of stale) {
        console.error(`[Tandem] Reaping idle MCP session ${sessionIdForLog(entry.sessionId)}`);
        await closeEntry(entry, "idle");
      }
      return stale.length;
    },

    async closeAll() {
      const all = [...sessions.values()];
      for (const entry of all) await closeEntry(entry, "explicit");
    },

    get size() {
      return sessions.size;
    },

    list() {
      return [...sessions.values()];
    },
  };
}
