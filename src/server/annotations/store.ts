/**
 * Durable per-document annotation store. One JSON file per document at
 * `<annotationsDir>/<docHash>.json`; the Y.Map remains the live collab
 * state, this module is the crash-safe source of record behind it.
 *
 * Non-obvious invariants:
 *   - `queueWrite` takes a THUNK. The snapshot runs at debounce-fire time,
 *     not at mutation time, so a 50-mutation burst only pays for one
 *     serialization. The last-queued thunk wins (last-writer-wins coalescing).
 *   - `store.lock` PID lockfile is a belt-and-braces fallback on top of the
 *     port 3479 bind, which is the primary concurrent-writer lock. Written as
 *     JSON `{pid, startedAtMs, app}` since #1077 (v2); legacy raw-PID files
 *     remain readable. A stuck read-only state is user-recoverable via
 *     `reclaimStoreLock` (POST /api/store/reclaim-lock).
 *   - After `DISABLE_AFTER_FAILURES` consecutive write failures for a doc,
 *     that doc's writes are disabled in-memory until process restart. Toasts
 *     are throttled per-doc (`NOTIFY_THROTTLE_MS`) so a failing-disk burst
 *     doesn't flood the UI.
 *   - `TANDEM_ANNOTATION_STORE=off` short-circuits the entire module.
 */

import * as crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { atomicWrite, runSerialized } from "../file-io/index.js";
import { ensurePrivateStoreDir, PRIVATE_FILE_MODE } from "../file-io/private-dir.js";
import { pushNotification } from "../notifications.js";
import { resolveAppDataDir } from "../platform.js";
import {
  isLockFromPriorBoot,
  type LockfileContents,
  lockfilePayload,
  parseLockfile,
} from "./lockfile.js";
import {
  isTandemLikeProcessName,
  type ProcessIdentity,
  probeProcessIdentity,
} from "./process-identity.js";
import {
  type AnnotationDocV1,
  isPartialParse,
  parseAnnotationDoc,
  SCHEMA_VERSION,
} from "./schema.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface DocStore {
  load(): Promise<AnnotationDocV1>;
  /**
   * Enqueue a debounced write. The `snapshot` thunk is invoked at
   * debounce-fire time, NOT at call time, so callers can pass the freshest
   * possible state without paying for N serializations in a burst.
   */
  queueWrite(snapshot: () => AnnotationDocV1): void;
  flush(): Promise<void>;
  /**
   * Drop any pending debounced write WITHOUT touching the file — `clearOne`'s
   * first half, split out in #1813.
   *
   * `clearOne` used to be the only canceller, and the force-open / source-view
   * teardown stopped calling it: it now flushes instead, so a mutation landing
   * inside the flush's own await (the annotation observer is still attached
   * across it) would arm a FRESH timer that fires after the Y.Maps are cleared,
   * snapshot the emptied map and full-clobber the envelope. This is what keeps
   * that teardown total while the unlink goes away.
   */
  cancelPendingWrite(): void;
  clear(): Promise<void>;
  isReadOnly(): boolean;
  isDisabled(docHash: string): boolean;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const DEBOUNCE_MS = 100;
const NOTIFY_THROTTLE_MS = 60_000;
const DISABLE_AFTER_FAILURES = 3;
const LOCK_FILE = "store.lock";

/**
 * Returns `<app-data>/annotations`. Not memoised — `TANDEM_APP_DATA_DIR` is
 * re-read on each call so tests can swap tempdirs between runs.
 */
export function getAnnotationsDir(): string {
  return path.join(resolveAppDataDir(), "annotations");
}

function isFeatureDisabled(): boolean {
  return process.env.TANDEM_ANNOTATION_STORE === "off";
}

// ---------------------------------------------------------------------------
// Shared module state
// ---------------------------------------------------------------------------

/** Lazy mkdir marker — mirrors `sessionDirReady` in session/manager.ts. */
let annotationsDirReady = false;

/** Read-only mode engaged when another live PID owns the lockfile. */
let readOnly = false;
/**
 * True only while THIS process has the lockfile on disk under its own PID.
 * Not the negation of `readOnly`: that flag starts `false`, stays `false` when
 * `acquireStoreLock` throws before deciding, and is `false` with the feature
 * off, where no lock is taken at all.
 */
let lockHeld = false;

/**
 * Per-doc debounce queue. Guarded from concurrency by Node's single thread.
 * The stored `snapshotFn` is invoked when the timer fires (or `flush` runs).
 */
const pending = new Map<string, { timer: NodeJS.Timeout; snapshotFn: () => AnnotationDocV1 }>();

/**
 * Per-doc failure bookkeeping. Consolidated into a single map so the
 * "transient toast / throttle / disable after N failures / persistent
 * one-shot notice" state machine is legible in one place.
 *
 * Lifecycle asymmetry (see `closeStore`): `count` and `lastNotifiedAt` are
 * transient — safe to clear on doc close so reopening gets a clean slate.
 * `disabled` and `persistentNotified` MUST survive doc close: they encode
 * "writes are off for this install until restart" UX, and clearing them on
 * close would let a disabled doc re-arm its first-failure toast on every
 * reopen.
 */
