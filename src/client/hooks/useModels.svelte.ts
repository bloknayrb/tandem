import { BYO_MODELS_ENABLED } from "../../shared/constants.js";
import { autoDefaultFor } from "../../shared/models/auto-default.js";
import {
  API_MODELS,
  ERROR_CODE_MODELS_BUSY,
  ERROR_CODE_MODELS_STALE,
  ERROR_CODE_OWN_WINDOW_ONLY,
  isLocalProvider,
  type ModelsGetResponse,
  type ModelsPostBody,
  type ModelsPostResponse,
  OWN_WINDOW_ONLY_MESSAGE,
} from "../../shared/models/contract.js";
import { endpointOrigin } from "../../shared/models/local-endpoint.js";
import { reconcileModelsToServerOnce } from "../actions/reconcile-models-registry.js";
import {
  deleteModelKey,
  KEY_DELETE_FAILED,
  saveLocalModelKey,
} from "../models/local-model-keys.js";
import { signalModelsWriteCommitted } from "../models/models-write-signal.js";
import { projectModelsFile } from "../models/project.js";
import { modelsWriteWasRefused, noteModelsWriteRefused } from "../models/write-refusal.js";
import type { AgentLabelSource } from "../utils/agentLabel.js";
import { API_BASE } from "../utils/fileUpload.js";
import { throwUnlessReadable } from "./useModelsWriteAccess.svelte.js";
import {
  loadSettings,
  type ModelRegistryEntry,
  VALID_MODEL_PROVIDERS,
} from "./useTandemSettings.js";

/**
 * Server-authoritative Models registry store (#1123 M2).
 *
 * Historically the registry lived in `TandemSettings.models` (localStorage); M1a
 * relocated the *resolver* to `models.json` but left the client reading/writing
 * localStorage. M2 collapses this to **one authority — the server**. This
 * module is that authority's client mirror: a module-level `$state` singleton
 * loaded from `GET /api/models`, written through on every CRUD op with
 * optimistic-then-reconcile against a content-hash ETag.
 *
 * **Three access shapes over ONE `$state`**:
 *  - reactive getters (`createModels()` facade) for Svelte consumers;
 *  - `getModelsSnapshot()` — a synchronous, subscription-free accessor for the
 *    non-Svelte ProseMirror decoration path (`annotation.ts`);
 *  - mutators, all optimistic-then-reconcile.
 *
 * **Dark guarantee (with `BYO_MODELS_ENABLED` false; on since 0.32).** `loadFromServer` is
 * flag-gated → a dark boot fetches nothing and `_models` stays `[]`. But the
 * agent LABEL must NOT read the empty store while dark: users who configured a
 * model under v0.13.x (before `BYO_MODELS_ENABLED` existed) carry it in
 * localStorage, and pre-M2 the label resolved from there. `agentLabelSource()`
 * therefore reads localStorage settings while dark (byte-identical to pre-M2) and
 * the store only when lit — that is the real dark invariant, NOT "store is empty
 * → Assistant" (which regressed the v0.13.x cohort's "GPT"/"Claude" byline to
 * "Assistant"). The localStorage→server *reconcile* runs un-gated (it does NOT
 * touch this store's `$state`); see `actions/reconcile-models-registry.ts`.
 *
 * Plaintext keys travel through `addModel`/`updateModel` as `plaintextApiKey` and
 * are saved by the server (`models/local-model-keys.ts`); only the opaque `apiKeyRef` is
 * persisted (server schema is `.strict()`; there is no client read path for the
 * plaintext).
 */
