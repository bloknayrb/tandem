import { isTauriRuntime } from "@client/tauri/runtime.js";

/**
 * Shared primitive consumed by `createUpdaterBanner` (Unit 8, PR #669) and
 * `createUpdateAvailable` (Unit 10, PR #675).
 *
 * Both hooks need to:
 *   1. Subscribe to the Tauri `tandem://update-available` event, and ask once for
 *      an update announced before this window listened.
 *   2. Track the latest reported version reactively.
 *   3. Read/write the same `tandem:updater-dismissed-v{version}` localStorage
 *      key so that "dismiss the banner" and "open settings to ack the dot" are
 *      cross-surface synced.
 *
 * Doing this twice meant two parallel `$effect`-based listeners, two copies of
 * the `unlistenRef`/`cancelled` boilerplate, and per-hook acknowledgement state
 * that could not see the other surface's mutation — dismissing the banner would
 * NOT clear the dot until the next mount.
 *
 * This module hoists the listener + ack state to a module singleton so both
 * consumers observe the same reactive `version` and the same `acknowledgedFor`
 * signal. A `subscribe()` ref-count keeps the underlying Tauri listener alive
 * exactly as long as at least one consumer is mounted.
 *
 * Svelte 5 guardrails:
 *   - `subscribe()` returns an unsubscribe fn captured into a `const` so
 *     consumers can call it from `$effect` cleanup without reading any `$state`
 *     (feedback_svelte_prop_in_effect_cleanup).
 *   - The async dynamic-import path uses a `cancelled` flag flipped on full
 *     teardown so a listener attached after the last unsubscribe is torn down
 *     immediately.
 */
export const UPDATE_AVAILABLE_EVENT = "tandem://update-available";

/** The shell keeps what it announced (`src-tauri/src/available_update.rs`). */
const GET_COMMAND = "get_available_update";

const DISMISS_KEY_PREFIX = "tandem:updater-dismissed-v";

function dismissKey(version: string): string {
  return `${DISMISS_KEY_PREFIX}${version}`;
}

/** Reads the persisted dismissal flag for `version`. localStorage may be
 * disabled (incognito, strict modes); failure returns `false` rather than
 * throwing. */
export function readDismissed(version: string): boolean {
  try {
    return window.localStorage.getItem(dismissKey(version)) === "1";
  } catch {
    return false;
  }
}

/** Writes the persisted dismissal flag for `version`. Silently no-ops if
 * localStorage is unavailable. */