interface DocFailureState {
  count: number;
  lastNotifiedAt: number;
  disabled: boolean;
  persistentNotified: boolean;
}
const failureState = new Map<string, DocFailureState>();

function getOrInitFailureState(docHash: string): DocFailureState {
  let state = failureState.get(docHash);
  if (!state) {
    state = { count: 0, lastNotifiedAt: 0, disabled: false, persistentNotified: false };
    failureState.set(docHash, state);
  }
  return state;
}

/**
 * Create (or tighten) the annotations directory once per run (#2266): `0700` on
 * POSIX, an inheritable owner-only DACL on Windows. Runs inside
 * `acquireStoreLock`, i.e. before the stdio MCP handshake, which is why the
 * Windows ACL is fired rather than awaited (see `ensurePrivateStoreDir`).
 */
async function ensureDirReady(): Promise<void> {
  if (annotationsDirReady) return;
  await ensurePrivateStoreDir(getAnnotationsDir());
  annotationsDirReady = true;
}

/**
 * Boot-time hardening of the annotations directory (#2266). A no-op when the
 * store is off (`TANDEM_ANNOTATION_STORE=off`): an inert store must not create
 * its directory. Not memoised, so it runs even after `ensureDirReady` has.
 */
export async function ensureAnnotationsDirPrivate(): Promise<void> {
  if (isFeatureDisabled()) return;
  await ensurePrivateStoreDir(getAnnotationsDir());
}

// ---------------------------------------------------------------------------
// Lockfile (concurrent-writer guard)
// ---------------------------------------------------------------------------

// Lockfile format + parsing live in ./lockfile.ts so the `tandem doctor` CLI can
// read a lock without pulling in this module's file-io/notifications/platform
// deps (imported above). Re-exported here for existing importers (tests, callers).
export { type LockfileContents, parseLockfile };

/**
 * Signal-0 liveness check. ESRCH = no such process; EPERM = exists but we
 * can't signal it (still alive).
 */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Take the per-install store lock. The port 3479 bind is the primary lock;
 * this is the belt-and-braces fallback for ports-bind races and edge cases.
 *
 * Returns:
 *   - `"locked"` when we now own the lock (either created fresh or reclaimed
 *     a stale one from a dead PID).
 *   - `"readonly"` when a live PID holds the lock. In this mode `queueWrite`
 *     is a no-op; `load` still works so the UI can render existing state.
 */
export async function acquireStoreLock(
  probe: (pid: number) => Promise<ProcessIdentity> = probeProcessIdentity,
): Promise<"locked" | "readonly"> {
  if (isFeatureDisabled()) {
    // Feature off — no lock, not readonly (store is entirely inert).
    readOnly = false;
    lockHeld = false;
    return "locked";
  }

  await ensureDirReady();
  const lockPath = path.join(getAnnotationsDir(), LOCK_FILE);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // Exclusive create — fails with EEXIST if the file already exists.
      // `0o600`: the lock holds only a PID and start time, so this is tidiness
      // rather than a leak fix, but it keeps the directory uniformly owner-only.
      const handle = await fs.open(lockPath, "wx", PRIVATE_FILE_MODE);
      try {
        await handle.writeFile(lockfilePayload(), "utf-8");
      } finally {
        await handle.close();
      }
      // Only flip readOnly after the lock is physically on disk — avoids a
      // brief false-read window when called from doReclaim on the re-acquire
      // path (the old early assignment at function entry let a concurrent
      // scheduleWrite or isStoreReadOnly() call see false before we owned it).
      readOnly = false;
      lockHeld = true;
      return "locked";
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        // Permissions / disk full / something we can't recover from — degrade
        // to read-only so the app still runs.
        console.error(
          `[ANNOTATION-STORE] Failed to take lock at ${lockPath}: ${(err as Error).message}. Running read-only.`,
        );
        readOnly = true;
        lockHeld = false;
        return "readonly";
      }

      // Lock exists — check liveness of the PID inside it.
      const staleReclaimed = await tryReclaimStaleLock(lockPath, probe);
      if (!staleReclaimed) {
        readOnly = true;
        lockHeld = false;
        return "readonly";
      }
      // Loop once more to try the exclusive create after unlinking.
    }
  }

  // Two attempts failed — couldn't reclaim cleanly.
  readOnly = true;
  lockHeld = false;
  return "readonly";
}

/**
 * Examine an existing lockfile. If its PID is dead, unlink it and return
 * `true` so the caller can retry acquiring. If the PID is alive, it is
 * reclaimed only when BOTH the boot-time estimate says the lock predates
 * this boot AND `probe` reports a non-Tandem identity for that PID (#2038)
 * — corroborated reuse-after-reboot detection, since a bare boot-time
 * comparison alone is a wrong-grant hazard under a system-clock step. Any
 * other error is logged and treated as "live" (safer default — fail closed
 * into read-only mode).
 */
