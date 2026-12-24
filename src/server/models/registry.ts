/**
 * Process-singleton wrapper over the Models store (#1123 M1a).
 *
 * Owns (a) the single `ModelStore` instance, (b) an in-memory cache of the
 * parsed `models.json`, and (c) the read/prime/persist surface the rest of the
 * server uses. The local-model resolver (`config-source.ts`) reads the cache
 * SYNCHRONOUSLY — the collaborator's `resolveConfig` seam is `() => … | null`,
 * so the cache must already be warm.
 *
 * **Boot cache-warm is mandatory (architecture review Finding 1).** The
 * collaborator resolves config from this cache on every chat event; with a
 * write-only-primed cache, a fresh run with a valid `models.json` on disk would
 * read a cold empty cache and resolve nothing until the next write — defeating
 * the "resolve without a browser session" premise. `primeModelStoreCache()`
 * MUST be awaited before
 * `startLocalModelCollaborator()` in `src/server/index.ts`. `read()` never
 * throws (see store.ts), and priming swallows anything else → empty cache.
 */

import { createHash } from "node:crypto";

import type { ModelsFile } from "../../shared/models/contract.js";
import { resolveAppDataDir } from "../platform.js";
import { __resetModelKeysForTests, pruneModelKeys } from "./model-keys.js";
import type { ModelsWriteSource } from "./own-window.js";
import { emptyModelsFile } from "./schema.js";
import { createModelStore, type ModelStore, serializeModelsFile } from "./store.js";

let store: ModelStore | null = null;
let cache: ModelsFile = emptyModelsFile();

/**
 * How a replacement of the cached registry came about (#2404).
 *  - `own-window`: `POST /api/models` from Tandem's own window — the user's
 *    own change;
 *  - `allowance`: the same route through the development allowance;
 *  - `prime`: the boot read;
 *  - `unspecified`: a direct `persistModelsFile` call that said nothing (tests).
 * Only `own-window` is treated as the user's own change; everything else is
 * announced.
 */
export type ModelsChangeSource = ModelsWriteSource | "prime" | "unspecified";

export interface ModelsWriteMeta {
  source: ModelsChangeSource;
  /** The client's one-time localStorage→server reconcile. */
  reconcile: boolean;
  /**
   * The envelope's `autoDefaultId`, when it was a string: sent by the Models
   * store when its automatic-default rule marked the default in this write.
   * Carried only so a change listener can compare it with `before` and
   * `after` (`autoDefaultHonoured` in the local-model collaborator); it only
   * narrows what counts as the user's choice. Never stored, logged or echoed.
   * Absent on every other write.
   */
  autoDefaultId?: string;
}

/** What a change listener is told: the file before and after, and how. */
export interface ModelsFileChange extends ModelsWriteMeta {
  before: ModelsFile;
  after: ModelsFile;
}

type ModelsChangedListener = (change: ModelsFileChange) => void;
const changeListeners = new Set<ModelsChangedListener>();

/**
 * Be told after every replacement of the cached registry (a boot prime or a
 * successful write). The local-model collaborator uses it to forget which
 * broken state it last told the user about, so a model that is fixed and then
 * broken again is reported again even if no chat arrived in between. Nothing
 * subscribes while `BYO_MODELS_ENABLED` is false. Returns the unsubscribe.
 */
export function onModelsFileChanged(cb: ModelsChangedListener): () => void {
  changeListeners.add(cb);
  return () => {
    changeListeners.delete(cb);
  };
}

function setCache(next: ModelsFile, meta: ModelsWriteMeta): void {
  const change: ModelsFileChange = { ...meta, before: cache, after: next };
  cache = next;
  // Isolated: a throwing listener must not turn a write that already reached
  // the disk and the cache into a failed `POST /api/models`.
  for (const cb of changeListeners) {
    try {
      cb(change);
    } catch (err) {
      console.error("[tandem] model-registry change listener threw:", err);
    }
  }
}

const PRIME: ModelsWriteMeta = { source: "prime", reconcile: false };
const UNSPECIFIED: ModelsWriteMeta = { source: "unspecified", reconcile: false };

function getStore(): ModelStore {
  if (!store) store = createModelStore(resolveAppDataDir());
  return store;
}

/**
 * Warm the cache from disk. Awaited at boot before the collaborator starts.
 * Never throws — any failure leaves the cache empty (loop inert). `readOnly`:
 * another Tandem may be saving a key right now, so unused keys are left to it.
 * That is so for a server without the store lock, and for every stdio server:
 * only an HTTP server saves keys, and one can run without the lock.
 */
export async function primeModelStoreCache(readOnly = false, transport = "http"): Promise<void> {
  try {
    setCache(await getStore().read(), PRIME);
    if (!readOnly && transport === "http") await pruneUnusedModelKeys();
  } catch (err) {
    // read() is contractually non-throwing, so reaching here means a genuine
    // failure (e.g. createModelStore rejecting a bad appData path). Log it —
    // the boot-site catch in index.ts only sees dynamic-import failures, so
    // swallowing silently here would leave the empty cache unexplained.
    console.error(
      `[tandem] Failed to prime model-registry cache (${
        err instanceof Error ? err.message : String(err)
      }); using an empty registry.`,
    );
    setCache(emptyModelsFile(), PRIME);
  }
}

