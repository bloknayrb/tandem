import type * as Y from "yjs";
import {
  CTRL_ROOM,
  TANDEM_MODE_DEFAULT,
  Y_MAP_MODE,
  Y_MAP_USER_AWARENESS,
} from "../shared/constants.js";
import { isHeldInSoloMarker } from "../shared/sanitize.js";
import { TandemModeSchema } from "../shared/types.js";
import { getOrCreateDocument } from "./yjs/provider.js";

/**
 * WS-A2 Solo defer-and-release. This module is the SINGLE server-authoritative
 * source of "what mode are we in, and should the AI see this record?" — the
 * privacy hold is enforced by reading live mode here at each of the four
 * delivery surfaces, NOT by trusting a client-set flag.
 *
 * IMPORTANT: this file must NOT import `local-model/collaborator.ts` (the gated
 * sole importer of the local-model engine). The canonical mode read used to
 * live there (`readMode`); it is lifted here so the event path can read mode
 * without dragging the BYO-models coupling across the whole codebase.
 *
 * The read is a synchronous cross-doc Y.Map access of CTRL_ROOM — swap-proof
 * (each call re-fetches the doc via `getOrCreateDocument`, never closing over a
 * swapped-out CTRL_ROOM), and safe to call from inside another doc's
 * transaction (it is a read, never a write).
 */

/** The mode as stored, distinguishing genuine absence ("indeterminate") from
 * a present value. Absence happens on a first run before an editor window
 * syncs, after a crash before the CTRL_ROOM session was first saved, and when
 * that session was lost/corrupt on restart — the fail-CLOSED case (WS-A2): we
 * must NOT default an indeterminate mode to "tandem" and surface
 * previously-held items. A present-but-garbage value still collapses to the
 * default ("tandem"). */
export type ModeState = "solo" | "tandem" | "indeterminate";

/** Hoisted so the per-call `.catch(...)` wrapper isn't re-allocated on every
 * `readModeState()` — this is the shared read on the `pushEvent` fan-out gate. */
const MODE_PARSER = TandemModeSchema.catch(TANDEM_MODE_DEFAULT);

/** Three-state live mode read used for HIDE enforcement. Only genuine absence
 * of the mode key is "indeterminate"; a malformed value uses the schema's
 * `.catch` default. */
export function readModeState(): ModeState {
  const ctrlDoc = getOrCreateDocument(CTRL_ROOM);
  const awareness = ctrlDoc.getMap(Y_MAP_USER_AWARENESS);
  const raw = awareness.get(Y_MAP_MODE);
  if (raw === undefined) return "indeterminate";
  return MODE_PARSER.parse(raw);
}

/** Collapse the three-state enforcement mode to the two-state USER-FACING value:
 * indeterminate reports as the default. The single home for this collapse rule,
 * shared by `readLiveMode` and any surface that already holds a `ModeState` and
 * only needs the reported value (e.g. `checkInbox.mode`). */
export function reportedMode(state: ModeState): "solo" | "tandem" {
  return state === "indeterminate" ? TANDEM_MODE_DEFAULT : state;
}

/** Two-state read for the USER-FACING reported mode (e.g. `checkInbox.mode`,
 * `/api/mode`, and the collaborator's own gate). Behaviourally identical to the
 * pre-WS-A2 `readMode()`: indeterminate collapses to the default. Enforcement
 * paths use `readModeState()`; only what we *report* uses this. */
export function readLiveMode(): "solo" | "tandem" {
  return reportedMode(readModeState());
}

/**
 * The Solo-hold predicate for the PULL surfaces: `tandem_getAnnotations`,
 * `tandem_checkInbox`, and `tandem_exportAnnotations` (annotations and replies
 * each). Push does NOT use this — `events/queue.ts` holds with its own,
 * deliberately narrower `isUserPrivacyHeld`. Enumerated rather than counted: an
 * earlier version claimed "all four delivery surfaces", and that unearned
 * completeness is what let the export bypass read as intentional for a release.
 * Carries ONLY the Solo-hold — ADR-027 note/reply privacy stays in the existing
 * per-surface type gates (comment-only at the push/checkInbox surfaces,
 * `channelVisibleReplies` for replies), which must not be folded in here.
 *
 * - solo: hide every user-authored record (server-authoritative — independent
 *   of the client `heldInSolo` marker, so a promotion or a creation-race can't
 *   leak).
 * - indeterminate (restart, mode lost): fail CLOSED — hide exactly the records
 *   that carry the persisted `heldInSolo` marker, so previously-held items stay
 *   held until an explicit release, while everything else surfaces normally.
 *   "Carry" means any value but literally `false` or absent
 *   (`isHeldInSoloMarker`, #2481): replies reach here unsanitized, so a marker
 *   stored as `"true"`, `1` or `null` must hold, not fall through to visible.
 * - tandem: hide nothing.
 */
export function hideFromAI(
  record: { author: string; heldInSolo?: unknown },
  modeState: ModeState,
): boolean {
  if (modeState === "solo") return record.author === "user";
  if (modeState === "indeterminate") return isHeldInSoloMarker(record.heldInSolo);
  return false;
}

// ---------------------------------------------------------------------------
// Mode provenance (#1733)
// ---------------------------------------------------------------------------

