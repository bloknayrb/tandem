import type { Request, Response } from "express";
import { isLoopback } from "../../auth/middleware.js";
import { applyAiRefusal, type DeliveryState } from "../../events/delivery-state.js";
import { HEALTH_APP_ID } from "../../port-reclaim.js";
import type { Handler } from "./_shared.js";

export interface HealthHandlerDeps {
  version: string;
  /**
   * True when any MCP transport that completed `initialize` is still in the
   * registry — including one whose client has gone away without `DELETE /mcp`
   * and is waiting to be reaped. `sessionCount` is the live subset, so
   * `hasSession: true` beside `sessionCount: 0` means "only leftovers".
   *
   * Scoped to handshake-era clients by construction: MCP `2026-07-28` removed
   * both the handshake and protocol-level sessions, so a client on that revision
   * never increments either. Supplementing them without inverting their failure
   * mode is #1249; see ADR-045's 2026-07-30 amendment.
   */
  hasSession: () => boolean;
  /** Distinct LIVE MCP clients (`isLiveEntry` + `countDistinctClients`). */
  sessionCount: () => number;
  /** Live count of event-queue subscribers (the SSE fan-out). */
  getSubscriberCount: () => number;
  /** Consumer heartbeat counters — see events/push-liveness.ts. */
  getPushLiveness: () => { lastEventAt: number | null; eventCount: number };
  /**
   * The push↔pull join — see events/delivery-state.ts.
   *
   * The only field group here sourced from a MODEL's behaviour rather than a
   * transport's, which is why it can say things `hasSession` and `subscribers`
   * structurally cannot. Still not a delivery proof; read that module's
   * docblock before rendering any of it.
   *
   * Takes the live external-consumer count so the join can be re-evaluated at
   * READ time. Its "something was attached" conjunct is checked when the event
   * is pushed and would otherwise never be checked again, which is how a
   * detached consumer turns into a `waitingMs` that climbs for days.
   *
   * `now` is the handler's own clock read, passed so `waitingMs` and the
   * flag-on woken comparison below share one instant (#2358 PR 3b-2e2). A dep
   * that ignores it reads its own clock, as before.
   */
  getDeliveryState: (externalConsumerCount: number, now?: number) => DeliveryState;
  /**
   * Does Tandem refuse the AI right now (#1521)? `aiRefusal() !== null`, wired
   * in the server. Maps an outstanding forward to `delivery.state:
   * "license-refused"` instead of a misleading `consumer-detached` or climbing
   * `awaiting-poll`.
   *
   * REQUIRED, with no default: a forgotten wiring would silently restore the
   * misdiagnosis. It costs a licence file read and a signature check, so it is
   * read only inside the loopback branch (a LAN poll is never sent the result)
   * and only for an outstanding forward (`applyAiRefusal` asks lazily).
   */
  aiRefused: () => boolean;
  /**
   * True once `shutdown()` has begun. Flips `status` from `"ok"` to
   * `"shutting-down"` — see the note on that field below, and
   * `server/shutdown-state.ts` for why it is the field and not the status code.
   */
  isShuttingDown: () => boolean;
  /**
   * Whether delivery rounds are keyed (#2358 PR 3b-2e2): the ownership flag,
   * read through the delivery-round seam (`deliveryRoundsKeyed`). While it
   * answers true the loopback `delivery` object gains `keyed: true`, and
   * `tandemClaudeWoken: true` when Tandem's Claude was woken after the oldest
   * waiting round opened (`wokenAt` below). Absent or false — every dark
   * server — the object is exactly `getDeliveryState`'s. Optional so the
   * route tests' deps need not supply it.
   */
  deliveryRoundsKeyed?: () => boolean;
  /**
   * `Supervisor.wokenAt` of the live supervisor, or `null` without one
   * (#2358 PR 3b-2e2). Asked only while rounds are keyed and a round waits.
   */
  tandemClaudeWokenAt?: () => number | null;
}

/**
 * The flag-on extras of `delivery` (#2358 PR 3b-2e2, the owner's 2026-11-17
 * answer 3). `keyed: true` tells the client its stall banner may not promise
 * that the next check-in sees the message. `tandemClaudeWoken: true` says
 * Tandem's Claude is being woken for something that arrived no earlier than
 * the oldest waiting round: a turn written at or after the round opened is in
 * flight, or a wake is queued behind the current turn. The banner hides
 * meanwhile. A boolean, never the turn's time: the comparison is made here,
 * against the same read's `waitingMs`. Any throw reads as not woken.
 */
function keyedDeliveryExtras(
  delivery: DeliveryState,
  deps: HealthHandlerDeps,
  now: number,
): { keyed: true; tandemClaudeWoken?: true } {
  if (delivery.state !== "awaiting-poll" || delivery.waitingMs === null) return { keyed: true };
  let wokenAt: number | null = null;
  try {
    wokenAt = deps.tandemClaudeWokenAt?.() ?? null;
  } catch {
    wokenAt = null;
  }
  return wokenAt !== null && wokenAt >= now - delivery.waitingMs
    ? { keyed: true, tandemClaudeWoken: true }
    : { keyed: true };
}