async function tryReclaimStaleLock(
  lockPath: string,
  probe: (pid: number) => Promise<ProcessIdentity>,
): Promise<boolean> {
  let rawPid: string;
  try {
    rawPid = (await fs.readFile(lockPath, "utf-8")).trim();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return true; // Lock vanished between stat and read.
    console.error(
      `[ANNOTATION-STORE] Failed to read lockfile at ${lockPath}: ${(err as Error).message}. Assuming live holder.`,
    );
    return false;
  }

  const lock = parseLockfile(rawPid);
  if (lock === null) {
    // Garbage content — treat as stale and clear it.
    await fs.unlink(lockPath).catch(() => {});
    return true;
  }

  // Intentionally no `pid === process.pid` shortcut: acquireStoreLock is
  // expected to run exactly once at process startup, so an existing lock with
  // our own PID inside it only happens in tests that are explicitly
  // simulating "another live process already owns the lock" (since there's
  // only one PID that's guaranteed live in the current OS — ours). Falling
  // through to the liveness check gives that test the `readonly` outcome it
  // expects.
  if (isPidAlive(lock.pid)) {
    // Reclaim only when BOTH signals agree: the boot-time estimate says the
    // lock predates this boot, AND the process at this PID no longer looks
    // like Tandem. Neither alone is proof (#2038).
    if (!isLockFromPriorBoot(lock)) return false;
    const identity = await probe(lock.pid);
    if (identity.kind !== "name" || isTandemLikeProcessName(identity.name)) return false;
  }

  await fs.unlink(lockPath).catch(() => {});
  return true;
}

// ---------------------------------------------------------------------------
// User-initiated reclaim (#1077)
// ---------------------------------------------------------------------------

/** Outcome of `reclaimStoreLock`. */
export type ReclaimLockResult =
  /** The store is writable. `reclaimed` is false when it already was (no-op). */
  | { ok: true; reclaimed: boolean }
  /** The lock is genuinely (or possibly) held — `message` is user-facing. */
  | { ok: false; message: string };

/** Shared in-flight promise so concurrent reclaim requests can't race the lockfile. */
let reclaimInFlight: Promise<ReclaimLockResult> | null = null;

/**
 * User-initiated stale-lock reclaim (#1077). Unlike the startup path
 * (`tryReclaimStaleLock`), a *live* lock PID is not automatically fatal:
 * Windows recycles PIDs aggressively, so a crash-orphaned lockfile can name a
 * PID now owned by an unrelated process. This path adds a best-effort
 * process-identity probe:
 *
 *   - PID dead (or lockfile garbage / vanished) → stale → reclaim.
 *   - PID alive, identity clearly NOT a Tandem/node process → PID reuse →
 *     stale → reclaim.
 *   - PID alive, identity Tandem/node-like OR indeterminate → refuse with a
 *     user-facing message. Data safety first: when in doubt, do not grab a
 *     lock that a live writer might hold.
 *
 * Callers are responsible for re-persisting open-doc state and broadcasting
 * the new read-only flag after a successful reclaim (the HTTP route does both).
 *
 * @param probe injectable for tests — defaults to the real OS probe.
 */
export async function reclaimStoreLock(
  probe: (pid: number) => Promise<ProcessIdentity> = probeProcessIdentity,
): Promise<ReclaimLockResult> {
  if (isFeatureDisabled()) return { ok: true, reclaimed: false };
  if (!readOnly) return { ok: true, reclaimed: false };

  // Serialize concurrent requests: two interleaved reclaims could both unlink
  // and re-acquire, with the loser's EEXIST path flipping `readOnly` back on.
  if (reclaimInFlight) return reclaimInFlight;
  reclaimInFlight = doReclaim(probe).finally(() => {
    reclaimInFlight = null;
  });
  return reclaimInFlight;
}