export function writeDismissed(version: string): void {
  try {
    window.localStorage.setItem(dismissKey(version), "1");
  } catch {
    /* localStorage may be disabled (incognito, strict modes); silently skip */
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Module-singleton reactive state.
//
// `version` is the latest version reported by the updater event channel.
// `acknowledgedFor` tracks the version that has been ack'd in-memory this
// session (either via banner-dismiss or settings-open). Both consumer hooks
// expose getters that close over this state, so a mutation from either
// surface is observed by the other on the next reactive read.
// ──────────────────────────────────────────────────────────────────────────────
let version = $state<string | null>(null);
let acknowledgedFor = $state<string | null>(null);

let refCount: number = 0;
let unlisten: (() => void) | null = null;
let cancelled = false;
// In-flight token defeats a refcount-flap race: subscribe → unsubscribe →
// subscribe within one tick attaches two listeners concurrently, and without
// a token discriminator the first one to resolve `listen()` would win and
// `unlisten` would leak. Each async subscribe captures `++pending`; when
// `listen()` resolves the branch bails unless its token still equals the
// current `pending`. `__resetUpdaterChannelForTests` resets this counter to
// keep the module-singleton clean across tests.
let pending = 0;
// Counts the events, so that an answer asked for before one does not undo it.
let heard = 0;

function offer(next: string | null | undefined): void {
  if (!next) return;
  version = next;
  // A new version supersedes any previous in-memory ack. Persisted
  // per-version dismissals (localStorage) are still checked by the
  // consumer-side `showDot`/`showBanner` getters.
  if (acknowledgedFor !== next) acknowledgedFor = null;
}

/**
 * Asks the shell which update it knows of. Nothing takes the bar down: the update
 * has been withdrawn, or is not for this device. Never throws.
 */
export async function askForKnownUpdate(gone: () => boolean = () => false): Promise<void> {
  const before = heard;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const known = await invoke<string | null>(GET_COMMAND);
    if (gone() || heard !== before) return;
    if (known === null) version = null;
    else offer(known);
  } catch (err) {
    console.warn("[useUpdaterChannel] could not ask for a known update:", err);
  }
}

/** Reads `refCount` through a function indirection so TypeScript does not
 * narrow its value across the outer `=== 1` check in the closure below. */
function getRefCount(): number {
  return refCount;
}

/** Returns the latest version reported by the updater, or `null` if none. */
export function getAvailableVersion(): string | null {
  return version;
}

/** Returns the in-memory ack signal — the version that has been ack'd this
 * session, or `null`. */
export function getAcknowledgedFor(): string | null {
  return acknowledgedFor;
}

/**
 * Marks `v` as acknowledged in-memory AND persists the dismissal flag so the
 * ack survives a reload. Called from the banner's dismiss and from
 * settings-open. Both consumer hooks observe the in-memory `acknowledgedFor`
 * reactively so the cross-surface sync is live, not just on next mount.
 */
export function acknowledgeVersion(v: string | null): void {
  if (!v) return;
  writeDismissed(v);
  acknowledgedFor = v;
}

/**
 * Subscribes to the Tauri updater event channel. Reference-counted: the first
 * subscribe attaches the listener, the last unsubscribe detaches it.
 *
 * Returns an unsubscribe function. Call from `$effect` cleanup; never throws.
 *
 * Outside Tauri, no listener is attached but the ref-count is still tracked
 * so the return type is consistent.
 */
export function subscribeToUpdaterChannel(): () => void {
  refCount += 1;
  if (refCount === 1 && isTauriRuntime()) {
    cancelled = false;
    const myToken = ++pending;
    // A later subscribe superseded us, full teardown cancelled us, or the
    // ref-count dropped to 0 via test reset. Read through `getRefCount()` to
    // defeat TS narrowing of `refCount` from the outer `=== 1` check.
    const gone = () => cancelled || myToken !== pending || getRefCount() === 0;
    (async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        if (gone()) return;
        const off = await listen<{ version: string }>(UPDATE_AVAILABLE_EVENT, (event) => {
          heard += 1;
          offer(event.payload?.version);
        });
        // Re-check after listen() resolves: a later subscribe may have
        // superseded us, or an unsubscribe may have cancelled us. Tear down
        // immediately to avoid leaking a listener.
        if (gone()) {
          off();
          return;
        }
        unlisten = off;
      } catch (err) {
        console.warn("[useUpdaterChannel] listen() failed:", err);
      }
      // After the listener, not beside it: an update found between the two
      // would be missed by both. Also when it failed, as this is then all there is.
      await askForKnownUpdate(gone);
    })();
  }
  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    refCount = Math.max(0, refCount - 1);
    if (refCount === 0) {
      cancelled = true;
      const off = unlisten;
      unlisten = null;
      if (off) {
        try {
          off();
        } catch (err) {
          console.warn("[useUpdaterChannel] unlisten threw:", err);
        }
      }
    }
  };
}

/**
 * Test-only reset. Clears the singleton state so tests can simulate a fresh
 * process. Not exported from the public surface of either consumer hook.
 */
export function __resetUpdaterChannelForTests(): void {
  version = null;
  acknowledgedFor = null;
  refCount = 0;
  cancelled = true;
  // Also reset the in-flight token; otherwise an in-progress async
  // subscribe from a prior test could outlive the reset and bypass the
  // refCount===0 guard via a stale token comparison.
  pending = 0;
  const off = unlisten;
  unlisten = null;
  if (off) {
    try {
      off();
    } catch {
      /* swallow */
    }
  }
}

/**
 * Test-only introspection. Returns whether a persistent listener is
 * currently attached (i.e. the singleton holds an `unlisten` fn).
 */
export function __hasActiveListenerForTests(): boolean {
  return unlisten !== null;
}