/**
 * GET /health — public liveness, plus loopback-only diagnostics.
 *
 * Public: `status`, `version`, `transport`. Loopback-only: `pid`, `hasSession`,
 * `sessionCount`, `push` and `delivery`.
 *
 * `status` is `"ok"` until `shutdown()` starts and `"shutting-down"` after, and
 * the response stays a 200 in both states. That distinction is what stops a
 * dying instance from refusing its own replacement (`probeTandemInstance`
 * requires `"ok"`), while keeping the Tauri shell's `wait_for_server_gone`
 * waiting for the real exit rather than hard-killing the flush. The full
 * argument is in `server/shutdown-state.ts`; do not "simplify" this into a
 * non-2xx.
 *
 * `pid` is the process identity the Tauri shell's health poll and its
 * `/api/shutdown` target check compare against the child it spawned (#1812) —
 * without it a 2xx from a *previous* process still holding the port reads as
 * "our sidecar is healthy". It is loopback-only for the same reason as the
 * rest: it is an identity signal, withheld from LAN callers. Do NOT publish
 * `generationId` here as an alternative — it is pinned as the Hocuspocus
 * provider's auth token, so that would hand a connection credential to any
 * loopback page.
 *
 * The other gated fields are session-presence signals — whether an AI is attached
 * and how many,
 * whether a real-time consumer is receiving, and whether a model has polled since
 * something was handed out — so they are withheld from LAN callers for the same
 * reason. `delivery` is the most sensitive of them, not the least: its counters
 * describe when a human's messages arrive and whether anyone is answering, which is
 * a coarse activity trace of the person using this machine.
 *
 * Note "loopback socket" is a weaker boundary than it sounds:
 * the CORS allowlist is port-wildcarded, so any page served from 127.0.0.1 can read
 * this cross-origin. Keep that in mind before adding a field here; it is the same
 * boundary `/api/diagnostics` sits behind, not a Tandem-UI-only one.
 *
 * A factory, not an inline closure, so the loopback gate can be exercised against a
 * genuine non-loopback request. The previous guard asserted on the handler's SOURCE
 * TEXT and could not fail: it sliced from the `if (isLoopback(...))` line to
 * `res.json(body)`, a window that contains the block's own closing brace, so hoisting
 * a field OUT of the gate still matched. See tests/server/health-route.test.ts.
 *
 * DIAGNOSTICS ONLY. `hasSession` describes the PULL path (an MCP transport completed
 * initialize); `push` describes the SSE fan-out. They are structurally disjoint —
 * which is exactly why a user can see "AI connected" while nothing they do reaches
 * Claude. Neither proves push reaches a model: `subscribers: 0` is a sound negative,
 * but any positive count includes an attached-but-inert channel shim. Do not build a
 * "push is live" indicator on this.
 *
 * `delivery` is the one field here that observes a model rather than a transport,
 * and it is still not that indicator. Two qualifications belong with it wherever
 * copy is built on it:
 *
 *  - **Flag off, the negative is sound for ONE model, not two.** While
 *    multi-session ownership is off (every release build), any session's poll
 *    clears the single process-global outstanding forward (unless that poll
 *    could not hand over an item the forward is waiting on — PR #2225 review),
 *    so a second busy session — two terminals, or an auto-launched child
 *    alongside a hand-launched one — pins `state` at `"polled"` while masking a
 *    first session that is wedged. `"awaiting-poll"` is trustworthy evidence;
 *    `"polled"` is not evidence of health. **Flag on** (#2358, the
 *    delivery-rounds PR), rounds are keyed by document and by message, so a
 *    session's poll closes only what it read or was handed, and an accepted
 *    reply closes its message's round; one session no longer masks another
 *    there. A key-less round (the Solo release wake, the switch-back wake) is
 *    still closed by any poll, and `sincePollMs` is any session's poll, so
 *    `"awaiting-poll"` beside a fresh `sincePollMs` is expected. Still one
 *    aggregate: it cannot say which session is overdue.
 *  - **A busy turn looks like a wedged one.** The supervisor coalesces wakes
 *    while a turn is in flight (latch window: ten minutes), so `waitingMs` can
 *    climb through a perfectly healthy session that is simply working. Copy keyed
 *    on it needs a threshold well past a plausible turn, not a few seconds.
 */
export function makeHealthHandler(deps: HealthHandlerDeps): Handler {
  return (req: Request, res: Response): void => {
    const body: Record<string, unknown> = {
      status: deps.isShuttingDown() ? "shutting-down" : "ok",
      version: deps.version,
      transport: "http",
      // Before a start ends a leftover Tandem, this is what tells it from any
      // other program that answers `/health` (`port-reclaim.ts`).
      app: HEALTH_APP_ID,
    };

    if (isLoopback(req.socket.remoteAddress)) {
      // Read `process.pid` directly rather than through a dep: there is exactly
      // one possible value for it in this process.
      body.pid = process.pid;
      const subscribers = deps.getSubscriberCount();
      body.hasSession = deps.hasSession();
      body.sessionCount = deps.sessionCount();
      body.push = {
        subscribers,
        ...deps.getPushLiveness(),
      };
      // Read once and shared, so `push.subscribers` and the join's re-evaluation
      // can never disagree within a single response — which is the exact
      // contradiction ("subscribers: 0" beside "awaiting-poll") this fixes.
      const now = Date.now();
      const delivery = applyAiRefusal(deps.getDeliveryState(subscribers, now), deps.aiRefused);
      // Flag on only (#2358 PR 3b-2e2): a dark server sends the object as is.
      let keyed = false;
      try {
        keyed = deps.deliveryRoundsKeyed?.() === true;
      } catch {
        keyed = false;
      }
      body.delivery = keyed
        ? { ...delivery, ...keyedDeliveryExtras(delivery, deps, now) }
        : delivery;
    }

    res.json(body);
  };
}
