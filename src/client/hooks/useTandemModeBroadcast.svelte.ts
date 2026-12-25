import * as Y from "yjs";
import { API_MODE_RELEASE } from "../../shared/api-paths.js";
import {
  TANDEM_MODE_DEFAULT,
  TANDEM_MODE_KEY,
  Y_MAP_DWELL_MS,
  Y_MAP_MODE,
  Y_MAP_MODE_LIVE,
  Y_MAP_USER_AWARENESS,
} from "../../shared/constants.js";
import { withBrowser } from "../../shared/origins.js";
import type { TandemMode } from "../../shared/types.js";
import { TandemModeSchema } from "../../shared/types.js";
import { logClientWarning } from "../utils/client-log.js";
import { API_BASE } from "../utils/fileUpload.js";
import { followReviewDirectEdits } from "./useReviewDirectEdits.svelte.js";

/** Delay before the single retry of a `MODE_NOT_TANDEM` 409 (#1769). */
const RELEASE_RETRY_MS = 250;

/**
 * WS-A2: on a Solo→Tandem flip, tell the server to RELEASE what was held —
 * clear the persisted held markers and wake the push monitor once. The held
 * items themselves reach Claude via the checkInbox / getAnnotations pull path
 * (which re-reads live mode), so this POST is a best-effort proactive nudge,
 * NOT the delivery mechanism: if it fails, the items still surface on Claude's
 * next inbox poll. The badge remains the honesty backstop (it clears from the
 * server's marker-clear, never from the mode flip alone).
 *
 * Since #1769 the route no longer WRITES the mode key — it verifies the room
 * already reads Tandem and answers 409 `MODE_NOT_TANDEM` otherwise. So this POST
 * is armed by `setTandemMode` and fired by the broadcast `$effect` once its
 * `Y_MAP_MODE` write has landed, and a `MODE_NOT_TANDEM` 409 gets ONE delayed retry
 * (250 ms) to cover the residual where the server-side apply of that CRDT frame
 * is still in flight. A second refusal is definitive-enough to log and stop: the
 * items stay held AND marked, and the next Solo→Tandem toggle releases them.
 * Any other non-ok status, or a thrown fetch, keeps the original single
 * immediate retry.
 *
 * `wake: false` (#1899) is the release for a Tandem this window ADOPTED from
 * another window rather than one its user chose: the server clears the markers
 * and neither wakes the monitor nor starts or wakes Tandem's Claude.
 *
 * Exported for `tests/client/tandem-mode-release-trigger`.
 */