export interface ModelsState {
  readonly models: readonly ModelRegistryEntry[];
  readonly defaultModelId: string | null;
  /** Last write/load failure message, or null. Cleared on the next success or `clearError()`. */
  readonly saveError: string | null;
  /** True while a server load is in flight (drives the Settings tab loading state). */
  readonly loading: boolean;
  /**
   * True once a server load has succeeded in this page; never false again
   * (#1123, the first-run window waits for it). Never set while dark.
   */
  readonly loaded: boolean;
  /**
   * True when the last server load threw (network / non-OK / bad JSON). Lets the
   * Models & chat page render a "couldn't load — retry" state instead of asserting "No
   * models configured" over an empty `_models` that is empty only because the
   * load failed. Cleared on the next successful load.
   */
  readonly loadFailed: boolean;
  /**
   * Add a model. Returns the generated id when the write **committed**, or `null`
   * when it did not (rolled back / reconciled away) — so an imperative caller
   * (first-run picker, Settings save) can branch on success instead of reading the
   * shared reactive `saveError` after the await. The declarative tab banner
   * still surfaces `saveError` for fire-and-forget mutators.
   */
  addModel: (
    entry: Omit<ModelRegistryEntry, "id" | "apiKeyRef" | "_legacyApiKey">,
    plaintextApiKey?: string,
  ) => Promise<string | null>;
  /**
   * Update a model. Returns `true` when the write committed, `false` otherwise.
   * `plaintextApiKey`: a new key, `null` to remove the saved one, or absent to
   * keep it, which a change to another server's address does not (#2778).
   */
  updateModel: (
    id: string,
    patch: Partial<Omit<ModelRegistryEntry, "id" | "apiKeyRef" | "_legacyApiKey">>,
    plaintextApiKey?: string | null,
  ) => Promise<boolean>;
  deleteModel: (id: string) => Promise<void>;
  toggleEnabled: (id: string) => Promise<void>;
  /** Set (or clear) the default model. Returns `true` when the write committed. */
  setDefault: (id: string | null) => Promise<boolean>;
  /** Re-fetch the registry from the server (user-triggered after a 409 notice). Flag-gated. */
  reload: () => Promise<void>;
  /** Clear a sticky `saveError` without a write (called on modal-open / mutation-start). */
  clearError: () => void;
}

// --- Module-level singleton state -------------------------------------------

let _models = $state<ModelRegistryEntry[]>([]);
let _defaultModelId = $state<string | null>(null);
let _etag: string | null = null; // last-seen server ETag (not reactive — no UI reads it)
// The automatic-default marker (#1123, Default decisions DD1 to DD4 of
// 2026-11-18): the id the rule marked as the default in the CURRENT `apply`
// run, or null. Reset at the start of every `apply` run (the 409 re-run
// included) and on rollback; set only by the rule inside `writeThrough`.
// `postCurrent` sends it as `autoDefaultId` and decides nothing; the busy
// retry re-posts the current state, marker included, without re-running
// `apply`, so it is not consumed per POST. Also cleared
// whenever server state is adopted (`fetchAndApply`), so a load landing
// between a run and its POST cannot post a marker for state it replaced.
// `postCurrent`'s only caller is `writeThrough`, which is what keeps a marker
// from ever being posted by a write that did not set it. Not reactive — no UI
// reads it.
let _autoDefaultId: string | null = null;
let _saveError = $state<string | null>(null);
let _loading = $state(false);
// Distinct from `_saveError`: a load failure must not be confused with a
// write/rollback error. The Models & chat page keys its "couldn't load" state on this so
// its empty-state never asserts "No models configured" when the truth is the
// fetch failed. Single writer: `loadFromServer` (true on catch, false on success).
let _loadFailed = $state(false);
// Set true by the first successful `loadFromServer`, and only reset by the test
// seam: a later failed reload leaves it true (#1123, the first-run window).
let _loaded = $state(false);
let _loadInFlight: Promise<void> | null = null;

// Reconcile gate (R2-B): every mutator awaits this before its POST, so a CRUD
// write can never precede the localStorage→server reconcile at M4 (which would
// let the reconcile clobber a fresh edit). Settled by `initializeStore` when the
// reconcile COMPLETES — success, confirmed skip, OR failure alike — because the
// gate's only job is to keep a CRUD POST from racing an IN-FLIGHT reconcile POST;
// once reconcile has returned there is nothing left to race. Leaving it pending
// on failure would strand every mutator on this await forever (a permanent CRUD
// deadlock at M4). Whether to re-attempt the reconcile next boot is governed
// separately by the reconcile FLAG (per-session gate vs cross-boot flag).
let _resolveReconcile: (() => void) | null = null;
let _reconcileSettled: Promise<void> = new Promise<void>((resolve) => {
  _resolveReconcile = resolve;
});

