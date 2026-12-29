/**
 * The supervisor's default event subscriptions (the push it wakes a running Claude on, and the
 * gap and standby watches), and the helper that calls listeners safely.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import { type TandemEvent } from "../../../shared/events/types.js";
import { subscribe, unsubscribe, wasForwardedExternally } from "../../events/queue.js";
import { type SpawnRecord, type TeardownCause } from "../supervisor-types.js";

/** Exported for test only — the `"external"` argument below is the single line
 * standing between Solo mode and a leak, so it needs a test that exercises the
 * real queue rather than an injected fake. */
export function defaultSubscribeToEvents(cb: (event: TandemEvent) => void): () => void {
  subscribe(cb, "external");
  return () => unsubscribe(cb);
}
/**
 * The gap watch's subscription (#2181). `"internal"`, NOT `"external"`: the
 * watch only sets a flag in this process and delivers nothing to anyone, and
 * `getSubscriberCount() === 0` is the sound negative the wake advisory and
 * `/health` rely on. Counting the watch as a consumer would make that negative
 * lie whenever it is the only subscriber.
 *
 * An internal subscriber bypasses the fan-out's external skip, so the callback
 * reads the push's own bound verdict (`wasForwardedExternally`) — the Solo gate
 * and the licence refusal (#1521) together, decided once in `pushEvent`. The
 * watch therefore owes a wake for exactly the events the child's external
 * subscription would have received, and never re-decides either. User content
 * held in Solo (`isUserPrivacyHeld`) is dropped before any fan-out, so it never
 * arrives here at all. The production default; exported so a test can run it
 * against the real queue.
 */
export function defaultSubscribeDuringGap(cb: (event: TandemEvent) => void): () => void {
  const gated = (event: TandemEvent): void => {
    if (wasForwardedExternally(event)) cb(event);
  };
  subscribe(gated, "internal");
  return () => unsubscribe(gated);
}
/** Call each listener in its own try/catch (R2.5): a throwing subscriber
 *  cannot stop the others or reach the event loop. */
export function notifyEach<T extends unknown[]>(
  listeners: Iterable<(...args: T) => void>,
  what: string,
  ...args: T
): void {
  for (const listener of [...listeners]) {
    try {
      listener(...args);
    } catch (err) {
      // Name and message only: a subscriber's error could carry ownership
      // state into the log, which redacts only owner handles.
      const brief = err instanceof Error ? `${err.name}: ${err.message}` : typeof err;
      console.error(`[Launcher] A ${what} subscriber threw (ignored): ${brief}`);
    }
  }
}
/** Set a spawn's teardown cause; the first cause set wins (Ruling F). */
export function setCause(rec: SpawnRecord | null | undefined, cause: TeardownCause): void {
  if (rec && rec.cause === undefined) rec.cause = cause;
}