async function doReclaim(
  probe: (pid: number) => Promise<ProcessIdentity>,
): Promise<ReclaimLockResult> {
  const lockPath = path.join(getAnnotationsDir(), LOCK_FILE);

  let raw: string | null = null;
  try {
    raw = await fs.readFile(lockPath, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      // #1294: `message` is surfaced verbatim in POST /api/store/reclaim-lock's
      // 409 body, and a raw fs message embeds the app-data path Node was
      // reading. That route's `assertLoopbackForMutation` does NOT close this —
      // the gate only fires when TANDEM_ALLOW_UNAUTHENTICATED_LAN=1, so a
      // token-holding LAN caller reaches the handler in the default config. The
      // errno is the only part a user can act on; the full detail is on stderr.
      console.warn("[Tandem] reclaim: could not read the lock file:", err);
      return { ok: false, message: `Could not read the lock file (${code ?? "unknown error"}).` };
    }
    // Lock vanished — fall through to a plain acquire.
  }

  if (raw !== null) {
    const lock = parseLockfile(raw);
    if (lock !== null && isPidAlive(lock.pid)) {
      const identity = await probe(lock.pid);
      if (identity.kind === "indeterminate") {
        return {
          ok: false,
          message: `The lock is held by a live process (PID ${lock.pid}) that could not be identified. Close any other Tandem instance and try again.`,
        };
      }
      if (isTandemLikeProcessName(identity.name)) {
        // Node 24+ on Linux reports its main thread's name (`MainThread`), which
        // means nothing to a user, so name it as the Node.js process it is.
        const shown = /MainThread/i.test(identity.name)
          ? `a Node.js process reported as "${identity.name}"`
          : `"${identity.name}"`;
        return {
          ok: false,
          message: `The lock is held by a running process (${shown}, PID ${lock.pid}) that looks like another Tandem instance. Close it and try again.`,
        };
      }
      // Live PID, but clearly an unrelated process — the OS recycled the PID
      // after a Tandem crash. The lock is stale; fall through and reclaim.
      console.error(
        `[ANNOTATION-STORE] Reclaiming store.lock: PID ${lock.pid} is now "${identity.name}" (not Tandem) — treating as recycled.`,
      );
    }
    await fs.unlink(lockPath).catch(() => {});
  }

  const result = await acquireStoreLock();
  if (result === "locked") return { ok: true, reclaimed: true };
  return {
    ok: false,
    message: "Another process took the lock while reclaiming. Try again.",
  };
}

/** Returns true while another process holds the store lock and writes are disabled. */
export function isStoreReadOnly(): boolean {
  return readOnly;
}

/**
 * Does this process hold the store lock right now? The question a caller asks
 * before it moves or removes files in the annotations directory outside the
 * store's own writer (#2400). False with the feature off, before
 * `acquireStoreLock` has run, after it threw, and in read-only mode.
 */
export function isStoreLockHeld(): boolean {
  return lockHeld;
}

/**
 * Returns true when the annotation store is entirely disabled via
 * `TANDEM_ANNOTATION_STORE=off`. In this mode `queueWrite`/`flush` are inert
 * no-ops, so any flow that relies on a durable write succeeding (e.g. rename
 * recovery before unlinking the old envelope) MUST bail.
 */
export function isStoreFeatureDisabled(): boolean {
  return isFeatureDisabled();
}