export async function triggerSoloRelease(attempt = 0, wake = true): Promise<void> {
  try {
    const res = await fetch(`${API_BASE}${API_MODE_RELEASE}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: wake ? "{}" : JSON.stringify({ wake: false }),
    });
    if (res.ok) return;
    if (res.status === 409) {
      // Read the body defensively: a 409 from anything but this route (a proxy,
      // say) carries no `error` field and must not be retried as one.
      const body: unknown = await res.json().catch(() => null);
      if ((body as { error?: unknown } | null)?.error === "MODE_NOT_TANDEM") {
        if (attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, RELEASE_RETRY_MS));
          return triggerSoloRelease(1, wake);
        }
        // `logClientWarning`, never a bare `console.warn` (#1439) — two static
        // literals, pinned by `tests/client/client-log-callsites.test.ts`.
        logClientWarning("tandem-mode", "release-refused-room-not-tandem");
        return;
      }
    }
    if (attempt === 0) {
      console.warn(`[tandem] mode-release POST returned ${res.status}; retrying once`);
      return triggerSoloRelease(1, wake);
    }
  } catch (err) {
    if (attempt === 0) {
      console.warn("[tandem] mode-release POST failed; retrying once:", err);
      return triggerSoloRelease(1, wake);
    }
    console.warn("[tandem] mode-release POST failed after retry:", err);
  }
}

/**
 * WS-A2: the Solo→Tandem release fires ONLY on that exact transition. Edge-detect
 * so a tandem→tandem no-op, the initial set, or a tandem→solo flip (entering
 * Solo) never triggers a release. Pure so it can be unit-tested without the
 * rune-backed hook. Exported for `tests/client/tandem-mode-release-trigger`.
 */
export function shouldReleaseSolo(prev: TandemMode, next: TandemMode): boolean {
  return prev === "solo" && next === "tandem";
}

export interface TandemModeBroadcastState {
  readonly tandemMode: TandemMode;
  setTandemMode: (mode: TandemMode) => void;
}

/**
 * Svelte 5 port of `useTandemModeBroadcast`.
 *
 * Manages tandem mode state: persists to localStorage, and broadcasts both
 * `Y_MAP_MODE` and `Y_MAP_DWELL_MS` to the CTRL_ROOM Y.Map so the server
 * (and Claude) can see the current settings.
 *
 * Accepts getter functions for reactive inputs.
 */
export function createTandemModeBroadcast(
  getBootstrapYdoc: () => Y.Doc | null,
  getSelectionDwellMs: () => number,
  /**
   * True once the CTRL provider has completed its first authoritative sync
   * (`yjsSync.ctrlInitialSyncComplete`). Gates the broadcasts below — see #1621.
   *
   * REQUIRED, deliberately. A default of `() => true` would be the pre-#1621
   * behaviour exactly — broadcast into an unsynced doc, concurrent with the
   * incumbent, clientID coin flip — so an omitted argument would revert the fix
   * silently and typecheck. Review found that every spec in
   * `tests/client/tandem-mode-race.test.ts` stays green under that revert,
   * because they drive the hook through a fixture that passes its own getters.
   * Requiring it makes the revert a compile error instead. The remaining hole,
   * passing a `const` snapshot rather than a live getter, is pinned statically by
   * `tests/client/tandem-mode-wiring.test.ts`.
   */
  getCtrlSynced: () => boolean,
): TandemModeBroadcastState {
  let tandemMode = $state<TandemMode>(
    (() => {
      try {
        const saved = localStorage.getItem(TANDEM_MODE_KEY);
        const parsed = TandemModeSchema.safeParse(saved);
        if (parsed.success) return parsed.data;
      } catch (err) {
        console.warn(`[tandem] localStorage unavailable reading ${TANDEM_MODE_KEY}:`, err);
        return TANDEM_MODE_DEFAULT;
      }
      // #1623: the user's last mode IS the preference — there is no separate
      // configured default. Settings → Collaboration used to carry one, stored
      // and validated and migrated and read by nothing; rather than wire it up,
      // it was removed, because persisting the toggle already expresses the same
      // intent and two sources for one preference can disagree.
      return TANDEM_MODE_DEFAULT;
    })(),
  );

  /**
   * #1621: the mode this client last wrote into the room, or null if it has not
   * written to the current ctrl doc yet.
   *
   * A PLAIN variable, deliberately not `$state` — and the reason is narrower
   * than an earlier version of this comment claimed, in a way that matters to
   * anyone editing the observer.
   *
   * The hazard is real in general: Svelte bills a signal read to whatever
   * reaction is active, the Y.Map observer below runs synchronously inside the
   * broadcast effect's own `withBrowser` transaction, and a rune read there
   * would add itself to the BROADCAST effect's dependency set — which, since
   * that effect also writes it, is a self-invalidation. It was measured, on an
   * earlier design that mirrored the room value into a rune and read it on that
   * path: the broadcast re-ran on every remote change and re-stamped its own
   * value before anything else could see the arriving one.
   *
   * It is NOT reachable in the code as it now stands, and the guard ORDER is the
   * only thing keeping it that way. `if (transaction.local) return` bails before
   * the first read of `lastBroadcast`, so the local re-entrant path — the one
   * with an active reaction — never reads it; the remote path runs from the
   * provider's socket handler, where no reaction is active. Moving that read
   * above the `local` guard resurrects the measured behaviour. So a rune here
   * would buy nothing and add a signal, and a future reader must not "restore"
   * one on the grounds that the danger is hypothetical.
   *
   * Null also gates the detector: before this client has written, the room
   * legitimately holds the previous session's persisted mode (`restoreCtrlDoc`),
   * so comparing then would warn on every launch.
   */
  let lastBroadcast: TandemMode | null = null;

  /**
   * Armed on a Solo→Tandem change, consumed by the broadcast `$effect` once the
   * room holds `tandem`. `"user"` when this window's user toggled (the full
   * release), `"adopted"` when the window took Tandem from the room (#1899: the
   * quiet release, `wake: false` — see `changeMode`).
   *
   * A `tick()` deferral was here first, and it was wrong on a reachable path:
   * `tick()` guarantees Svelte has flushed, not that the effect WROTE. The
   * effect early-returns while the ctrl provider is unsynced (launch, and the
   * `authenticationFailed → scheduleRebuild → startBootstrap` path after a
   * server restart, which resets `ctrlInitialSyncComplete`), so the POST went
   * out against a room still reading the restored `solo`/`indeterminate`, both
   * attempts answered 409, and when sync finally landed the effect wrote
   * `tandem` with no release behind it — held markers, `Held` pills and the
   * StatusBar count stuck until the user cycled the toggle again. Firing from
   * the point that knows the write happened covers that window and subsumes the
   * `tick()` case, whose whole purpose was "after the effect".
   *
   * Plain `let`, not `$state`, for the same reason `lastBroadcast` is: it is
   * read and written only from non-reactive positions, and the effect body
   * issues a `fetch` rather than writing a rune, so no `state_unsafe_mutation`
   * exposure. A Tandem→Solo toggle before the write lands clears it.
   */
  let pendingRelease: "user" | "adopted" | null = null;

  /**
   * #1899: the user toggled before this window first wrote to the current ctrl
   * doc. Their click is newer than whatever the room holds, so the first-sync
   * adoption below is skipped and their choice is broadcast instead. Plain `let`
   * for the same reason as `lastBroadcast`.
   */
  let toggledBeforeWrite = false;

  // Persist tandem mode to localStorage
  $effect(() => {
    const mode = tandemMode;
    try {
      localStorage.setItem(TANDEM_MODE_KEY, mode);
    } catch (err) {
      console.warn(`[tandem] failed to persist ${TANDEM_MODE_KEY}:`, err);
    }
  });

  // Broadcast tandem mode to CTRL_ROOM Y.Map.
  //
  // #1621: GATED ON CTRL SYNC, and that gate is the fix. `bootstrapYdoc` is
  // published at provider construction, before any server state has arrived, so
  // writing on the bare non-null transition made this write CONCURRENT with
  // whatever the server already held. Yjs breaks a concurrent Y.Map tie by
  // highest clientID, not recency, and clientIDs are random per launch — so
  // every startup was a coin flip, silently, because nothing read the key back.
  // Writing after sync makes THIS LAUNCH'S write causally after the incumbent it
  // has already received, so it wins regardless of clientID. Measured both
  // orderings; see the tie-break spec. The server-side half of that ordering is
  // load-bearing and lives elsewhere: `restoreCtrlSession()` runs before
  // `startHocuspocus()` in `src/server/index.ts`, so the WS port is not bound
  // when the restore's blind `applyUpdate` lands and no client can have written
  // first.
  //
  // It does NOT close the class, and the comment used to imply it did. Four
  // concurrent cases remain, none of them regressions: the key absent entirely
  // (fresh install, or a lost ctrl session file — every writer then has a null
  // left origin); two already-synced clients toggling at once; `/api/mode/release`
  // landing BEFORE this client's own write (the route no longer writes the key —
  // #1769 — so it answers 409 `MODE_NOT_TANDEM` and `triggerSoloRelease` retries
  // once after 250 ms); and a toggle made during a network blip, since
  // `ctrlInitialSyncComplete` latches and is cleared only on doc replacement,
  // never on a plain disconnect. The read-back below is what makes those audible.
  //
  // Both getters are read UNCONDITIONALLY before the early return: Svelte 5
  // recomputes an effect's dependency set on every run, so a getter skipped by
  // an early return is not tracked and the effect would not re-run when the
  // flag flips.
  $effect(() => {
    const bootstrapYdoc = getBootstrapYdoc();
    const synced = getCtrlSynced();
    const mode = tandemMode;
    // Clearing here is what stops the detector comparing the NEW room's restored
    // value against a write that only happened on the previous generation's doc.
    //
    // The two halves are NOT interchangeable, though an earlier comment here said
    // so. `bootstrapCleanup` and `startBootstrap` run synchronously within one
    // call, so Svelte never observes the intermediate `(null, false)` state and
    // the effect flushes once against the final `(newDoc, false)` — where
    // `!bootstrapYdoc` is already false. So `!synced` is what covers a doc swap;
    // `!bootstrapYdoc` covers only pre-bootstrap and post-`destroy()`. A
    // doc-identity check was here too and was removed: no reachable scenario
    // could distinguish it, because `startBootstrap` sets
    // `ctrlInitialSyncComplete = false` before publishing the new doc and only an
    // async `provider.on("synced")` sets it true.
    if (!bootstrapYdoc || !synced) {
      lastBroadcast = null;
      return;
    }
    try {
      const awareness = bootstrapYdoc.getMap(Y_MAP_USER_AWARENESS);
      // #1899: on this window's FIRST write to the ctrl doc, a mode another live
      // window wrote during this server run wins over this window's stored one.
      // Without this the window that synced LAST (after a restart, typically a
      // stale background tab) imposed its localStorage on every other window.
      // `Y_MAP_MODE_LIVE` is what tells "live" from "restored": the server drops
      // it on restore (`src/server/mode-liveness.ts`). A restored or absent
      // value is still overwritten with our own, exactly as #1621 requires, and
      // so is a live one when this window's user toggled before the write.
      if (lastBroadcast === null && !toggledBeforeWrite) {
        const room = TandemModeSchema.safeParse(awareness.get(Y_MAP_MODE));
        if (awareness.get(Y_MAP_MODE_LIVE) === true && room.success && room.data !== mode) {
          logClientWarning("tandem-mode", "adopted-live-mode-on-sync");
          lastBroadcast = room.data;
          // Writes the rune this effect reads, so it re-runs at once and finds
          // the room already holding `mode`: no write, and the armed release fires.
          changeMode(room.data, "adopted");
          return;
        }
      }
      toggledBeforeWrite = false;
      // #1899: no write when the room already holds this value and has been
      // marked live — chiefly the run that follows an adoption. Echoing the
      // room's own value back is a fresh CRDT item, and if another window's user
      // toggles at that moment and the echo wins the clientID tie, that window
      // adopts it and the user's explicit click is reverted. Equal values need
      // no causal ordering, so #1621's write-after-sync rule loses nothing here.
      if (awareness.get(Y_MAP_MODE) !== mode || awareness.get(Y_MAP_MODE_LIVE) !== true) {
        withBrowser(bootstrapYdoc, () => {
          awareness.set(Y_MAP_MODE, mode);
          awareness.set(Y_MAP_MODE_LIVE, true);
        });
      }
      lastBroadcast = mode;
      // #1769: the release POST rides the write, not a timer. See `pendingRelease`.
      if (pendingRelease !== null && mode === "tandem") {
        const wake = pendingRelease === "user";
        pendingRelease = null;
        void triggerSoloRelease(0, wake);
      }
    } catch (err) {
      console.warn("[tandem] failed to broadcast tandem mode to Y.Map:", err);
    }
  });

  // #1621 part 2: read the key BACK; #1899: ADOPT what the room holds.
  //
  // The mode is one app-wide fact, but two windows on one machine (the Tauri
  // WebView and a browser tab) keep separate localStorage, so each broadcasts
  // its own stored mode on ctrl sync and the room holds whichever wrote last.
  // Warn-only (#1621) left the losing window showing a mode the server no
  // longer applied: a Solo window kept saying Solo while `hideFromAI` read
  // `tandem` and its held comments reached Claude. Bryan's #1899 decision is
  // Adopt — the disagreeing window takes the room's value, so two windows never
  // show different modes. The UI tells the truth about what Claude can see; it
  // does not try to veto another window, because re-asserting needs a retry /
  // give-up apparatus to converge (three review rounds on #1769).
  //
  // Adopting converges where re-asserting does not: every window ends on the
  // value Yjs resolved for the room, and the broadcast `$effect`'s echo of that
  // value equals every window's `lastBroadcast`, so it is not adopted again.
  //
  // Adopting Tandem from Solo arms the QUIET release (`wake: false`). Once the
  // room reads `tandem` the pull path already serves the held comments to
  // Claude's next poll; the quiet release only clears the `heldInSolo` markers,
  // without which the Held pills and the StatusBar count would claim comments
  // are held from a Claude that can read them. It does not wake the monitor or
  // start Tandem's Claude: pushing the held work to Claude is the user's own
  // toggle's job, never a side effect of another window. Adopting Solo arms
  // nothing (a Tandem→Solo flip never releases).
  //
  // Accepted residual: a toggle made while the connection is down is written
  // locally (`ctrlInitialSyncComplete` latches across a plain disconnect) and
  // merges concurrently with whatever another window wrote meanwhile. If the
  // other write wins the clientID tie, this window adopts it, and the user sees
  // their toggle flip back. The UI then shows what the server applies, which is
  // what #1899 asks for; before, the window kept showing the lost choice.
  //
  // The warning is still logged, with the same two literals: an adoption is a
  // mode change the user of THIS window did not make, which is what someone
  // reading Copy Diagnostics needs to see.
  //
  // `lastBroadcast` still gates it: until this window has written to the
  // current ctrl doc, the broadcast `$effect`'s first-sync rule decides instead
  // (adopt a live room value, overwrite a restored one).
  //
  // Writing the `tandemMode` rune here is safe for the reason the `local` guard
  // below documents: the remote path runs from the provider's socket handler,
  // where no reaction is active. The local, re-entrant path returns first.
  //
  // Registered on the Yjs observer rather than in an `$effect` over a mirrored
  // rune: the mirror is what coupled the two effects in the first place (see
  // `lastBroadcast`).
  $effect(() => {
    const bootstrapYdoc = getBootstrapYdoc();
    if (!bootstrapYdoc) return;
    const awareness = bootstrapYdoc.getMap(Y_MAP_USER_AWARENESS);
    const observer = (event: Y.YMapEvent<unknown>, transaction: Y.Transaction) => {
      // `local` is the discriminator, not an equality check on the value. Our
      // own `awareness.set` re-enters this observer synchronously inside the
      // broadcast effect's transaction with `local === true`; only an update the
      // provider applied from the wire can carry a competing writer's value.
      if (transaction.local) return;
      if (!event.keysChanged.has(Y_MAP_MODE)) return;
      if (lastBroadcast === null) return;
      const parsed = TandemModeSchema.safeParse(awareness.get(Y_MAP_MODE));
      if (!parsed.success || parsed.data === lastBroadcast) return;
      // `logClientWarning`, never a bare `console.warn` (#1439): the release
      // desktop build ships no devtools feature, so a console line there is
      // written to a sink nobody can read. This lands in Copy Diagnostics and
      // the prefilled bug report instead. The event is two static literals
      // rather than an interpolated pair because `scope`/`event` must be
      // literals — that is the privacy control, pinned by
      // `tests/client/client-log-callsites.test.ts`.
      if (parsed.data === "solo") {
        logClientWarning("tandem-mode", "room-holds-solo-not-ours");
      } else {
        logClientWarning("tandem-mode", "room-holds-tandem-not-ours");
      }
      // Recorded BEFORE the adoption's own echo-less re-run of the broadcast
      // `$effect`: until then `lastBroadcast` would still hold the old value, and
      // a second remote write restoring it would compare equal and be dropped,
      // leaving this window on the stale adopted value.
      lastBroadcast = parsed.data;
      changeMode(parsed.data, "adopted");
    };
    awareness.observe(observer);
    return () => {
      awareness.unobserve(observer);
    };
  });

  // Broadcast selection dwell time to CTRL_ROOM. Same race, same gate — this
  // write is concurrent in exactly the way the mode write was.
  //
  // Same race, but deliberately NO detector, which is a decision and not an
  // omission. Its source is a per-client settings slider, so two windows with
  // different values genuinely disagree forever with no resolution: a read-back
  // here would warn continuously and train everyone to ignore the diagnostics
  // buffer, which is the failure this file argues against elsewhere. The mode
  // key is different because both windows are claiming the same global fact.
  // `tests/shared/mode-writer-set.test.ts` pins this key's writer set too, while
  // the answer is still "one".
  $effect(() => {
    const bootstrapYdoc = getBootstrapYdoc();
    const synced = getCtrlSynced();
    const dwellMs = getSelectionDwellMs();
    if (!bootstrapYdoc || !synced) return;
    try {
      const awareness = bootstrapYdoc.getMap(Y_MAP_USER_AWARENESS);
      withBrowser(bootstrapYdoc, () => awareness.set(Y_MAP_DWELL_MS, dwellMs));
    } catch (err) {
      console.warn("[tandem] failed to broadcast dwell ms to Y.Map:", err);
    }
  });

  // The other choice the same room carries.
  followReviewDirectEdits(getBootstrapYdoc, getCtrlSynced);

  /**
   * The one place the mode changes: a user toggle (`setTandemMode`, source
   * `"user"`) and a #1899 adoption from the room (`"adopted"`), which arms the
   * quiet release instead of the full one.
   */
  function changeMode(mode: TandemMode, source: "user" | "adopted"): void {
    const prev = tandemMode;
    // A same-mode call changes nothing, and must not disarm a pending release.
    // `ModeToggle` passes the active mode when its current segment is clicked,
    // so clicking Tandem again while the ctrl provider is still unsynced used to
    // assign `shouldReleaseSolo("tandem", "tandem")` and cancel the release the
    // first click armed.
    if (mode === prev) return;
    tandemMode = mode;
    // WS-A2: leaving Solo releases everything held while in Solo.
    //
    // Armed here, fired by the broadcast `$effect` once the `Y_MAP_MODE`
    // write actually lands (#1769): the route now VERIFIES the room rather
    // than writing it, so a POST issued before that write — in this frame, or
    // past a `tick()` while the ctrl provider is still unsynced — takes the
    // 409 path and releases nothing. Assigned rather than or-ed, so a
    // Tandem→Solo toggle in the same unsynced window disarms it.
    pendingRelease = shouldReleaseSolo(prev, mode) ? source : null;
  }

  return {
    get tandemMode() {
      return tandemMode;
    },
    setTandemMode(mode: TandemMode) {
      // Only a click that CHANGES the mode is newer than the room. Re-clicking the
      // active segment does nothing visible, so it must not stop this window
      // adopting a live mode and write its stored one over every other window.
      if (mode === tandemMode) return;
      if (lastBroadcast === null) toggledBeforeWrite = true;
      changeMode(mode, "user");
    },
  };
}