/**
 * Who last wrote the mode key, and what the key read at that moment.
 *
 * The client-side detector (`useTandemModeBroadcast.svelte.ts`) compares the
 * room against its own last broadcast, so it sees only disagreements THIS client
 * is party to and can never say who wrote the other value. The server can: every
 * client write reaches CTRL_ROOM through Hocuspocus, which applies it with the
 * `Connection` as transaction origin (a `{ socketId: string }`-shaped object,
 * `socketId` being a `uuid.v4()`); server-side writes carry one of
 * `shared/origins.ts`'s tag strings; the ctrl-session restore applies with no
 * origin at all.
 *
 * `connection` is an opaque per-connection tag Tandem keys nothing on — never
 * the socket, the request or any header.
 *
 * IMPORTANT: this names the last TRANSACTION that TOUCHED the key, which is not
 * necessarily the writer of the value `mode` reports. Under a lost concurrent
 * tie (#1621) the LOSING write still puts `Y_MAP_MODE` in `keysChanged`, so
 * `connection` can name one writer while `mode` carries another's value.
 * Recording `value` is what lets a reader see the two diverge — compare it
 * against the `mode` reported beside it.
 */
export type ModeProvenance = (
  | { source: "client"; connection: string }
  | { source: "server"; origin: string }
  | { source: "restore" | "unknown" }
) & { at: number; value: ModeState };

let lastModeWrite: ModeProvenance | null = null;

/**
 * How many times the mode key has been seen changing to anything but exactly
 * `"tandem"` (#1123). In memory only. A local-model run captures it at its
 * start and compares it on every tool call, so a run started in Tandem mode
 * cannot comment or suggest once the mode has left Tandem — even when it is
 * back in Tandem before the run's next tool call. Nothing reads it with
 * `BYO_MODELS_ENABLED` false (local models are on since 0.32).
 */
let leftTandem = 0;
/** What the mode last left Tandem FOR, so a refusal can name it. */
let lastLeftTo: "solo" | "indeterminate" = "solo";

/** See {@link leftTandem}. */
export function leftTandemEpoch(): number {
  return leftTandem;
}

/** The state the mode most recently left Tandem for. In memory only. */
export function lastLeftTandemTo(): "solo" | "indeterminate" {
  return lastLeftTo;
}

/** The last observed write of the mode key, or `null` if none has been seen. */
export function readModeProvenance(): ModeProvenance | null {
  return lastModeWrite;
}

/** Test-only reset — module state with no reset makes every "is null" row
 * depend on suite order. */
export function _resetModeProvenanceForTests(): void {
  lastModeWrite = null;
}

/**
 * Observe the ctrl doc's awareness map and record who last touched the mode key.
 * Returns the unobserve cleanup; the cleanup deliberately does NOT reset
 * `lastModeWrite` — a doc swap must not erase what the pre-swap session saw.
 *
 * At install, a key that is ALREADY present with nothing recorded yet is
 * attributed to `restore`: `restoreCtrlSession` runs before
 * `attachCtrlObservers`, so its replayed write is never observed. The
 * `lastModeWrite === null` conjunct is load-bearing — the production doc swap
 * copies the old doc's state, so the key IS present when `reattachCtrlObservers`
 * re-installs, and without it a live `client` record is relabelled `restore`
 * mid-session.
 */
export function installModeProvenanceObserver(ctrlDoc: Y.Doc): () => void {
  const awareness = ctrlDoc.getMap(Y_MAP_USER_AWARENESS);

  if (lastModeWrite === null && awareness.get(Y_MAP_MODE) !== undefined) {
    lastModeWrite = { source: "restore", at: Date.now(), value: readModeState() };
  }

  const onChange = (event: Y.YMapEvent<unknown>, txn: Y.Transaction): void => {
    if (!event.keysChanged.has(Y_MAP_MODE)) return;
    const at = Date.now();
    const value = readModeState();
    if (value !== "tandem") {
      leftTandem += 1;
      lastLeftTo = value;
    }
    const origin: unknown = txn.origin;
    // The Hocuspocus `Connection` shape. `DirectConnection` is never opened by
    // Tandem, so a `socketId` here is always a real client socket.
    if (
      typeof origin === "object" &&
      origin !== null &&
      typeof (origin as { socketId?: unknown }).socketId === "string"
    ) {
      lastModeWrite = {
        source: "client",
        connection: (origin as { socketId: string }).socketId.slice(0, 8),
        at,
        value,
      };
    } else if (typeof origin === "string") {
      lastModeWrite = { source: "server", origin, at, value };
    } else {
      lastModeWrite = { source: "unknown", at, value };
    }
  };

  awareness.observe(onChange);
  return () => awareness.unobserve(onChange);
}

/**
 * Report the mode to `note` at install and at every change of the mode key
 * (#2358, the restart question; ADR-054's mode-unknown observer amendment).
 * Only reads; what to do with it is `note`'s (`noteModeObserved` in
 * `sessions/ownership.ts`, which does nothing while ownership is off, so this
 * module stays free of the ownership flag). `events/queue.ts`'s
 * `attachCtrlObservers` installs it beside the provenance observer, so the
 * Hocuspocus doc swap re-installs it; the report at install is what arms it at
 * boot and what carries a mode the swap copied in. Returns the unobserve
 * cleanup.
 */
export function installModeKnownObserver(
  ctrlDoc: Y.Doc,
  note: (state: ModeState) => void,
): () => void {
  const awareness = ctrlDoc.getMap(Y_MAP_USER_AWARENESS);
  note(readModeState());
  const onChange = (event: Y.YMapEvent<unknown>): void => {
    if (event.keysChanged.has(Y_MAP_MODE)) note(readModeState());
  };
  awareness.observe(onChange);
  return () => awareness.unobserve(onChange);
}