/** Release the store lock. Safe to call repeatedly; no-op if we don't own it. */
export async function releaseStoreLock(): Promise<void> {
  if (isFeatureDisabled()) return;
  const lockPath = path.join(getAnnotationsDir(), LOCK_FILE);
  try {
    const raw = await fs.readFile(lockPath, "utf-8");
    if (parseLockfile(raw)?.pid === process.pid) {
      await fs.unlink(lockPath);
    }
  } catch {
    // ENOENT or parse error — nothing to release.
  }
  readOnly = false;
  lockHeld = false;
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

function notifyFailure(
  docHash: string,
  filePath: string,
  err: unknown,
  kind: "transient" | "persistent",
): void {
  const now = Date.now();
  const state = getOrInitFailureState(docHash);
  if (kind === "transient" && now - state.lastNotifiedAt < NOTIFY_THROTTLE_MS) {
    return; // Throttled
  }
  state.lastNotifiedAt = now;

  const fileName = path.basename(filePath) || docHash;
  // cr-4 (#1816 follow-up): this producer shares `type: "save-error"` with
  // document-service.ts's save/save-as/rename notifications, which the
  // client's `formatActivityMessage` (activityCenter.ts) renders by folding
  // `errorCode` back into `message` as a "(CODE)" suffix. `message` here
  // used to embed the RAW `err.message` too — Node's fs errors both name
  // the code AND the absolute path ("EACCES: permission denied, open
  // '/Users/…/x.md.annotations.json'") — so the tray/toast doubled the code
  // and leaked the exact path #1816 went to some trouble to remove
  // elsewhere. Keep `message` generic, the same shape document-service.ts's
  // producers use, and let `errorCode` (still set below) carry the one
  // technical detail through the shared formatter.
  const message =
    kind === "persistent"
      ? `Annotation saving disabled for ${fileName}; restart Tandem to retry.`
      : `Failed to save annotations for ${fileName}.`;

  try {
    pushNotification({
      id: crypto.randomUUID(),
      type: "save-error",
      severity: "error",
      message,
      dedupKey: `annotation-store:${docHash}:${kind}`,
      timestamp: now,
      errorCode: (err as NodeJS.ErrnoException)?.code,
    });
  } catch (notifyErr) {
    console.error("[ANNOTATION-STORE] pushNotification threw:", notifyErr);
  }

  // Mirror the RAW error (path + code intact) to stderr for power users
  // debugging without the UI — the scrub above only affects what reaches
  // the client-facing notification. `message` carries the user-named file
  // basename, so it goes in as a `%s` argument, never as the format string
  // itself (CodeQL js/tainted-format-string; same shape as document-service).
  console.error("[ANNOTATION-STORE] %s", message, err);
}

/**
 * Bump the per-doc failure counter and emit the appropriate notification.
 * After `DISABLE_AFTER_FAILURES` consecutive failures, the doc is flagged
 * `disabled` and a one-shot persistent notice fires (throttle bypassed);
 * otherwise a throttled transient notice fires. Called from both the debounce
 * timer in `scheduleWrite` and the synchronous flush path in `flushOne`.
 */
function recordFailure(docHash: string, filePath: string, err: unknown): void {
  const state = getOrInitFailureState(docHash);
  state.count += 1;
  if (state.count >= DISABLE_AFTER_FAILURES) {
    state.disabled = true;
    if (!state.persistentNotified) {
      state.persistentNotified = true;
      // Bypass throttle — persistent notice is a one-shot.
      state.lastNotifiedAt = 0;
      notifyFailure(docHash, filePath, err, "persistent");
    }
  } else {
    notifyFailure(docHash, filePath, err, "transient");
  }
}

// ---------------------------------------------------------------------------
// Core per-doc store implementation
// ---------------------------------------------------------------------------

/**
 * Zero-alloc empty-doc factory. Avoids routing through `migrateToV1({})`
 * (which runs Zod validation over two empty arrays for no benefit).
 */
function emptyDoc(docHash: string, filePath: string): AnnotationDocV1 {
  return {
    schemaVersion: SCHEMA_VERSION,
    docHash,
    meta: { filePath, lastUpdated: 0 },
    annotations: [],
    tombstones: [],
    replies: [],
  };
}

function filePathFor(docHash: string): string {
  return path.join(getAnnotationsDir(), `${docHash}.json`);
}

/**
 * Absolute path to a document's on-disk annotation envelope (`<dir>/<hash>.json`).
 * Exported so `renameDocument` (#1017) can move an envelope between docHashes
 * when a file is renamed, without re-deriving the annotations-dir layout.
 */
export function envelopePath(docHash: string): string {
  return filePathFor(docHash);
}

/**
 * Is there an envelope file under this key? A plain existence test for a
 * caller deciding whether a key holds annotation records at all (#2400).
 * It does not answer "no" with the feature off, and an error other than
 * "not there" answers `true`: the caller must then assume records exist.
 */
export async function envelopeFilePresent(docHash: string): Promise<boolean> {
  try {
    await fs.access(filePathFor(docHash));
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** What {@link moveEnvelopeFile} did. */
export type EnvelopeMoveResult = "moved" | "absent" | "occupied" | "failed";

/**
 * Move an annotation envelope from one key to another (#2400: an envelope
 * saved under a Windows 8.3 short spelling's key, to the long spelling's).
 *
 * Only into an empty place: when an envelope exists under `toHash` nothing is
 * touched (`occupied`). Otherwise the file is hard-linked to the new name and
 * the old name unlinked: `link` fails if the new name exists, so this never
 * overwrites, and the new name appears whole or not at all. The file is not
 * read and not rewritten here, so its bytes and mtime are the old file's. Its
 * inner `docHash` and `meta.filePath` still name the short spelling: the
 * LOADER does not consult them, but rename recovery reads other envelopes'
 * `meta.filePath`, so the open forces a snapshot once the moved file has
 * loaded cleanly (`rewriteMovedEnvelope` in `documents/short-name-records.ts`).
 * If the old name cannot be removed after the link, both names are kept and
 * the answer is still `moved`: no record is ever only under a name the open
 * will not read.
 *
 * The caller guarantees no live document is using either key. Never throws.
 */
export async function moveEnvelopeFile(
  fromHash: string,
  toHash: string,
): Promise<EnvelopeMoveResult> {
  if (fromHash === toHash) return "absent";
  const from = filePathFor(fromHash);
  const to = filePathFor(toHash);
  // A read error must not read as "absent", which here would mean "safe to
  // move", and the feature-off switch does not change what is on disk.
  const present = async (file: string): Promise<boolean> => {
    try {
      await fs.access(file);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  };
  try {
    if (await present(to)) return "occupied";
    if (!(await present(from))) return "absent";
    await fs.link(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return "occupied";
    console.error("[ANNOTATION-STORE] moveEnvelopeFile: the file was left where it is:", err);
    return "failed";
  }
  if (!(await removeOldName(from))) {
    // Both names now hold the same complete file. The open reads the new one;
    // the old one is skipped by rename recovery while its path exists and
    // ages out. Undoing instead would leave the record under a name the open
    // does not read, and the first annotation write would then take its place.
    console.error(
      "[ANNOTATION-STORE] moveEnvelopeFile: moved, but the old name could not be removed and was left behind: %s",
      path.basename(from),
    );
  }
  return "moved";
}

/**
 * Remove the old name of a record that is already linked under its new name.
 * A file another process holds open without share-delete answers EBUSY or
 * EPERM on Windows for a moment (antivirus, an indexer), so those are retried
 * for about a second. `true` when the name is gone (ENOENT counts).
 */
export async function removeOldName(file: string): Promise<boolean> {
  const delays = [0, 50, 150, 300, 500];
  for (const delay of delays) {
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      await fs.unlink(file);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return true;
      if (code !== "EBUSY" && code !== "EPERM") return false;
    }
  }
  return false;
}

async function performWrite(docHash: string, doc: AnnotationDocV1): Promise<void> {
  await ensureDirReady();
  const target = filePathFor(docHash);
  // Owner-only (#2266): the envelope quotes document text (`textSnapshot`).
  await atomicWrite(target, JSON.stringify(doc), { maxMode: PRIVATE_FILE_MODE });
  // Success — clear transient failure state but LEAVE `lastNotifiedAt` in
  // place so a brief recovery + re-failure within 60s doesn't re-spam the
  // user. Also leave `disabled`/`persistentNotified` alone: those only clear
  // on process restart (matching the "restart Tandem to retry" UX).
  const state = failureState.get(docHash);
  if (state) state.count = 0;
}

/**
 * In-flight disk writes per docHash, queued at snapshot time. `atomicWrite`
 * already orders renames per path; this queue also covers `ensureDirReady`
 * (awaited before `atomicWrite`) and gives `flushOne` something to wait on
 * when the only write is a timer-fired one still in flight.
 */
const diskWrites = new Map<string, Promise<void>>();

function queueDiskWrite(docHash: string, doc: AnnotationDocV1): Promise<void> {
  return runSerialized(diskWrites, docHash, () => performWrite(docHash, doc));
}

function scheduleWrite(docHash: string, filePath: string, snapshotFn: () => AnnotationDocV1): void {
  if (isFeatureDisabled()) return;
  if (readOnly) {
    console.warn(`[ANNOTATION-STORE] Read-only mode; dropping write for ${docHash}`);
    return;
  }
  if (failureState.get(docHash)?.disabled) return;

  const existing = pending.get(docHash);
  if (existing) clearTimeout(existing.timer);

  const timer = setTimeout(() => {
    const entry = pending.get(docHash);
    pending.delete(docHash);
    if (!entry) return;
    // Isolate thunk failures to the per-doc failure path. Without this, a
    // throw from `snapshot()` (e.g. a destroyed Y.Doc after a close race)
    // escapes the timer and hits `process.on("uncaughtException", ...)` in
    // index.ts, which exits the whole server — a per-doc save failure must
    // never take the process down.
    let doc: AnnotationDocV1;
    try {
      doc = entry.snapshotFn();
    } catch (err) {
      recordFailure(docHash, filePath, err);
      return;
    }
    queueDiskWrite(docHash, doc).catch((err) => {
      recordFailure(docHash, filePath, err);
    });
  }, DEBOUNCE_MS);

  // Don't block process exit on a debounce timer — callers who care about
  // flushing should call `flush()` explicitly.
  if (typeof timer.unref === "function") timer.unref();

  pending.set(docHash, { timer, snapshotFn });
}

/**
 * Write a whole envelope now, through the same serialized, atomic, owner-only
 * write as every store write, but outside the per-document failure accounting:
 * a failure throws to the caller, pushes no "Failed to save annotations"
 * notification and does not count toward disabling the document's writes. For
 * the boot sweep's trim (#2009), which no user action asked for and whose
 * failure leaves the original file intact. Throws in read-only mode and with
 * the feature off, where an ordinary write would be dropped.
 */
export async function writeEnvelopeUnreported(doc: AnnotationDocV1): Promise<void> {
  if (isFeatureDisabled() || readOnly) throw new Error("annotation store is not writable");
  await queueDiskWrite(doc.docHash, doc);
}

async function flushOne(docHash: string): Promise<void> {
  const entry = pending.get(docHash);
  // Nothing debounced, but a timer-fired write may still be in flight: a
  // flush means "on disk", so wait for it (its failure is already recorded).
  if (!entry) return diskWrites.get(docHash);
  clearTimeout(entry.timer);
  pending.delete(docHash);
  // Invoke the thunk at flush time (mirrors the debounce-fire path). Same
  // isolation rule: a throwing thunk must not crash the process. We report
  // the failure and re-throw so `flush()` callers (tests, shutdown) see it,
  // but the stack-trace origin is `recordFailure`, not `uncaughtException`.
  let doc: AnnotationDocV1;
  try {
    doc = entry.snapshotFn();
  } catch (err) {
    // Unknown filePath — the unmaterialized doc can't tell us. Use an empty
    // string; `notifyFailure` falls back to docHash for the UI label.
    recordFailure(docHash, "", err);
    throw err;
  }
  try {
    await queueDiskWrite(docHash, doc);
  } catch (err) {
    recordFailure(docHash, doc.meta.filePath, err);
    throw err;
  }
}

/**
 * Copy a partially-readable envelope to `<file>.partial.<8 hex of sha256(raw)>`
 * (#1791(a)). Returns the copy's path — including when an identical copy
 * already exists — or `null` when nothing was preserved. Every destructive
 * sweeper refuses the `.partial.` shape, so the copy outlives the envelope.
 */
export async function preservePartialEnvelope(file: string, raw: string): Promise<string | null> {
  const digest = crypto.createHash("sha256").update(raw, "utf-8").digest("hex").slice(0, 8);
  const partialPath = `${file}.partial.${digest}`;
  try {
    await fs.copyFile(file, partialPath, fs.constants.COPYFILE_EXCL);
  } catch (copyErr) {
    if ((copyErr as NodeJS.ErrnoException).code !== "EEXIST") {
      console.error(
        `[ANNOTATION-STORE] Failed to preserve partially-readable file ${file}: ${(copyErr as Error).message}`,
      );
      return null;
    }
  }
  return partialPath;
}

async function loadOne(docHash: string, filePath: string): Promise<AnnotationDocV1> {
  if (isFeatureDisabled()) return emptyDoc(docHash, filePath);

  const target = filePathFor(docHash);
  let raw: string;
  try {
    raw = await fs.readFile(target, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return emptyDoc(docHash, filePath);
    // Hard read error — fall back to empty and log; don't crash the server.
    console.error(
      `[ANNOTATION-STORE] Failed to read ${target}: ${(err as Error).message}. Returning empty doc.`,
    );
    return emptyDoc(docHash, filePath);
  }

  const result = parseAnnotationDoc(raw);
  if (result.ok) {
    if (isPartialParse(result)) {
      // #1791(a): the returned doc is a PARTIAL view — rows this build could
      // not read were dropped. `snapshot()` rebuilds the envelope from Y.Map
      // state, so the next debounced write erases them from the only copy.
      // Park a copy first.
      //
      // CONTENT-ADDRESSED, not one fixed name. The partial file is not always
      // healed (`queueWrite` is inert under `isReadOnly()`; file-sync origins
      // skip the durable queue), so a `Date.now()` name would write one copy
      // per open forever — but a single fixed name under COPYFILE_EXCL means
      // the SECOND, *different* partial load preserves nothing, which is
      // #1791(b)'s "second cycle destroys the only copy" in the file that
      // fixes it. Hashing the raw bytes gives both: identical content
      // re-opens to EEXIST (one copy), different content parks its own.
      const partialPath = await preservePartialEnvelope(target, raw);
      // Only claim the copy exists when it does: this line is the partial
      // branch's one surface, and a reader who believes the rows are safe on
      // disk lets the next snapshot clobber the only copy (#1791 review).
      console.error(
        `[ANNOTATION-STORE] ${target} had ${result.skipped.annotations} unreadable annotation(s) and ${result.skipped.replies} unreadable reply(ies); ${
          partialPath === null
            ? "those rows were NOT preserved and the next write will drop them."
            : `a full copy was kept at ${partialPath}.`
        }`,
      );
    }
    return result.doc;
  }

  if (result.error === "corrupt") {
    const quarantinePath = `${target}.corrupt.${Date.now()}`;
    try {
      await fs.rename(target, quarantinePath);
    } catch (renameErr) {
      console.error(
        `[ANNOTATION-STORE] Failed to quarantine corrupt file ${target}: ${(renameErr as Error).message}`,
      );
    }
    // Throttled toast so a corrupt-on-boot doesn't silently swallow data.
    notifyFailure(docHash, filePath, new Error("Annotation file was corrupt"), "transient");
    return emptyDoc(docHash, filePath);
  }

  const schemaVersion = result.schemaVersion;
  const futurePath = `${target}.future`;
  try {
    // #1791(b): rename is not idempotent, so an existing `.future` from a
    // PRIOR downgrade is in the way. It used to be unlinked — but `.future` is
    // the sole surviving copy of that cycle's annotations, so upgrade →
    // downgrade → upgrade → downgrade destroyed cycle 1 outright. Archive it
    // under a unique suffix instead (the shape `atomicWrite` already uses;
    // millisecond resolution alone can collide). `.future` stays the primary
    // name — `annotation-store-scan.ts` and `doctor.ts` both read it.
    const archivePath = `${futurePath}.${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    await fs.rename(futurePath, archivePath).catch(() => {});
    await fs.rename(target, futurePath);
  } catch (renameErr) {
    console.error(
      `[ANNOTATION-STORE] Failed to park future-schema file ${target}: ${(renameErr as Error).message}`,
    );
  }
  console.error(
    `[ANNOTATION-STORE] Annotation file ${target} has future schemaVersion=${schemaVersion}; moved to .future.`,
  );
  return emptyDoc(docHash, filePath);
}

/** Drop a pending debounced write without touching the file (#1813). */
function cancelPendingWriteOne(docHash: string): void {
  if (isFeatureDisabled()) return;
  const entry = pending.get(docHash);
  if (entry) {
    clearTimeout(entry.timer);
    pending.delete(docHash);
  }
}

async function clearOne(docHash: string): Promise<void> {
  if (isFeatureDisabled()) return;
  // Drop any pending write so we don't immediately re-create the file.
  cancelPendingWriteOne(docHash);
  const target = filePathFor(docHash);
  try {
    await fs.unlink(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.error(`[ANNOTATION-STORE] Failed to delete ${target}: ${(err as Error).message}`);
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Build a per-doc store handle. Cheap; safe to call as often as needed (state
 * is keyed off `docHash` at module scope).
 *
 * @param docHash  Output of `docHash(filePath)` from ./doc-hash.ts.
 * @param meta.filePath  Original filesystem path. Used for the `.meta`
 *   envelope field and for toast messages.
 */
export function createStore(docHash: string, meta: { filePath: string }): DocStore {
  if (isFeatureDisabled()) {
    return {
      async load() {
        return emptyDoc(docHash, meta.filePath);
      },
      queueWrite() {
        /* inert */
      },
      async flush() {
        /* inert */
      },
      cancelPendingWrite() {
        /* inert */
      },
      async clear() {
        /* inert */
      },
      isReadOnly() {
        return false;
      },
      isDisabled() {
        return false;
      },
    };
  }

  return {
    load: () => loadOne(docHash, meta.filePath),
    queueWrite: (snapshotFn) => scheduleWrite(docHash, meta.filePath, snapshotFn),
    flush: () => flushOne(docHash),
    cancelPendingWrite: () => cancelPendingWriteOne(docHash),
    clear: () => clearOne(docHash),
    isReadOnly: () => readOnly,
    isDisabled: (h) => failureState.get(h)?.disabled === true,
  };
}

// ---------------------------------------------------------------------------
// Per-doc lifecycle
// ---------------------------------------------------------------------------

/**
 * Flush any pending write for this doc and clear its TRANSIENT bookkeeping.
 * Wired into the document close path (`mcp/document-service.ts`) so long-running servers opening
 * many docs don't accumulate stale entries in the module-level maps.
 *
 * Asymmetric cleanup (intentional):
 *   - Cleared: `pending` timer/thunk, `failureState.count`, `failureState.lastNotifiedAt`.
 *   - Preserved: `failureState.disabled`, `failureState.persistentNotified`.
 *
 * The preserved flags encode "writes disabled until process restart" UX. If
 * we cleared them on close, a user who hit 3 failures, closed the doc, then
 * reopened would get the "first failure" toast again instead of the terminal
 * "disabled; restart Tandem to retry" state they're already in.
 */
export async function closeStore(docHash: string): Promise<void> {
  if (isFeatureDisabled()) return;
  try {
    await flushOne(docHash);
  } catch {
    // Swallow — a failing flush already notified via recordFailure; we still
    // want to clean up transient state. Persistent failure flags are
    // preserved by the selective reset below.
  }

  const state = failureState.get(docHash);
  if (state) {
    if (state.disabled || state.persistentNotified) {
      // Preserve the terminal flags; zero out transient bookkeeping.
      state.count = 0;
      state.lastNotifiedAt = 0;
    } else {
      failureState.delete(docHash);
    }
  }
}

// ---------------------------------------------------------------------------
// Test-only reset
// ---------------------------------------------------------------------------

/**
 * Writes a reset forgot but that are still running. `resetForTesting` used to
 * drop them with `diskWrites.clear()`, so a test's teardown could `rm` the
 * directory while one still held a handle in it — EBUSY on Windows, or a late
 * write into the next test's directory (#2347). Each entry removes itself
 * when it settles (the tails never reject; see `runSerialized`).
 */
const abandonedWrites = new Set<Promise<void>>();

/** Reset all module state. Tests only — never call in production. */
export function resetForTesting(): void {
  for (const entry of pending.values()) clearTimeout(entry.timer);
  pending.clear();
  for (const write of diskWrites.values()) {
    abandonedWrites.add(write);
    void write.then(() => abandonedWrites.delete(write));
  }
  diskWrites.clear();
  failureState.clear();
  annotationsDirReady = false;
  readOnly = false;
  reclaimInFlight = null;
  lockHeld = false;
}

const QUIESCE_CAP_MS = 5000;

/**
 * Wait until no store write is running, so a teardown can remove the store's
 * directory. Tests only. Pending debounced writes are cancelled, not run: a
 * test that needs its write on disk calls `flush()` itself. Loops because a
 * write that finishes can let a queued one start. Throws after
 * `QUIESCE_CAP_MS`, naming the docHashes still busy, so a stubbed write that
 * never settles reads as itself rather than as a hook timeout.
 */
export async function quiesceForTesting(): Promise<void> {
  const deadline = Date.now() + QUIESCE_CAP_MS;
  for (;;) {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    const running = [...diskWrites.values(), ...abandonedWrites];
    if (running.length === 0) return;
    const left = deadline - Date.now();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([
      Promise.allSettled(running).then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), Math.max(0, left));
      }),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      throw new Error(
        `annotation store still writing after ${QUIESCE_CAP_MS} ms: ${[...diskWrites.keys()].join(", ") || "(abandoned writes)"}`,
      );
    }
  }
}