/** Resolve the reconcile gate. Test seam + called once by `initializeStore`. */
export function _settleReconcile(): void {
  _resolveReconcile?.();
}

// --- Helpers ----------------------------------------------------------------

/** Opaque 128-bit URL-safe ref. Matches the server-side ref shape. */
function generateKeyRef(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function generateModelId(): string {
  return crypto.randomUUID();
}

/** Do two saved addresses name the same server? A key follows only that. */
function sameServer(a: string | undefined, b: string | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  const origin = endpointOrigin(a);
  return origin !== null && origin === endpointOrigin(b);
}

/**
 * Runtime guard against caller bugs. The error message MUST NOT include
 * `apiKey` / `endpoint` values from the patch —
 * `tests/client/use-models-no-key-leak.test.ts` pins this invariant.
 */
function assertValidPatch(patch: { provider?: unknown }): void {
  if (patch.provider !== undefined && !VALID_MODEL_PROVIDERS.includes(patch.provider as never)) {
    throw new Error(`Invalid model provider: ${String(patch.provider)}`);
  }
}

/** Delete a saved key, unless an entry still names it. */
async function dropKey(ref: string | undefined): Promise<void> {
  if (ref === undefined || _models.some((m) => m.apiKeyRef === ref)) return;
  if (!(await deleteModelKey(ref))) _saveError = KEY_DELETE_FAILED;
}

/**
 * The server distinguishes three write failures the client must NOT collapse
 * (contract §"HTTP error codes"):
 *   - `stale` (409 MODELS_STALE)  — our `ifMatch` lost a race; re-GET + reconcile;
 *   - `busy`  (429 MODELS_BUSY)   — a concurrent write held the single-flight;
 *                                   TRANSIENT, a re-POST clears it (do NOT reload);
 *   - `refused` (403 OWN_WINDOW_ONLY) — this page is not Tandem's own window
 *                                   (#2404). Terminal for the whole page: roll
 *                                   back, say why, and latch the shared
 *                                   "blocked" state so the Models & chat page stops
 *                                   offering what cannot be saved;
 *   - `failed` (400/500/network)  — terminal; roll back.
 * Folding `busy` into `failed` (the pre-review behavior) turned a retryable
 * two-window collision into silent data loss.
 */
type PostFailure = "stale" | "busy" | "refused" | "failed";
type PostOutcome = { ok: true; etag: string } | { ok: false; kind: PostFailure };

/** How many times to re-POST through a `busy` (single-flight) collision before giving up. */
const BUSY_RETRY_LIMIT = 3;
const BUSY_RETRY_DELAY_MS = 25;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** POST the current `$state` to the server with the last-seen ETag as `ifMatch`. */
async function postCurrent(): Promise<PostOutcome> {
  const body: ModelsPostBody = {
    file: projectModelsFile(_models, _defaultModelId),
    ifMatch: _etag ?? "",
    ...(_autoDefaultId !== null ? { autoDefaultId: _autoDefaultId } : {}),
  };
  const res = await fetch(`${API_BASE}${API_MODELS}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.ok) {
    const parsed = (await res.json()) as ModelsPostResponse;
    return { ok: true, etag: parsed.etag };
  }
  const parsed = (await res.json().catch(() => ({}))) as { code?: string };
  if (res.status === 409 && parsed.code === ERROR_CODE_MODELS_STALE) {
    return { ok: false, kind: "stale" };
  }
  if (res.status === 429 && parsed.code === ERROR_CODE_MODELS_BUSY) {
    return { ok: false, kind: "busy" };
  }
  if (res.status === 403 && parsed.code === ERROR_CODE_OWN_WINDOW_ONLY) {
    noteModelsWriteRefused();
    return { ok: false, kind: "refused" };
  }
  return { ok: false, kind: "failed" };
}

/**
 * `postCurrent` with a bounded retry through `busy` (429) collisions. A `busy`
 * means another writer holds the single-flight; the same body + `ifMatch` is
 * still valid, so a short backoff + re-POST wins once the other write clears —
 * no reload needed. Returns the final outcome (which may itself be `busy` if the
 * limit is exhausted, so the caller can surface a distinct "try again" message).
 */
async function postCurrentWithBusyRetry(): Promise<PostOutcome> {
  let outcome = await postCurrent();
  for (
    let attempt = 1;
    attempt < BUSY_RETRY_LIMIT && !outcome.ok && outcome.kind === "busy";
    attempt++
  ) {
    await delay(BUSY_RETRY_DELAY_MS);
    outcome = await postCurrent();
  }
  return outcome;
}

/**
 * The disposition of a write-through, returned so a caller (e.g. `addModel`) can
 * decide key cleanup from an authoritative signal instead of reconstructing
 * it from side effects:
 *   - `committed`   — the user's entry landed on the server (200);
 *   - `reconciled`  — a concurrent writer won; we adopted server state and the
 *                     user's entry did NOT land (persistent 409);
 *   - `rolledback`  — a non-409 failure; `$state` reverted to the pre-mutation snapshot;
 *   - `unknown`     — no readable answer came to the save, and re-reading the server
 *                     did not show it, so it may still land. A key the entry names
 *                     must be kept: the server forgets it at a later start if
 *                     nothing names it and at least one model is saved.
 */
type WriteOutcome = "committed" | "reconciled" | "rolledback" | "unknown";

/** Did the write certainly not land? Only then is its new key safe to delete. */
const didNotLand = (outcome: WriteOutcome): boolean =>
  outcome === "reconciled" || outcome === "rolledback";

// All mutations funnel through ONE module-level promise chain so overlapping
// `writeThrough` calls execute their full snapshot->apply->network->settle cycle
// STRICTLY one at a time (M2a PR-review round 5). Without this, a failing
// mutation's `rollback()` (or the stale-409 path's `fetchAndApply` adopt)
// unconditionally overwrites `_models`/`_defaultModelId` wholesale — if a SECOND
// mutation's `apply()` had landed in between (even one that already committed
// server-side), the overwrite silently discarded it. A reference-identity guard
// (only revert if nobody else touched `_models` since this call's own `apply()`)
// was considered and rejected: it would need mirroring at every state-overwriting
// site (`rollback`, both stale-path `fetchAndApply` calls, AND `commit()` itself,
// which assumes `_models` is untouched between `apply()` and its own return) to
// be airtight, and still leaves a false-negative when two concurrent mutations
// coincidentally produce the same `_defaultModelId`. Full serialization is
// simpler to verify correct and closes the whole bug class in one place.
// Trade-off: a mutation issued while a prior one is still network-pending no
// longer applies instantly — it queues behind the prior mutation's full
// round-trip. Acceptable for a Settings-style CRUD surface (discrete
// checkbox/save actions, never per-keystroke).
let _writeQueue: Promise<void> = Promise.resolve();

/**
 * Optimistic-then-reconcile server write-through, serialized against
 * overlapping mutations via `_writeQueue`. `apply` expresses the user's single
 * intent as an **absolute** (idempotent) mutation of the live `$state` — once
 * this call's turn in the queue arrives, `apply()` runs synchronously FIRST
 * (before any `await`; kills the controlled-input bounce for THIS call), then
 * the POST is gated on `_reconcileSettled`.
 *   200        → adopt the new etag, clear the error (`committed`);
 *   409 stale  → reload fresh server state, re-apply the intent once, re-POST; if
 *                that still fails → adopt the reconciled server state (never leave
 *                the optimistic mutation standing) + surface the error (`reconciled`);
 *   429 busy   → bounded re-POST in `postCurrentWithBusyRetry`; only if the limit
 *                is exhausted does it fall through to a rollback;
 *   400/500    → rollback to the pre-mutation snapshot + surface the error;
 *   no answer  → re-read the server and ask `landed`: `committed` if the save is
 *                there, else keep what the server holds (or the snapshot, if it
 *                can't be read) + surface the error (`unknown`).
 *
 * **The automatic default** (#1123, Label decision L6 of 2026-11-17, Default
 * decisions DD1 to DD4 of 2026-11-18). Unless `opts.setsDefault` (only
 * `setDefault`, which stays unconditional and never marks), each `apply` run —
 * the first and the 409 re-run on fresh server state alike — is followed, in
 * the same synchronous step, by the shared rule `autoDefaultFor`: when the
 * state the write produced has no default at all (null, or naming no entry)
 * and exactly one enabled local entry, that entry becomes the default and the
 * marker is set to it, so the default rides in this write's own POST, sent
 * marked as automatic. A default that names an entry (local, cloud or switched
 * off) is never changed. The rule never runs outside `apply`: deciding before
 * the queue turn would act on a state a 409 replaces.
 */
async function writeThrough(
  apply: () => void,
  opts: {
    /** Does `$state`, just re-read from the server, hold this write? */
    landed: () => boolean;
    /** This write adds a local-provider model (#1123 part B, R3.2). */
    addsLocal?: boolean;
    /** `setDefault`'s write: outside the automatic-default rule (CD-4). */
    setsDefault?: boolean;
  },
): Promise<WriteOutcome> {
  const applyRun = (): void => {
    _autoDefaultId = null;
    apply();
    if (opts.setsDefault === true) return;
    const marked = autoDefaultFor(_models, _defaultModelId);
    if (marked !== null) {
      _defaultModelId = marked;
      _autoDefaultId = marked;
    }
  };
  const runExclusive = async (): Promise<WriteOutcome> => {
    const snapshot = { models: _models, defaultModelId: _defaultModelId, etag: _etag };
    const commit = (etag: string): "committed" => {
      _etag = etag;
      _saveError = null;
      // Every committed write is a trigger to re-read who answers chat
      // (#1123 part B, R1.2); an add that takes the saved local models from
      // none to one also decides the first-local-model toast (R3). A fetch
      // continuation, never inside a reaction.
      signalModelsWriteCommitted({
        firstLocal:
          opts.addsLocal === true && !snapshot.models.some((m) => isLocalProvider(m.provider)),
      });
      return "committed";
    };
    const rollback = (message: string): "rolledback" => {
      _models = snapshot.models;
      _defaultModelId = snapshot.defaultModelId;
      _etag = snapshot.etag;
      _autoDefaultId = null;
      _saveError = message;
      return "rolledback";
    };
    // A save was sent and its answer never came. False while the 409 path re-reads.
    let unanswered = false;
    const post = async (): Promise<PostOutcome> => {
      unanswered = true;
      const outcome = await postCurrentWithBusyRetry();
      unanswered = false;
      return outcome;
    };
    applyRun(); // optimistic — synchronous, before any await, once this call's turn arrives
    await _reconcileSettled; // R2-B: never POST before reconcile settles
    try {
      const first = await post();
      if (first.ok) return commit(first.etag);
      if (first.kind === "stale") {
        await fetchAndApply(); // adopt fresh server state + etag (ungated — see below)
        applyRun(); // re-apply the user's single intent (and the rule) against fresh state
        const retry = await post();
        if (retry.ok) return commit(retry.etag);
        // Still stale/busy/failed after a reload+retry — adopt the reconciled
        // server state, don't diverge.
        await fetchAndApply();
        _saveError = "Model registry changed elsewhere; reloaded.";
        return "reconciled";
      }
      // `busy` (retries exhausted) is transient — tell the user to retry rather
      // than implying their change was rejected. `failed` is terminal.
      // `refused`: the plain reason, for the surfaces outside the Models & chat page
      // (the edit modal, the first-run picker); the tab shows its own notice
      // once and hides this banner.
      if (first.kind === "refused") return rollback(OWN_WINDOW_ONLY_MESSAGE);
      return rollback(
        first.kind === "busy"
          ? "Model registry is busy; please try again."
          : "Failed to save model changes.",
      );
    } catch (err) {
      // A thrown fetch/JSON error (network drop, unparseable body) — log the cause
      // (the generic `_saveError` string alone is undebuggable) and roll back.
      console.warn("[models] write-through failed", err);
      const undone = rollback("Failed to save model changes.");
      if (!unanswered) return undone;
      try {
        await fetchAndApply();
      } catch (reread) {
        console.warn("[models] could not re-read after a lost answer", reread);
        return "unknown";
      }
      return opts.landed() && _etag !== null ? commit(_etag) : "unknown";
    }
  };

  // Queue this call behind whatever is currently in flight. `_writeQueue` is
  // always rebuilt via a two-arg `.then` below, so it never itself rejects —
  // only `turn` (returned to the caller) can carry `runExclusive`'s outcome.
  const turn = _writeQueue.then(runExclusive);
  _writeQueue = turn.then(
    () => undefined,
    () => undefined,
  );
  return turn;
}

// --- Load -------------------------------------------------------------------

/**
 * Fetch `GET /api/models` and adopt the result into `$state` (models + default +
 * etag). The UNGATED core: it is only reached from `loadFromServer` (which adds
 * the flag gate) and from `writeThrough`'s 409-reload — and the latter only runs
 * inside a mutator, which is only reachable when the Models UI is mounted (flag
 * on). Throws on a non-OK response so callers can decide (loadFromServer swallows;
 * writeThrough rolls back).
 */
async function fetchAndApply(): Promise<void> {
  const res = await fetch(`${API_BASE}${API_MODELS}`, { method: "GET" });
  await throwUnlessReadable(res, API_MODELS);
  const { file, etag } = (await res.json()) as ModelsGetResponse;
  _autoDefaultId = null; // adopted server state: no run of ours marked it
  _models = file.models as ModelRegistryEntry[];
  _defaultModelId = file.defaultModelId;
  _etag = etag;
}

/**
 * Load the registry from the server at boot. Deduped via `_loadInFlight`.
 * `BYO_MODELS_ENABLED`-gated → a dark boot does zero fetch. Driven by
 * `initializeStore` (not an `$effect`/`onMount`). The `$state` writes land in a
 * promise microtask (no active reaction → not a `state_unsafe_mutation`).
 */
export function loadFromServer(): Promise<void> {
  if (!BYO_MODELS_ENABLED) return Promise.resolve();
  if (_loadInFlight) return _loadInFlight;
  _loading = true;
  _loadInFlight = (async () => {
    try {
      await fetchAndApply();
      _saveError = null;
      _loadFailed = false;
      _loaded = true;
    } catch (err) {
      // Log the actual cause (network drop / non-OK status / bad JSON) — the
      // user-facing string below collapses them all, and the sibling
      // `writeThrough` path logs the same way. `_loadInFlight` clears in
      // `finally` so a later load (or `reload()`) retries.
      console.warn("[models] load failed", err);
      _saveError = "Failed to load models from the server.";
      _loadFailed = true;
    } finally {
      _loading = false;
      _loadInFlight = null;
    }
  })();
  return _loadInFlight;
}

/**
 * User-triggered re-fetch (e.g. after a "changed elsewhere — reloaded" notice).
 * Clears the in-flight dedup so it always hits the server. Flag-gated via
 * `loadFromServer`, so it is a no-op while dark.
 */
export function reload(): Promise<void> {
  _loadInFlight = null;
  return loadFromServer();
}

/**
 * Boot orchestration (owns the reconcile→gate→load ordering in ONE place). Runs
 * the localStorage→server reconcile (un-gated — see the reconcile action),
 * settles the CRUD gate in a `finally` so it opens whenever reconcile COMPLETES
 * (any outcome, or even a throw) — never a permanent CRUD deadlock — then loads
 * the store (BYO-gated, no-op while dark). Fire-and-forget from `main.ts`.
 */
export async function initializeStore(): Promise<void> {
  try {
    await reconcileModelsToServerOnce();
  } finally {
    _settleReconcile();
  }
  await loadFromServer();
}

/**
 * Synchronous snapshot of the store `$state` for non-Svelte callers (the
 * ProseMirror decoration path in `annotation.ts`). Subscription-free read.
 */
export function getModelsSnapshot(): AgentLabelSource {
  return { models: _models, defaultModelId: _defaultModelId };
}

/**
 * The registry the agent LABEL resolves against. While dark the store is never
 * loaded, but v0.13.x users (before `BYO_MODELS_ENABLED` existed) may carry a
 * configured model in localStorage that pre-M2 drove the label — so read
 * localStorage settings while dark (byte-identical to pre-M2) and the
 * server-authoritative store only when lit. This is the load-bearing dark
 * invariant: an empty store must NOT blank a v0.13.x cohort's "GPT"/"Claude"
 * byline to "Assistant".
 *
 * The dark branch reads `loadSettings()` (a plain, NON-reactive localStorage
 * read), so a `$derived` over `agentLabelSource()` does not track settings
 * changes while dark — a deliberate reactivity downgrade from pre-M2. It is
 * unobservable ONLY because every Models edit surface is unmounted while dark
 * (nothing mutates `settings.models` in-session). If a future dark surface writes
 * `settings.models` live, the byline would go stale until remount — surface it
 * through a reactive read then, don't reintroduce a silent staleness.
 */
export function agentLabelSource(): AgentLabelSource {
  if (!BYO_MODELS_ENABLED) {
    const s = loadSettings();
    return { models: s.models, defaultModelId: s.defaultModelId };
  }
  return { models: _models, defaultModelId: _defaultModelId };
}

// --- Facade -----------------------------------------------------------------

export function createModels(): ModelsState {
  return {
    get models() {
      return _models;
    },
    get defaultModelId() {
      return _defaultModelId;
    },
    get saveError() {
      return _saveError;
    },
    get loading() {
      return _loading;
    },
    get loadFailed() {
      return _loadFailed;
    },
    get loaded() {
      return _loaded;
    },
    async addModel(entry, plaintextApiKey) {
      assertValidPatch(entry);
      // Already refused once from this page (#2404): do not store a secret for
      // a write that will be refused again.
      if (modelsWriteWasRefused()) {
        _saveError = OWN_WINDOW_ONLY_MESSAGE;
        return null;
      }
      const id = generateModelId();
      let apiKeyRef: string | undefined;
      if (plaintextApiKey && plaintextApiKey.length > 0) {
        // Secret-before-registry: mint + store the secret, then write the
        // registry. If the write does NOT commit, the ref is orphaned.
        apiKeyRef = generateKeyRef();
        await saveLocalModelKey(apiKeyRef, plaintextApiKey, entry.endpoint);
      }
      const next: ModelRegistryEntry = { ...entry, id, ...(apiKeyRef ? { apiKeyRef } : {}) };
      const outcome = await writeThrough(
        () => {
          _models = [..._models, next];
        },
        {
          landed: () => _models.some((m) => m.id === id),
          addsLocal: isLocalProvider(next.provider),
        },
      );
      // Terminal-only cleanup: on a rollback OR a reconcile-adopt the minted ref
      // backs nothing. Best-effort delete (never throws).
      if (apiKeyRef && didNotLand(outcome)) await deleteModelKey(apiKeyRef);
      // Return the id ONLY on commit so a branch-on-success caller (first-run
      // picker, Settings save) never proceeds with an id whose entry didn't land.
      return outcome === "committed" ? id : null;
    },
    async updateModel(id, patch, plaintextApiKey) {
      assertValidPatch(patch);
      const existing = _models.find((m) => m.id === id);
      if (!existing) return false;
      if (modelsWriteWasRefused()) {
        _saveError = OWN_WINDOW_ONLY_MESSAGE;
        return false;
      }
      let newRef: string | undefined;
      if (plaintextApiKey) {
        // Store the NEW secret but do NOT delete the old ref yet — a failed write
        // rolls the entry back to reference the old one, so deleting it eagerly
        // would strand the reverted entry against a missing secret.
        newRef = generateKeyRef();
        await saveLocalModelKey(newRef, plaintextApiKey, patch.endpoint ?? existing.endpoint);
      }
      // Set by every `apply` run: the 409 re-run may meet a different entry.
      let oldRef: string | undefined;
      let sentRef: string | undefined;
      const outcome = await writeThrough(
        () => {
          _models = _models.map((m) => {
            if (m.id !== id) return m;
            oldRef = m.apiKeyRef;
            const { apiKeyRef: _replaced, ...next } = { ...m, ...patch };
            const keep = plaintextApiKey === undefined && sameServer(m.endpoint, next.endpoint);
            sentRef = newRef ?? (keep ? oldRef : undefined);
            return sentRef === undefined ? next : { ...next, apiKeyRef: sentRef };
          });
        },
        {
          landed: () => {
            const saved = _models.find((m) => m.id === id);
            if (!saved) return false;
            // The key too: a save that removes one may change nothing else.
            return Object.entries({ ...patch, apiKeyRef: sentRef }).every(
              ([field, value]) =>
                JSON.stringify(saved[field as keyof ModelRegistryEntry]) === JSON.stringify(value),
            );
          },
        },
      );
      if (newRef && didNotLand(outcome)) {
        await deleteModelKey(newRef);
      } else if (outcome === "committed") {
        // The new ref is live only if the entry actually persisted REFERENCING it.
        // `committed` usually implies that — but a concurrent delete of `id`
        // (adopted on the stale-reload path) makes the retry POST an entry-less
        // registry that still 200s "committed", leaving `newRef` referenced by
        // nothing. `dropKey` deletes whichever of the two no entry names.
        await dropKey(oldRef);
        await dropKey(newRef);
      }
      // Report the commit even when a concurrent delete of `id` was adopted on
      // the stale-reload path: the write itself succeeded, so the caller closes the editor as "saved" — and the
      // reactive list, now missing the concurrently-deleted row, already tells the
      // honest story. Returning `false` here would reopen the editor with a
      // misleading "save failed" when nothing the user did failed.
      return outcome === "committed";
    },
    async deleteModel(id) {
      let ref: string | undefined;
      const outcome = await writeThrough(
        () => {
          ref = _models.find((m) => m.id === id)?.apiKeyRef;
          _models = _models.filter((m) => m.id !== id);
          if (_defaultModelId === id) _defaultModelId = null;
        },
        { landed: () => !_models.some((m) => m.id === id) },
      );
      // Only drop the secret once the delete actually committed; a rollback or a
      // reconcile-adopt may leave the entry (and its ref) still live.
      if (outcome === "committed") await dropKey(ref);
    },
    async toggleEnabled(id) {
      // Absolute (idempotent) intent: capture the target so a 409 re-apply after
      // reload flips to the same value, not relative to whatever the server held.
      const target = !_models.find((m) => m.id === id)?.enabled;
      await writeThrough(
        () => {
          _models = _models.map((m) => (m.id === id ? { ...m, enabled: target } : m));
        },
        { landed: () => _models.find((m) => m.id === id)?.enabled === target },
      );
    },
    async setDefault(id) {
      const outcome = await writeThrough(
        () => {
          _defaultModelId = id;
        },
        { landed: () => _defaultModelId === id, setsDefault: true },
      );
      return outcome === "committed";
    },
    reload,
    clearError() {
      _saveError = null;
    },
  };
}

/**
 * Test seam — reset the module singleton to a clean, pre-load state and rearm
 * the reconcile gate. Call in `beforeEach`.
 */
export function _resetModelsStoreForTests(): void {
  _models = [];
  _defaultModelId = null;
  _etag = null;
  _autoDefaultId = null;
  _saveError = null;
  _loading = false;
  _loadFailed = false;
  _loaded = false;
  _loadInFlight = null;
  // Reset the write queue too — a test that leaves a mock fetch permanently
  // pending would otherwise gate every subsequent test's writeThrough calls on
  // that never-resolving promise (module-level singleton state).
  _writeQueue = Promise.resolve();
  _reconcileSettled = new Promise<void>((resolve) => {
    _resolveReconcile = resolve;
  });
}