/**
 * Forget saved API keys no entry names (a save cut short between storing the
 * key and saving its model). Boot only, after the prime and before the server
 * listens, so it cannot race a save. Housekeeping, so it never throws. An empty
 * registry prunes nothing: that is also what an unreadable `models.json` looks
 * like, and its keys may be wanted once the file is repaired.
 */
async function pruneUnusedModelKeys(): Promise<void> {
  if (cache.models.length === 0) return;
  const used = new Set(cache.models.map((m) => m.apiKeyRef));
  await pruneModelKeys((ref) => used.has(ref)).catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException | null)?.code ?? "unknown error";
    console.error(`[tandem] Could not remove unused API keys for local models (${code}).`);
  });
}

/** Synchronous read of the last-primed registry. Used by the resolver. */
export function getCachedModelsFile(): ModelsFile {
  return cache;
}

/**
 * Content-hash of an arbitrary registry file — SHA-256 over its canonical
 * serialized bytes. The shared ETag primitive: `getModelsEtag()` hashes the full
 * cache (the POST If-Match precondition + the loopback GET), while the LAN GET
 * hashes the *scrubbed* file it actually returns (so the etag can't leak that a
 * hidden field — `endpoint`/`apiKeyRef` — changed; #1123 M2 security review Q5).
 */
export function hashModelsFile(file: ModelsFile): string {
  return createHash("sha256").update(serializeModelsFile(file)).digest("hex");
}

/**
 * Content-hash ETag of the cached registry (#1123 M2) — SHA-256 over the exact
 * canonical bytes the store writes to disk. Serves `GET /api/models` (loopback)
 * and the `POST /api/models` optimistic-concurrency precondition (If-Match), so a
 * stale writer is rejected with 409 instead of clobbering. Deliberately NOT a
 * persisted `revision` field: a schema bump would make an older binary
 * back-up-and-empty a newer file (a one-way downgrade cliff); a hash needs no
 * schema change. Derived from the cache, which equals the last-written bytes.
 */
export function getModelsEtag(): string {
  return hashModelsFile(cache);
}

/**
 * Persist a whole registry file and keep the cache coherent. Caches the
 * Zod-CANONICAL form the store returns (not the caller's object) so the ETag is
 * stable across a write→read cycle (see `store.serializeModelsFile`).
 *
 * Its only production caller is `persistModelsFileIfMatch`, under the write
 * guard, after the `ifMatch` compare. That is what makes a listener's
 * `change.before` the very registry the writer's etag named, which the
 * automatic-default check (`autoDefaultHonoured`) relies on; a second caller
 * would break that. Pinned in `tests/server/models/own-window-notices.test.ts`.
 */
export async function persistModelsFile(
  file: ModelsFile,
  meta: ModelsWriteMeta = UNSPECIFIED,
): Promise<void> {
  setCache(await getStore().write(file), meta);
}

/** Result of an optimistic-concurrency write. */
export type IfMatchWriteResult =
  | { ok: true; etag: string }
  | { ok: false; reason: "stale"; currentEtag: string }
  | { ok: false; reason: "busy" };

// Single-flight guard. Node is single-threaded, but `persistModelsFile` awaits,
// so two POSTs could both pass the synchronous etag compare before either write
// resolves and the second clobbers the first (the TOCTOU the concurrency guard
// exists to prevent). This boolean serializes compare+write; a concurrent
// second writer is told "busy" (→ 429, retry) rather than racing.
let writeInFlight = false;

/**
 * Optimistic-concurrency write (#1123 M2). Rejects a stale writer (`ifMatch`
 * ≠ current ETag) with `{stale}` so the client re-GETs and reconciles instead
 * of clobbering. The client always GETs first, so it always holds an ETag (even
 * of the empty baseline) — there is no null/force path. The server owns the
 * token: it derives the new ETag from the freshly written bytes; the client
 * never supplies a value to persist.
 */
export async function persistModelsFileIfMatch(
  file: ModelsFile,
  ifMatch: string,
  // Required: the route is the only production caller, and how the write got
  // in decides whether it is announced (#2404). No default to fall into.
  meta: ModelsWriteMeta,
): Promise<IfMatchWriteResult> {
  if (writeInFlight) return { ok: false, reason: "busy" };
  writeInFlight = true;
  try {
    const current = getModelsEtag();
    if (ifMatch !== current) return { ok: false, reason: "stale", currentEtag: current };
    await persistModelsFile(file, meta);
    return { ok: true, etag: getModelsEtag() };
  } finally {
    writeInFlight = false;
  }
}

/**
 * Test seam. Point the singleton at a temp dir (or reset it) and clear the
 * cache so each test starts clean. `basePath` omitted → next access re-derives
 * from `resolveAppDataDir()`.
 */
export function __resetModelRegistryForTests(basePath?: string): void {
  store = basePath ? createModelStore(basePath) : null;
  cache = emptyModelsFile();
  changeListeners.clear();
  __resetModelKeysForTests(basePath);
}
