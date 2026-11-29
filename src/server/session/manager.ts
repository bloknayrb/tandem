import fs from "fs/promises";
import path from "path";
import * as Y from "yjs";
import {
  CTRL_ROOM,
  DOCUMENT_MODEL_REVISION,
  IMPORT_ANNOTATION_ID_PREFIX,
  SESSION_MAX_AGE,
  TUTORIAL_ANNOTATION_PREFIX,
  Y_MAP_CHAT,
  Y_MAP_CHAT_DOCUMENT_NAMES,
  Y_MAP_CHAT_STREAM,
  Y_MAP_DOCUMENT_META,
  Y_MAP_OWNERSHIP_CHAT,
  Y_MAP_OWNERSHIP_SUMMARY,
  Y_MAP_READ_ONLY,
  Y_MAP_USER_AWARENESS,
} from "../../shared/constants.js";
import { withInternal } from "../../shared/origins.js";
import { isUploadPath } from "../../shared/paths.js";
import type { ChatMessage, ExternalConflictState, SessionData } from "../../shared/types.js";
import { generateNotificationId } from "../../shared/utils.js";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";
import { docHash, ENVELOPE_FILENAME_RE } from "../annotations/doc-hash.js";
import {
  type AnnotationDocV1,
  isPartialParse,
  KEY_IDENTITY_FORMAT,
  parseAnnotationDoc,
  SCHEMA_VERSION,
  type TombstoneRecordV1,
} from "../annotations/schema.js";
import {
  createStore,
  getAnnotationsDir,
  isStoreLockHeld,
  isStoreReadOnly,
  removeOldName,
  writeEnvelopeUnreported,
} from "../annotations/store.js";
import { stripThreadFields } from "../annotations/thread-answers-trust.js";
import { tombstoneDeletesRow } from "../annotations/tombstone-precedence.js";
import { clientWritesUndoneGrant } from "../chat-client-writes.js";
import { noteChatRowsDeleted } from "../chat-row-deletions.js";
import { reconcileStreamSidecars } from "../chat-stream-staleness.js";
import { dropMessageDeliveryRounds } from "../events/delivery-state.js";
import { atomicWrite } from "../file-io/index.js";
import { ensurePrivateStoreDir, PRIVATE_FILE_MODE } from "../file-io/private-dir.js";
import {
  forgetChatRows,
  loadLocalPeriodRecord,
  localPeriodRecordFor,
} from "../models/local-period.js";
import { pushNotification } from "../notifications.js";
import { SESSION_DIR } from "../platform.js";

const AUTO_SAVE_INTERVAL = 60 * 1000; // 60 seconds
let sessionDirReady = false;

/**
 * Every session and ctrl/chat file holds document content (a document's full
 * `ydocState`, or chat history), so it is written owner-only (#2266). The
 * ceiling narrows an existing `0644` file the next time it is rewritten; a file
 * that is never rewritten (a quarantined `*.corrupt.*`) is covered by the
 * `0700` directory instead, because nothing chmods a file by path.
 */
const SESSION_FILE_WRITE = { maxMode: PRIVATE_FILE_MODE } as const;

/** Create (or tighten) `SESSION_DIR` once per run before the first write. */
async function ensureSessionDirReady(): Promise<void> {
  if (sessionDirReady) return;
  await ensurePrivateStoreDir(SESSION_DIR);
  sessionDirReady = true;
}

/**
 * Boot-time hardening of `SESSION_DIR` (#2266): `0700` on POSIX, an inheritable
 * owner-only DACL on Windows (fired, not awaited). Not memoised, so the boot
 * call always runs even if a save already created the directory.
 */
export function ensureSessionDirPrivate(): Promise<void> {
  return ensurePrivateStoreDir(SESSION_DIR);
}

/**
 * Generate a session key (= the session FILENAME stem) from a file path.
 *
 * **Disk paths hash; upload paths keep the legacy encoding (#1750).**
 * `encodeURIComponent` turns every `/` into a 3-byte `%2F`, so a 90-character
 * path became a 200+-byte filename and ext4/NTFS refused it at 255 —
 * `saveSession` threw `ENAMETOOLONG` on paths that are not unusual, and
 * (before the per-document try/catch in the autosave loop) that one throw took
 * the whole 60 s flush down with it. `docHash` is a fixed 64 hex characters,
 * no separators, no encoding, and it CONVERGES this key with the two other
 * per-document keys that already use it: durable annotations and doc-backups.
 *
 * Uploads deliberately do NOT hash. `docHash` collapses every scratchpad to the
 * single key `upload_scratchpad` (they are all `upload://scratchpad/<uuid>/…`),
 * and sessions ARE written for scratchpads, so two open scratchpads would
 * clobber one file every 60 s. Upload paths are ~60 synthetic characters and
 * were never in #1750's scope.
 *
 * Two identity changes for disk paths, both intended: on win32 `docHash`
 * lowercases, so `C:\Docs\A.md` and `c:\docs\a.md` now share one session —
 * matching `docIdFromPath`, which already gives them one Hocuspocus room. On
 * POSIX they remain distinct (paths are case-sensitive), which is unchanged.
 *
 * The two namespaces cannot collide: an `encodeURIComponent` name of an
 * absolute path always contains `%2F`, so it can never look like 64 hex.
 */
export function sessionKey(filePath: string): string {
  if (isUploadPath(filePath)) return legacySessionKey(filePath);
  return docHash(filePath);
}

/**
 * The pre-#1750 key. Still the live key for `upload://` paths, and still read
 * for disk paths during the one-shot migration (`loadSession` looks for both
 * names; `saveSession` removes this one after the first successful write under
 * the new key; `deleteSession` unlinks both).
 */
export function legacySessionKey(filePath: string): string {
  return encodeURIComponent(filePath.replace(/\\/g, "/"));
}

/** The session file for `filePath` under the current (`sessionKey`) name. */
function sessionPathFor(filePath: string): string {
  return path.join(SESSION_DIR, `${sessionKey(filePath)}.json`);
}

/**
 * The old-name session path for a disk path, or null when there is no distinct
 * old name (uploads, whose key never changed, and the ctrl session, which has
 * its own literal name).
 *
 * "Distinct" is decided HERE, not at each of the three call sites: all of them
 * want the same question answered — is there a SECOND file to migrate, prefer
 * or unlink — and each used to re-derive it as
 * `legacyPath !== null && legacyPath !== sessionPath`. Folding it in also keeps
 * the equality next to its rationale: an `encodeURIComponent` name of an
 * absolute path always contains `%2F`, so it can never equal 64 hex characters,
 * which makes the check belt-and-braces rather than a live case.
 *
 * **TOTAL: an unspellable old name is null, not a throw.** `legacySessionKey`
 * is `encodeURIComponent`, which throws `URIError` on a lone surrogate — and
 * that is the right answer to give here, because a path whose legacy encoding
 * does not exist cannot have a legacy file on disk. Letting it throw instead
 * put a landmine in all three callers, one of which is genuinely severe:
 * `saveSession` derives this AFTER its `atomicWrite`, so the throw reported
 * failure for a session write that had fully succeeded. That is the #1750 class
 * this branch exists to close — a save that worked and said it didn't — and it
 * also falsified `saveDocumentToDisk`'s catch, which tells the user their
 * recovery state was not recorded while the current record sits on disk. The
 * other two: `loadSession` would reject on open, and `deleteSession` (which
 * derives both names outside its per-target `try`) would delete nothing.
 *
 * Narrowed to `URIError` on purpose. Anything else from `path.join` or
 * `sessionPathFor` is unexpected and should still surface.
 */
function legacySessionPath(filePath: string): string | null {
  if (isUploadPath(filePath)) return null;
  let legacyPath: string;
  try {
    legacyPath = path.join(SESSION_DIR, `${legacySessionKey(filePath)}.json`);
  } catch (err) {
    if (!(err instanceof URIError)) throw err;
    return null;
  }
  return legacyPath === sessionPathFor(filePath) ? null : legacyPath;
}

/**
 * Save Y.Doc state + metadata as a session file.
 *
 * `opts.dirty` (#1069): pass true when the doc holds body edits not yet written
 * to disk (callers that know the docId pass `isDirty(docId)`). Consumed on
 * reopen by the restore-vs-reload prompt — a dirty session is the only copy of
 * those edits, so it restores even over a changed source file.
 * Omitted (falsy) → field absent, matching pre-#1069 sessions.
 *
 * `opts.conflict` (#1238): the pending external-conflict flag, if any, so an
 * unresolved keep-vs-reload choice survives a restart. Deliberately an EXPLICIT
 * option rather than a read off `doc` here: on the successful-save path the
 * caller writes the session BEFORE clearing the flag, so a self-read would
 * persist a conflict the save just resolved and re-raise a banner on a clean,
 * in-sync document.
 *
 * `readOnly` is the mirror-image decision: derived HERE off `doc`, never an
 * option — because it is a different KIND of flag from the two above. `dirty`
 * and `conflict` are point-in-time snapshots of a save race that only the
 * caller can take. `readOnly` is static document metadata that `writeDocMeta`
 * already mirrors into the Y.Map in lockstep with the open-docs registry on
 * every open path, so there is no moment at which caller and doc disagree.
 *
 * Given that, deriving once here is the safer half of the trade: `saveSession`
 * rewrites the whole record with no merge, and two call sites
 * (`document-service`'s save-all and the 60s autosave tick) are unconditional
 * loops over every open document — so a tenth call site that forgot to pass the
 * flag would not merely fail to set it, it would erase a correct value on a
 * timer.
 */
export async function saveSession(
  filePath: string,
  format: string,
  doc: Y.Doc,
  opts?: { dirty?: boolean; conflict?: ExternalConflictState },
): Promise<void> {
  let sourceFileMtime = 0;
  // Upload paths have no disk file — skip stat
  if (!isUploadPath(filePath)) {
    try {
      const stat = await fs.stat(filePath);
      sourceFileMtime = stat.mtimeMs;
    } catch {
      // File may not exist yet (new doc)
    }
  }

  await ensureSessionDirReady();

  // No await between the snapshot and `atomicWrite`: its per-path queue orders
  // renames by call, so call order must be snapshot order.
  const state = Y.encodeStateAsUpdate(doc);
  const ydocState = Buffer.from(state).toString("base64");

  const readOnly = doc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_READ_ONLY) === true;

  const data: SessionData = {
    filePath,
    format,
    ydocState,
    sourceFileMtime,
    lastAccessed: Date.now(),
    modelRevision: DOCUMENT_MODEL_REVISION,
    ...(opts?.dirty ? { dirty: true } : {}),
    ...(opts?.conflict ? { conflict: opts.conflict } : {}),
    // Conditional spread, not `readOnly`, so a writable document's record stays
    // byte-identical to the shape it had before this field existed.
    ...(readOnly ? { readOnly: true } : {}),
    // #2360 (ownership on): only a lit build marks the file; see `restoreYDoc`.
    ...(clientWritesUndoneGrant() ? { threadFieldsTrusted: true as const } : {}),
  };

  await atomicWrite(sessionPathFor(filePath), JSON.stringify(data), SESSION_FILE_WRITE);

  // One-shot #1750 migration, ORDERED AFTER the successful write: a failed
  // new-key save must leave the old file intact, or an ENOSPC destroys the only
  // record. `loadSession` deliberately does not delete the loser at load time —
  // a "successful load" is only a successful `JSON.parse`, and a record whose
  // `ydocState` is corrupt parses fine and throws later in `restoreYDoc`.
  const legacyPath = legacySessionPath(filePath);
  if (legacyPath !== null) {
    await fs.unlink(legacyPath).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") {
        console.error("[Tandem] Failed to remove migrated session", legacyPath, err);
      }
    });
  }
}

/**
 * What `loadSessionWithPath` returns: the mtime-winning record alongside the
 * absolute path it was actually read from, plus the migration loser as a
 * fallback candidate when it also parsed. `null` when neither file exists.
 *
 * The path rides along because the quarantine must rename the file that was
 * actually parsed — post-#1750 arbitration picks between two names, and a
 * second resolver called later could pick a different winner if the mtimes
 * moved between the two reads. `{ session, path }`, not a standalone
 * resolver.
 */
export interface LoadedSession {
  session: SessionData;
  path: string;
  fallback?: { session: SessionData; path: string };
}

/**
 * Load a session file if it exists, reporting which file won.
 *
 * Reads BOTH the current (`docHash`) name and the pre-#1750
 * `encodeURIComponent` name; when both exist the newer file MTIME wins. The
 * loser is not deleted here — see `saveSession`, which removes the old name
 * only after a successful write under the new one. Until then every load pays
 * one extra `stat`, which is fine for a one-shot window.
 *
 * Each candidate's read+parse is INDEPENDENTLY guarded: a winner that parses
 * alongside a fallback that is `{` keeps the winner, and the unparseable
 * fallback is quarantined and simply absent from the result. One `try`
 * around both reads would lose a good winner.
 */
export async function loadSessionWithPath(filePath: string): Promise<LoadedSession | null> {
  const currentPath = sessionPathFor(filePath);
  const legacyPath = legacySessionPath(filePath);
  let sessionPath = currentPath;
  if (legacyPath !== null) {
    const [current, legacy] = await Promise.all([mtimeOf(currentPath), mtimeOf(legacyPath)]);
    if (legacy !== null && (current === null || legacy > current)) {
      sessionPath = legacyPath;
    }
  }
  const loserPath = sessionPath === currentPath ? legacyPath : currentPath;

  const winner = await readSessionFile(sessionPath, filePath);
  if (winner.ok) {
    if (loserPath === null) return { session: winner.session, path: sessionPath };
    const loser = await readSessionFile(loserPath, filePath);
    if (loser.ok) {
      return {
        session: winner.session,
        path: sessionPath,
        fallback: { session: loser.session, path: loserPath },
      };
    }
    if (loser.reason === "unparseable") {
      await quarantineSession(loserPath, { documentName: path.basename(filePath) });
    }
    return { session: winner.session, path: sessionPath };
  }

  // The winner did not read. Quarantine it when it is corrupt JSON (a rename,
  // not the old unlink — the evidence stays on disk for 30 days), then try
  // the loser's JSON once before giving up.
  //
  // An unparseable winner is quarantined, dropped, and the fallback is
  // PROMOTED into `session`/`path` with no `fallback` in the result: the
  // declared type has no representation for "winner absent, fallback
  // present", so promotion is the only consistent reading. The promoted
  // record returns through here as an ordinary winner and re-enters
  // `sessionModelIsStale` and the `sourceFileChanged`/`dirty` gates in the
  // caller — which is why the SyntaxError fallback IS gated.
  //
  // This supersedes the old one-directional fallback (legacy-unreadable tries
  // current, never the reverse): that asymmetry belonged to the unlink world,
  // where falling back to a surviving legacy record on every load would
  // resurrect a superseded record indefinitely. Here the corrupt winner is
  // renamed away first, so a promoted loser is the only candidate left, not
  // a resurrection — and promotion happens ONLY on that axis. For a
  // missing/unreadable winner (notably EACCES under an AV lock, the #1599
  // shape) nothing is renamed away, so consulting the loser would restore a
  // superseded legacy record with `restored: true`; like the old code, fall
  // to disk instead. That includes the torn-read race (winner statted, then
  // vanished): a vanished winner is torn state, and disk is the safe answer.
  // Never a third candidate.
  if (winner.reason !== "unparseable") return null;
  await quarantineSession(sessionPath, { documentName: path.basename(filePath) });
  if (loserPath === null) return null;
  const loser = await readSessionFile(loserPath, filePath);
  if (loser.ok) return { session: loser.session, path: loserPath };
  if (loser.reason === "unparseable") {
    await quarantineSession(loserPath, { documentName: path.basename(filePath) });
  }
  return null;
}

/**
 * Load a session file if it exists. Same shape as before — the ~22 call
 * sites (`session.test.ts`, `external-conflict.test.ts`,
 * `unc-guard-ordering.test.ts`, `open.ts`) are untouched; `loadSession`
 * wraps `loadSessionWithPath`.
 */
export async function loadSession(filePath: string): Promise<SessionData | null> {
  const loaded = await loadSessionWithPath(filePath);
  return loaded?.session ?? null;
}

/**
 * Read and parse one session file, or a discriminated failure. Never throws
 * and never quarantines: quarantining needs the per-caller notification opts
 * (`documentId`/`documentName`), so the CALLER decides after inspecting the
 * reason. ENOENT is "missing" (tolerated everywhere); any other non-syntax
 * failure is logged here and reported as "unreadable".
 */
async function readSessionFile(
  sessionPath: string,
  filePath: string,
): Promise<
  | { ok: true; session: SessionData }
  | { ok: false; reason: "missing" | "unparseable" | "unreadable" }
> {
  try {
    const content = await fs.readFile(sessionPath, "utf-8");
    const data = JSON.parse(content) as SessionData;
    // **The caller's path wins over the stored one (#1417).** This record was
    // found at `sessionKey(filePath)`, so `filePath` is the authoritative
    // identity of the document; `data.filePath` is an unvalidated string from a
    // bare `JSON.parse` that a tampered session file controls outright, and
    // `sourceFileChanged` used to `stat` it. Overwriting deletes that untrusted
    // value rather than screening one hostile shape of it — and the two spellings
    // are equivalent by construction, since `sessionKey` normalizes separators,
    // so this cannot change which document is restored. `narrowConflict` below
    // is the same don't-trust-loadSession-fields rule applied to `conflict`.
    // BOTH candidates are sanitized: an unsanitized fallback carrying
    // `filePath: "upload://…"` would short-circuit `sessionModelIsStale`
    // (uploads are exempt) and `sourceFileChanged` (false for uploads) and be
    // cloned over the user's newer disk content whatever its revision.
    data.filePath = filePath;
    return { ok: true, session: data };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, reason: "missing" };
    if (err instanceof SyntaxError) return { ok: false, reason: "unparseable" };
    console.error(`[Tandem] Failed to read session ${sessionPath}:`, err);
    return { ok: false, reason: "unreadable" };
  }
}

/**
 * Quarantine a corrupt session file: rename it to
 * `<name>.json.corrupt.<Date.now()>` and touch the quarantine's mtime to now.
 * Never rejects — a failing quarantine must not re-break the open it runs
 * inside of (the EPERM/EBUSY shape when a second instance or an AV scanner
 * holds the file is the ordinary Windows case, the #1599 race).
 *
 * The single producer of the `session-corrupt` notification (three callers:
 * the open-path recovery, `loadSessionWithPath`'s SyntaxError branch, and
 * `listSessionFilePaths`' parse catch). `open.ts` pushes nothing of its own.
 *
 * Per caller (post-#1750 the session basename is 64 hex and `documentId` is
 * a hash too, so nothing inside here can name the document without `opts`):
 *   - open-path recovery passes `{ documentId, documentName }`: doc-keyed
 *     `session-corrupt:<docId>`, message names the DOCUMENT basename.
 *   - `loadSessionWithPath`'s SyntaxError branch passes `{ documentName }`
 *     (the document basename — `id` is computed in `resolveAndValidatePath`
 *     and never passed down, and `sessionKey` is a different value):
 *     file-keyed `session-corrupt-file:<document basename>`, message names
 *     the document basename.
 *   - `listSessionFilePaths` passes no opts (it reads `data.filePath` out of
 *     the JSON it could not parse): file-keyed on the SESSION basename, and
 *     only there the message names the session file instead.
 *
 * `severity: "warning"` persists in the activity tray, which is a log — so
 * the past-tense wording ("was set aside") is a contract, not style. When
 * the rename itself fails the message carries the failure wording instead
 * ("could not be read; see the server log", never "was set aside").
 *
 * The name's suffix ORDER is the exclusion mechanism: `listSessionFilePaths`
 * filters on `file.endsWith(".json")` alone, so `<key>.json.corrupt.<ts>`
 * is invisible because it does not end in `.json` — while
 * `<key>.corrupt.<ts>.json` would be listed, parsed (it parses; only
 * `ydocState` is bad) and restored as a duplicate of the live path. Do not
 * "keep the extension".
 *
 * `utimes` takes Date objects, NOT `Date.now()`: numeric `utimes` arguments
 * are SECONDS, so a millisecond epoch either throws `EINVAL` (Windows — the
 * swallow below keeps the rename-preserved mtime and the next
 * `cleanupSessions` reaps the quarantine, the opposite failure) or stamps
 * year ~57000 (POSIX — the quarantine is immortal). `rename` preserves
 * mtime, and `cleanupSessions` filters on age only, so without the touch a
 * session last written 31 days ago is quarantined and unlinked by the very
 * next boot; with it the 30-day GC runs from the quarantine (intended).
 *
 * Proceeds regardless of `isStoreReadOnly()`: a rename is not a content
 * write, and a lock-losing second instance renaming a file that is corrupt
 * either way is benign.
 *
 * Delivery bound: `pushNotification` has no server-side dedup and the SSE
 * route has no backlog replay, and `restoreOpenDocuments` runs before the
 * HTTP binds — so for the boot-restore case the toast reaches nobody. The
 * user sees the tab come back with disk content; the record is the
 * `console.error` line plus the `.corrupt.<ts>` file plus the
 * troubleshooting entry. The toast IS delivered for the live paths (Recents,
 * `tandem_open`, a `.corrupt` produced mid-session). A client-visible
 * boot-time carrier is a client change and out of scope.
 *
 * `clearAllSessions` consequence: a file quarantined during its own listing
 * no longer ends in `.json`, so "Clear all" neither deletes nor counts it;
 * it is reclaimed by `cleanupSessions` 30 days from the refreshed mtime.
 * Acceptable (corrupt, invisible to every listing, eventually GC'd).
 *
 * `reportOnly` (open-path recovery when the eviction itself failed): the doc
 * may still hold partial state, so neither the fallback clone nor a rename
 * is safe — but the toast must still fire, and this function is the single
 * producer. Reports with the failure wording without touching the file.
 * (Deviates from the A11 spec's two-field `opts`: the spec's "Fix 1 pushes
 * nothing", "single producer", "file remains on evict failure" and
 * "failure-worded toast" are jointly unsatisfiable without it.)
 */
export async function quarantineSession(
  sessionPath: string,
  opts?: { documentId?: string; documentName?: string; reportOnly?: boolean },
): Promise<void> {
  const sessionBase = path.basename(sessionPath);
  const name = opts?.documentName ?? sessionBase;
  const dedupKey = opts?.documentId
    ? `session-corrupt:${opts.documentId}`
    : `session-corrupt-file:${name}`;
  const namesDocument = opts?.documentId !== undefined || opts?.documentName !== undefined;
  const successMessage = namesDocument
    ? `Recovered ${name} from disk; its unsaved session state could not be read and was set aside.`
    : `A saved session file could not be read and was set aside (${sessionBase}).`;
  const failureMessage = namesDocument
    ? `Recovered ${name} from disk; its unsaved session state could not be read; see the server log.`
    : `A saved session file could not be read (${sessionBase}); see the server log.`;
  const notify = (message: string): void => {
    pushNotification({
      id: generateNotificationId(),
      type: "general-error",
      severity: "warning",
      message,
      ...(opts?.documentId ? { documentId: opts.documentId } : {}),
      dedupKey,
      timestamp: Date.now(),
    });
  };

  if (opts?.reportOnly === true) {
    notify(failureMessage);
    return;
  }

  try {
    const quarantinePath = `${sessionPath}.corrupt.${Date.now()}`;
    await fs.rename(sessionPath, quarantinePath);
    await fs.utimes(quarantinePath, new Date(), new Date());
  } catch (err: unknown) {
    // ENOENT-tolerant: the file vanished mid-flight (a concurrent listing
    // already quarantined it) — nothing corrupt is lying around, so there is
    // nothing to report either.
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    // Logged the way annotations/store.ts does, then swallowed: the open
    // this runs inside of must still resolve.
    console.error("[Tandem] Failed to quarantine corrupt session %s:", sessionPath, err);
    notify(failureMessage);
    return;
  }
  notify(successMessage);
}

/**
 * Narrow a session's carried `conflict` field to a trustworthy
 * `ExternalConflictState` (#1238). `loadSession` is a bare `JSON.parse` with no
 * schema validation, and the restored value is re-published into the Y.Doc and
 * rendered by the client banner, so it must not be taken on trust.
 *
 * `diskChanged` is coerced, not just checked, because it is the discriminator
 * `saveDocumentToDisk` keys its save block on — a missing or non-boolean value
 * would produce a banner that blocks nothing, failing open on exactly the field
 * that matters. An unrecognized `kind` is rejected outright; there is no safe
 * default for a prompt whose copy is chosen by it.
 */
export function narrowConflict(value: unknown): ExternalConflictState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<ExternalConflictState>;
  if (candidate.kind !== "external-edit" && candidate.kind !== "unsaved-restore") return undefined;
  return {
    kind: candidate.kind,
    diskChanged: candidate.diskChanged === true || candidate.kind === "external-edit",
    detectedAt: typeof candidate.detectedAt === "number" ? candidate.detectedAt : Date.now(),
  };
}

/** Restore a Y.Doc from a session's base64-encoded state */
export function restoreYDoc(doc: Y.Doc, session: SessionData): void {
  const state = Buffer.from(session.ydocState, "base64");
  Y.applyUpdate(doc, new Uint8Array(state));
  // #2360 PR A review: the session half of the load sweep. A reply row's
  // `answers` / `inProgress` restored from a file no lit build marked are
  // stripped here, so the envelope's marker cannot vouch for them later. Dark
  // no legitimate row carries them: a file holding none opens no transaction.
  if (!(clientWritesUndoneGrant() && session.threadFieldsTrusted === true)) {
    stripThreadFields(doc);
  }
}

/**
 * Decode a session's `ydocState` into a throwaway scratch doc, for the
 * corrupt-winner fallback path (#1800). Throws on corrupt state exactly the
 * way `restoreYDoc` does — the caller catches and quarantines the fallback's
 * path too.
 *
 * Lives here (not in `documents/open.ts`) so `open.ts` keeps its type-only
 * yjs import and the `open.ts → session/manager.ts` boundary pin stays x1.
 * The caller wraps the clone in `try { … } finally { scratch.destroy(); }`
 * with the destroy in its OWN inner try/catch: a throw out of `finally`
 * would override the restore result and re-break the open.
 */
export function decodeSessionToScratchDoc(session: SessionData): Y.Doc {
  const scratch = new Y.Doc();
  const state = Buffer.from(session.ydocState, "base64");
  Y.applyUpdate(scratch, new Uint8Array(state));
  // #2360 (#2574 review): the fallback clone copies these rows into the live
  // doc, so it takes `restoreYDoc`'s rule: an unmarked (or, dark, any) file's
  // `answers` / `inProgress` are stripped before they can be cloned in.
  if (!(clientWritesUndoneGrant() && session.threadFieldsTrusted === true)) {
    stripThreadFields(scratch);
  }
  return scratch;
}

/** Check if the source file has changed since the session was saved
 *
 * **The screen below is belt-and-braces; the real fix is in `loadSession`
 * (#1417).** This `stat` was the first thing to touch `session.filePath`, which
 * a tampered session file controlled outright — so a record carrying
 * `\\attacker\share\x` performed an SMB handshake on every open-with-restore.
 * `loadSession` now overwrites that field with the caller's validated path, so
 * the value cannot be hostile by the time it arrives here. This function is
 * exported, though, and a hand-built `SessionData` bypasses that, so the screen
 * stays for the exported surface rather than being deleted as unreachable. */
export async function sourceFileChanged(session: SessionData): Promise<boolean> {
  // Uploaded files have no disk path — session is the only truth
  if (isUploadPath(session.filePath)) return false;
  // Treat an unsafe path as "changed": it is the conservative answer, and it
  // routes into the same re-parse-from-disk branch a missing file takes, which
  // re-reads the path the CALLER validated rather than this one.
  if (rejectUnsafeWindowsPrefix(session.filePath) !== null) return true;
  try {
    const stat = await fs.stat(session.filePath);
    return stat.mtimeMs !== session.sourceFileMtime;
  } catch {
    return true; // File doesn't exist — treat as changed
  }
}

/**
 * True when this session was written by a load path that has since been fixed,
 * and re-parsing the source file is strictly better than replaying it (#1448).
 *
 * `ydocState` is a bare `Y.encodeStateAsUpdate` of an ALREADY-parsed document,
 * so a parser fix cannot reach it. Without this check a user who upgrades keeps
 * every defect their pre-fix session baked in for up to `SESSION_MAX_AGE` — the
 * fix ships but never arrives.
 *
 * Two populations are deliberately exempt, because for them the session is the
 * only copy of the content and discarding it is the data loss this whole effort
 * is about:
 *   - `dirty` sessions hold unsaved edits that exist nowhere else.
 *   - `upload://` paths have no disk file to re-read.
 *   - a session carrying an UNRESOLVED conflict is the only record that the
 *     conflict happened. `maybeRestoreSession` carries `session.conflict`
 *     forward precisely because it cannot be re-derived — `saveSession` stats
 *     the file at save time, so `sourceFileMtime` IS the external write's mtime
 *     and `sourceFileChanged` reads false on reopen. Discarding the session
 *     here returns before that carry, which does not defer the conflict, it
 *     destroys it: the keep-vs-reload banner never appears and the next
 *     autosave tick overwrites the external edit. That is the same laundering
 *     the carry exists to prevent, and it costs a user their file, which is a
 *     strictly worse outcome than replaying a stale parse of it. Re-reading is
 *     an improvement, not an emergency; it can wait for the conflict to be
 *     resolved and the next save to re-stamp the revision.
 */
export function sessionModelIsStale(session: SessionData): boolean {
  if (session.dirty === true) return false;
  if (isUploadPath(session.filePath)) return false;
  if (narrowConflict(session.conflict) !== undefined) return false;
  return (session.modelRevision ?? 0) < DOCUMENT_MODEL_REVISION;
}

/** Modification time of a file in ms, or null when it cannot be stat'd. */
async function mtimeOf(p: string): Promise<number | null> {
  try {
    return (await fs.stat(p)).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Set a session's `lastAccessed` to `stamp`, leaving every other field alone.
 *
 * Exists for one caller: `restoreOpenDocuments`, when reopening a document
 * fails for a reason that could clear on its own — an antivirus lock, an
 * unmounted network drive, a file held by another process. Without this the
 * record is frozen at its old timestamp while every session that DID reopen is
 * autosaved forward, so one transient failure pushes the document outside the
 * restore window permanently and it is never retried. Moving the stamp says
 * "this was part of the working set even though it would not open", which is
 * true.
 *
 * **The caller supplies `stamp`, and passes the window anchor rather than
 * `Date.now()`.** This document did not open, so it must not become the anchor
 * the NEXT boot measures every other session against: a restored document
 * writes no session file until `ensureAutoSave`'s first 60s tick, so a crash
 * inside that first minute would otherwise leave the failed session holding the
 * newest stamp on disk and drop the genuinely-restored ones. Taking the value
 * as a parameter also keeps this function free of a clock the tests would have
 * to fake.
 *
 * Three things here are load-bearing and none is obvious:
 *
 * 1. **The path comes from `loadSessionWithPath`, never from `sessionPathFor`.**
 *    Inside the #1750 migration window a document can have a file under BOTH
 *    the hashed and the `encodeURIComponent` name, and `listSessionFilePaths`
 *    picks between them by newer MTIME (`dedupeByFilePath`). `loadSessionWithPath`
 *    applies the same MTIME criterion, so routing through it is what keeps this
 *    bump on the record the restore list actually read. Re-deriving the path
 *    would write the new-key file while the legacy file is the live one — the
 *    bump lands nowhere and the failure this function exists to prevent
 *    recurs, silently.
 * 2. **`atomicWrite`, not `fs.writeFile`.** Every other whole-record session
 *    write in this module is atomic; a torn write here would leave unparseable
 *    JSON where a recoverable document used to be.
 * 3. **It never throws.** The only call site is inside the `catch` of
 *    `restoreOpenDocuments`'s loop, whose sole outer handler is a bare
 *    `.catch` in `index.ts`. A throw escaping here would abandon every session
 *    later in the iteration — one bad file silently costing all the tabs after
 *    it, which is far worse than the single-tab loss this is fixing.
 */
export async function touchSession(filePath: string, stamp: number): Promise<void> {
  try {
    const loaded = await loadSessionWithPath(filePath);
    if (loaded === null) return;
    // Never move a stamp BACKWARDS: `stamp` is the window anchor, and a record
    // already newer than it is one this call has no business aging.
    if (loaded.session.lastAccessed >= stamp) return;
    await atomicWrite(
      loaded.path,
      JSON.stringify({ ...loaded.session, lastAccessed: stamp }),
      SESSION_FILE_WRITE,
    );
  } catch (err) {
    console.error("[Tandem] Failed to refresh session timestamp for %s:", filePath, err);
  }
}

/**
 * Delete a session file.
 *
 * Unlinks BOTH names unconditionally, ENOENT-tolerant on each (#1750). A
 * first-found return would leave an old-name orphan that `listSessionFilePaths`
 * still enumerates, so "Clear all" would appear to work and the document would
 * be back on the next restart.
 *
 * For an upload path `legacySessionPath` returns null and only the one name is
 * unlinked — uploads keep the legacy key, so the two names are the same file.
 */
export async function deleteSession(filePath: string): Promise<void> {
  for (const target of [sessionPathFor(filePath), legacySessionPath(filePath)]) {
    if (target === null) continue;
    try {
      await fs.unlink(target);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        console.error("[Tandem] deleteSession: failed to delete", target, err);
      }
    }
  }
}

/**
 * The stored `readOnly` flag of the session the loader would restore for
 * `filePath` (the newer of its two file names; the other only if that one
 * does not parse), read without the loader's side effects (no quarantine, no
 * notice). `null` when there is no such file or none parses. For a caller that needs only the flag before the real load (#2400).
 */
export async function peekSessionReadOnly(filePath: string): Promise<boolean | null> {
  // The file the loader would restore first. Like the loader, the second is
  // consulted ONLY when the first is corrupt JSON: a first file that cannot be
  // read, or that parses to something that is not a record, restores nothing
  // there, so there is no session whose flag could apply.
  for (const file of await sessionNamesNewestFirst(filePath)) {
    let raw: string;
    try {
      raw = await fs.readFile(file, "utf-8");
    } catch {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return (parsed as { readOnly?: unknown }).readOnly === true;
  }
  return null;
}

/**
 * The session files that exist under `filePath`'s key, in the order
 * {@link loadSessionWithPath} prefers them: the pre-#1750 name first only when
 * it is strictly newer by modification time than the current name.
 */
async function sessionNamesNewestFirst(filePath: string): Promise<string[]> {
  const currentPath = sessionPathFor(filePath);
  const legacyPath = legacySessionPath(filePath);
  const current = await mtimeOf(currentPath);
  const legacy = legacyPath === null ? null : await mtimeOf(legacyPath);
  const names: string[] = [];
  if (current !== null) names.push(currentPath);
  if (legacyPath !== null && legacy !== null) {
    if (current === null || legacy > current) names.unshift(legacyPath);
    else names.push(legacyPath);
  }
  return names;
}

/** What {@link moveSessionFile} did. */
export type SessionMoveResult = "moved" | "absent" | "occupied" | "failed";

/**
 * Move a stored session from one path's key to another's (#2400: a session
 * saved under a Windows 8.3 short spelling, to the long spelling's key).
 *
 * Only into an empty place: when ANY session file exists under `toPath`'s key
 * (either of its two names) nothing is touched and the answer is `occupied`.
 * The file under `fromPath`'s key is hard-linked to `toPath`'s current name
 * and then unlinked. `link` fails if the new name exists, so
 * the move can never overwrite, and the new name appears whole or not at all.
 * If the old name then cannot be removed (retried for about a second), both
 * names are kept and the answer is still `moved`: no record is ever only under
 * a name the open will not read. After a move the
 * stored `filePath` is rewritten to `toPath` through the ordinary session
 * writer (best effort).
 *
 * Both paths are the CALLER's own (screened) spellings. Nothing here lists the
 * directory or reads a stored path. Never throws.
 */
export async function moveSessionFile(
  fromPath: string,
  toPath: string,
): Promise<SessionMoveResult> {
  const to = sessionPathFor(toPath);
  try {
    // Occupied when either name of the new key exists. A legacy-encoded name
    // too long for the filesystem cannot exist, so it reads as absent.
    for (const target of [to, legacySessionPath(toPath)]) {
      if (target !== null && (await fileExists(target))) return "occupied";
    }
    // The old key's session as the loader would pick it: the newer of its two
    // names. It goes to the new key's CURRENT name: a legacy-encoded long
    // path can exceed the filename limit, and the reader accepts the same
    // JSON under both names. An older second name is left behind.
    for (const from of await sessionNamesNewestFirst(fromPath)) {
      if (from === to) continue;
      await fs.link(from, to);
      if (!(await removeOldName(from))) {
        // Both names now hold the same complete session. The open reads the
        // new one; the old one replays to the same document and ages out.
        // Undoing instead would leave it under a name the open does not read,
        // and the first autosave would then take its place.
        console.error(
          "[Tandem] moveSessionFile: moved, but the old name could not be removed and was left behind: %s",
          path.basename(from),
        );
      }
      await restampMovedSession(to, toPath);
      return "moved";
    }
    return "absent";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return "occupied";
    console.error("[Tandem] moveSessionFile: the session was left where it is:", err);
    return "failed";
  }
}

/**
 * Best effort, after a completed move: make the stored `filePath` the new
 * path. Reads already replace it with the caller's path, but the listing
 * (startup restore, Recent sessions, "Clear all") reports the stored one, and
 * `deleteSession` of that stale spelling would compute the old key and remove
 * nothing. An unparseable file is left for the open's own quarantine.
 */
async function restampMovedSession(file: string, filePath: string): Promise<void> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, "utf-8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    await atomicWrite(file, JSON.stringify({ ...parsed, filePath }), SESSION_FILE_WRITE);
  } catch (err) {
    console.error("[Tandem] moveSessionFile: the moved session keeps its old stored path:", err);
  }
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENAMETOOLONG") return false;
    throw err;
  }
}

// --- CTRL_ROOM persistence (chat history) ---

const CTRL_SESSION_KEY = CTRL_ROOM;
let ctrlSnapshotQueue: Promise<void> = Promise.resolve();

function enqueueCtrlSnapshot<T>(task: () => Promise<T>): Promise<T> {
  const result = ctrlSnapshotQueue.then(task, task);
  // A failed snapshot must reject its own caller without poisoning later saves.
  ctrlSnapshotQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function cloneYDoc(doc: Y.Doc): Y.Doc {
  const clone = new Y.Doc();
  Y.applyUpdate(clone, Y.encodeStateAsUpdate(doc));
  return clone;
}

/**
 * Fold any in-flight `chatStream` sidecar entries into their chat rows and
 * delete them (#1340) — the durability half of the sidecar invariant: durable
 * CTRL state never carries a LIVE `chatStream` entry.
 *
 * TOTAL by construction, because this runs on every persist and every restore
 * for all users, whether or not the only streaming producer (the local model) is
 * on: an entry folds
 * only when it is a real `Y.Text` AND its chat row still exists; everything
 * else — an entry whose row the user erased mid-stream (a fold there would
 * durably resurrect a message the user just deleted), or a malformed value
 * from a future/buggy build — is deleted without folding.
 *
 * Runs on snapshot CLONES in the persist path (never mutates live user-visible
 * state) and on the freshly-restored doc in `restoreCtrlDoc` (a snapshot
 * written by a newer or buggy build may carry live entries; without the sweep
 * an orphan `Y.Text` would stay authoritative over its chat row with no
 * collector until the next persist).
 *
 * It is also the ONLY path that sees an ABANDONED entry — a producer that
 * crashed or hung without finalizing emits no further writes — so the sidecar
 * staleness tripwire is reconciled from here, with the ids as found, before
 * anything is folded or deleted.
 */
function foldChatStream(doc: Y.Doc): void {
  const streamMap = doc.getMap(Y_MAP_CHAT_STREAM);
  reconcileStreamSidecars(streamMap.keys());
  if (streamMap.size === 0) return;
  const chatMap = doc.getMap(Y_MAP_CHAT);
  withInternal(doc, () => {
    for (const [id, value] of Array.from(streamMap.entries())) {
      const existing = chatMap.get(id) as Record<string, unknown> | undefined;
      // `length > 0`: an EMPTY `Y.Text` is malformed state, not a streamed
      // empty reply — folding it would blank a chat row holding real text,
      // which is the opposite of what this defensive sweep is for. It falls
      // through to the unconditional delete: drop the sidecar, keep the row.
      if (existing && value instanceof Y.Text && value.length > 0) {
        chatMap.set(id, { ...existing, text: value.toString() });
      }
      streamMap.delete(id);
    }
  });
}

function pruneCtrlDocumentNames(doc: Y.Doc): void {
  const referencedDocumentIds = new Set<string>();
  doc.getMap(Y_MAP_CHAT).forEach((value) => {
    const documentId = (value as { documentId?: unknown } | null)?.documentId;
    if (typeof documentId === "string" && documentId) referencedDocumentIds.add(documentId);
  });

  const documentNames = doc.getMap(Y_MAP_CHAT_DOCUMENT_NAMES);
  for (const [id, value] of documentNames.entries()) {
    if (!referencedDocumentIds.has(id) || typeof value !== "string") {
      documentNames.delete(id);
      continue;
    }
    const fileName = path.basename(value.replace(/\\/g, "/")).trim();
    if (!fileName) documentNames.delete(id);
    else if (fileName !== value) documentNames.set(id, fileName);
  }
}

async function persistCtrlSnapshot(doc: Y.Doc): Promise<void> {
  await ensureSessionDirReady();

  // Fold in-flight streamed text into the chat rows BEFORE pruning/encoding,
  // so a crash mid-stream durably keeps the last-flushed text and the file
  // never contains a live chatStream entry (#1340). Snapshot-only, like the
  // prunes below — the live doc's sidecar is finalized by its producer.
  foldChatStream(doc);

  // Prune the snapshot, never the live CTRL doc. User-visible deletions must not
  // happen until the corresponding atomic write has succeeded.
  const chatMap = doc.getMap(Y_MAP_CHAT);
  const entries: Array<{ id: string; timestamp: number }> = [];
  chatMap.forEach((value, key) => {
    const msg = value as { timestamp: number };
    entries.push({ id: key, timestamp: msg.timestamp });
  });
  if (entries.length > 200) {
    entries.sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
    const toDelete = entries.slice(0, entries.length - 200);
    withInternal(doc, () => {
      for (const entry of toDelete) chatMap.delete(entry.id);
    });
  }

  // Defense in depth: durable metadata is restricted to basename-only names
  // for documents referenced by retained chat messages.
  withInternal(doc, () => pruneCtrlDocumentNames(doc));
  dropPublishedOwnership(doc);

  const state = Y.encodeStateAsUpdate(doc);
  const ydocState = Buffer.from(state).toString("base64");
  // #1123 A2: the local period's server-written record (chat classes, the
  // owed-at-switch set, whether a period is open), captured HERE — inside the
  // queued step, against the rows this snapshot keeps — so a row and its
  // class are saved and lost together. Undefined with the flag off, so a dark
  // build writes exactly what master writes.
  const localPeriod = localPeriodRecordFor(new Set(chatMap.keys()));
  const data = {
    ydocState,
    lastAccessed: Date.now(),
    ...(localPeriod ? { localPeriod } : {}),
    // #2360 (ownership on): the chat side of the load sweep. Only a lit build
    // marks the file, and only a lit build's CTRL doc undoes client writes, so
    // a marked file's `settles` / `superseded` were written by the server.
    // Dark, absent: the file is byte-identical to before.
    ...(clientWritesUndoneGrant() ? { chatSettlesTrusted: true } : {}),
  };
  const sessionPath = path.join(SESSION_DIR, `${CTRL_SESSION_KEY}.json`);
  await atomicWrite(sessionPath, JSON.stringify(data), SESSION_FILE_WRITE);
}

/** Save the CTRL_ROOM Y.Doc (chat history) */
export async function saveCtrlSession(doc: Y.Doc): Promise<void> {
  // Reserve queue order before taking the snapshot. A save called after a
  // queued clear therefore cannot encode the pre-clear live map.
  return enqueueCtrlSnapshot(async () => {
    const snapshot = cloneYDoc(doc);
    await persistCtrlSnapshot(snapshot);
  });
}

/**
 * Durably clear the chat IDs visible when the request began. The live CRDT is
 * unchanged until the cloned CTRL snapshot is atomically on disk. Messages
 * arriving while the request waits in the queue are retained.
 */
export async function clearCtrlChatDurably(doc: Y.Doc): Promise<number> {
  const liveChat = doc.getMap(Y_MAP_CHAT);
  const capturedIds = Array.from(liveChat.keys());
  // Enqueue synchronously after capturing the request's IDs. Both cloning and
  // persistence happen inside this shared queue; later saves cannot overtake.
  return enqueueCtrlSnapshot(async () => {
    const snapshot = cloneYDoc(doc);
    const snapshotChat = snapshot.getMap(Y_MAP_CHAT);
    const snapshotStream = snapshot.getMap(Y_MAP_CHAT_STREAM);
    withInternal(snapshot, () => {
      for (const id of capturedIds) {
        snapshotChat.delete(id);
        // Belt-and-braces (#1340). `foldChatStream` already cannot resurrect
        // the row — it re-`set`s only when `existing && value instanceof Y.Text`
        // and `snapshotChat.delete(id)` above ran first, in this same
        // transaction — so this delete is REDUNDANT with that `existing &&`
        // guard. Kept so the clone never carries an entry for an erased id even
        // if the guard is ever loosened; it is hygiene, not a data-loss gate.
        if (snapshotStream.has(id)) snapshotStream.delete(id);
      }
    });
    await persistCtrlSnapshot(snapshot);
    // The cleared rows' classes go with them (#1123 A2): a same-key re-add
    // after Clear chat is a new row.
    forgetChatRows(capturedIds);
    // And their per-message owners (#2358, the chat owners PR, R3.6, R7.5):
    // the same captured ids, through the seam.
    noteChatRowsDeleted(capturedIds);
    // And their delivery rounds (#2358, the delivery-rounds PR, R3.2):
    // dropped, never closed, on a Clear chat only. A no-op while rounds are
    // not keyed.
    dropMessageDeliveryRounds(capturedIds);
    const liveStream = doc.getMap(Y_MAP_CHAT_STREAM);
    withInternal(doc, () => {
      for (const id of capturedIds) {
        liveChat.delete(id);
        // A clear racing an in-flight stream must not leave an orphan Y.Text;
        // updateClaudeChatMessage's !existing guard then keeps later flushes
        // no-ops (and deletes any entry a mid-race flush recreated).
        if (liveStream.has(id)) liveStream.delete(id);
      }
      // Recompute from the current live map so messages that arrived while
      // the snapshot persisted retain their filename metadata. This also
      // clears legacy orphan metadata when chat was already empty.
      pruneCtrlDocumentNames(doc);
    });
    return capturedIds.length;
  });
}

/** Load the CTRL_ROOM session if it exists */
export async function loadCtrlSession(): Promise<string | null> {
  const sessionPath = path.join(SESSION_DIR, `${CTRL_SESSION_KEY}.json`);
  ctrlChatSettlesTrustedOnDisk = false;
  try {
    const content = await fs.readFile(sessionPath, "utf-8");
    const data = JSON.parse(content);
    // #1123 A2: the local period's record is loaded BEFORE the caller restores
    // the rows, so a restored row is never classed afresh. Ignored with the
    // flag off (a dark build rewrites the file without it, R2.5).
    loadLocalPeriodRecord(data?.localPeriod);
    // #2360: read before the caller restores the rows (`restoreCtrlDoc`).
    ctrlChatSettlesTrustedOnDisk = data?.chatSettlesTrusted === true;
    return data.ydocState ?? null;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (err instanceof SyntaxError) {
      // Stays `unlink`, deliberately NOT quarantined like document sessions:
      // the ctrl record is small and rebuilt from defaults on the next save,
      // so a 30-day quarantine would preserve nothing worth diagnosing.
      // (Kept distinct so /simplify does not "align" it with quarantineSession.)
      console.error(`[Tandem] Corrupted ctrl session ${sessionPath}, removing:`, err.message);
      await fs.unlink(sessionPath).catch((unlinkErr) => {
        console.error(
          `[Tandem] Failed to remove corrupted ctrl session ${sessionPath}:`,
          unlinkErr,
        );
      });
      return null;
    }
    console.error(`[Tandem] Failed to read ctrl session:`, err);
    return null;
  }
}

/** Restore a CTRL_ROOM Y.Doc from base64 state. Sweeps any live `chatStream`
 *  entries the snapshot carried (fold-or-delete) — the write side keeps them
 *  out of durable files, but a blind `applyUpdate` of a foreign/future
 *  snapshot must not import an orphan sidecar entry that stays authoritative
 *  over its chat row with no collector (#1340). */
export function restoreCtrlDoc(doc: Y.Doc, base64State: string): void {
  const state = Buffer.from(base64State, "base64");
  Y.applyUpdate(doc, new Uint8Array(state));
  // #2360 PR A review: FIRST after the apply, so a throw in a later step can
  // never leave forged `settles` / `superseded` in place for the next lit
  // persist to mark trusted.
  stripUntrustedChatSettles(doc);
  foldChatStream(doc);
  clearChatDelivered(doc);
  dropPublishedOwnership(doc);
}

/**
 * Whether the CTRL session file last read (`loadCtrlSession`) was marked
 * `chatSettlesTrusted` (#2360). Reset by every read; false when no file.
 */
let ctrlChatSettlesTrustedOnDisk = false;

/**
 * The chat half of #2360's load sweep (`docs/plans/2360-thread-replies.md` §3,
 * "Chat has the same gap"). `settles` and `superseded` are server-only and
 * written only with ownership on, but the CTRL chat undo is flag-gated too, so
 * while dark a client could save a Claude row carrying them into the session,
 * and it would count at the first lit boot. So on restore both are stripped
 * from every row, unless ownership is on AND the file was marked by a lit
 * build. Dark, no legitimate row carries them: a file holding none opens no
 * transaction and changes nothing. (`replyTo` cannot be stripped, being
 * legitimate data dark; it is a flip-blocker row.)
 */
function stripUntrustedChatSettles(doc: Y.Doc): void {
  if (clientWritesUndoneGrant() && ctrlChatSettlesTrustedOnDisk) return;
  const chatMap = doc.getMap(Y_MAP_CHAT);
  const stale: string[] = [];
  chatMap.forEach((value, key) => {
    if (typeof value !== "object" || value === null) return;
    if (Object.hasOwn(value, "settles") || Object.hasOwn(value, "superseded")) stale.push(key);
  });
  if (stale.length === 0) return;
  withInternal(doc, () => {
    for (const key of stale) {
      const {
        settles: _settles,
        superseded: _superseded,
        ...rest
      } = chatMap.get(key) as ChatMessage;
      chatMap.set(key, rest);
    }
  });
}

/** Forget the last CTRL file's trust mark (tests). */
export function resetCtrlChatSettlesTrustForTests(): void {
  ctrlChatSettlesTrustedOnDisk = false;
}

/**
 * Keep the server's published ownership state out of durable CTRL state
 * (#2358 PR 5d): the composer summary (`Y_MAP_OWNERSHIP_SUMMARY`, PR 5a-3)
 * and the per-message facts (`Y_MAP_OWNERSHIP_CHAT`) describe this process's
 * sessions and clocks, which a restart forgets. Saved, a later run would show
 * them until its first publish, and a dark run (which never publishes) would
 * show them for good: the editor reads no flag of its own. Run on the
 * snapshot clone before encoding and on a restored doc (for a snapshot a
 * lit build already wrote). Neither key is ever present on a dark build's
 * own snapshot, so there it opens no transaction and changes no byte.
 */
function dropPublishedOwnership(doc: Y.Doc): void {
  const awareness = doc.getMap(Y_MAP_USER_AWARENESS);
  if (!awareness.has(Y_MAP_OWNERSHIP_SUMMARY) && !awareness.has(Y_MAP_OWNERSHIP_CHAT)) return;
  withInternal(doc, () => {
    awareness.delete(Y_MAP_OWNERSHIP_SUMMARY);
    awareness.delete(Y_MAP_OWNERSHIP_CHAT);
  });
}

/**
 * Drop every chat row's `delivered` stamp on restore (#2064). It says "a cursor
 * poll handed this out in THIS process", and the editor's pickup row reads it as
 * "your AI has your message". Restored, it would claim that of a message no
 * running model has — the delivery registry it described is gone — so the row
 * would never say "waiting" and the Claude Code offer would never show. `read`
 * is kept: it is the inbox's own durable state.
 */
function clearChatDelivered(doc: Y.Doc): void {
  const chatMap = doc.getMap(Y_MAP_CHAT);
  const stale: string[] = [];
  chatMap.forEach((value, key) => {
    if (typeof value === "object" && value !== null && "delivered" in value) stale.push(key);
  });
  if (stale.length === 0) return;
  withInternal(doc, () => {
    for (const key of stale) {
      const { delivered: _delivered, ...rest } = chatMap.get(key) as ChatMessage;
      chatMap.set(key, rest);
    }
  });
}

/**
 * Scan the session directory for document sessions that can be restored.
 * Skips the ctrl session, upload:// paths, and corrupt files.
 * Returns file paths sorted by most recently accessed first.
 */
/**
 * One restorable document session, as `listSessionFilePaths` reports it.
 *
 * Named rather than inline because `documents/open.ts`'s `openFromRestore`
 * derives its parameter from it with `Pick`. Losing `readOnly` on the restore
 * path is a bug that has shipped (#1591), and two independently-written
 * structural types are exactly how it comes back: the caller destructures the
 * fields it remembers, the callee declares the fields it remembers, and
 * nothing makes them disagree out loud.
 */
export interface SessionFileEntry {
  filePath: string;
  lastAccessed: number;
  readOnly: boolean;
  /**
   * True when this session is the only copy of something the user has not
   * written to disk — `dirty` body edits, or an unresolved external conflict
   * carried across the restart.
   *
   * Exposed here because `restoreOpenDocuments` bounds which sessions it
   * reopens, and this is the carve-out that bound must never apply to. Both
   * facts live in `SessionData` and were read by the scan already; before this
   * they were dropped on the floor here, so the bound had no way to see them
   * and would have silently discarded exactly the session `closeDocumentById`
   * deliberately KEEPS for holding unsaved work.
   *
   * One flag rather than re-exporting `dirty` and `conflict` separately: every
   * consumer wants the same question answered — must this be restored
   * regardless of anything else — and two fields invite a caller to check one.
   */
  holdsUnsavedWork: boolean;
}

/** A `SessionFileEntry` still carrying the filename it came from, for the
 *  MTIME-keyed migration dedupe. Never leaves this module. */
interface RawSessionFileEntry extends SessionFileEntry {
  file: string;
}

export async function listSessionFilePaths(): Promise<SessionFileEntry[]> {
  try {
    // Create-only (0700 if missing); tightening an existing dir is the boot
    // hook's and the first save's job, not every listing's.
    await fs.mkdir(SESSION_DIR, { recursive: true, mode: 0o700 });
    const files = await fs.readdir(SESSION_DIR);
    const results: RawSessionFileEntry[] = [];

    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      // Skip ctrl session. Keyed on the LITERAL name `saveCtrlSession` writes
      // (`CTRL_SESSION_KEY = CTRL_ROOM = "__tandem_ctrl__"`, encode-invariant).
      // #1750 rehashed DOCUMENT keys only — the ctrl session deliberately keeps
      // its literal name, so this stays literal too.
      if (file === `${encodeURIComponent(CTRL_ROOM)}.json`) continue;

      try {
        const raw = await fs.readFile(path.join(SESSION_DIR, file), "utf-8");
        const data = JSON.parse(raw) as SessionData;
        if (!data.filePath || isUploadPath(data.filePath)) continue;
        // Same screen as `sourceFileChanged` (#1417): these strings come off
        // disk and are handed to restore callers that will open them. Those
        // callers validate too, so this is defence in depth — but keeping an
        // unsafe path out of the restore list entirely is cheaper than relying
        // on every future consumer of this list to re-check.
        const unsafe = rejectUnsafeWindowsPrefix(data.filePath);
        if (unsafe !== null) {
          // Logged, not silently dropped: this list is what the restore UI
          // shows, so a session vanishing from it with no explanation looks
          // like data loss to the user and like nothing at all to whoever is
          // debugging it.
          console.error(`[Tandem] Omitting session ${file} from restore list: ${unsafe}`);
          continue;
        }
        results.push({
          file,
          filePath: data.filePath,
          // Narrowed like the two fields below, and for a sharper reason than
          // either: `partitionByRestoreWindow` folds this across every session
          // with `Math.max`, so ONE record holding `{}`, `[1,2]` or `"never"`
          // makes `newest` NaN — and every `newest - lastAccessed <= WINDOW`
          // comparison against NaN is false. The whole working set silently
          // fails to reopen and only `holdsUnsavedWork` records survive: the
          // exact "one tab back instead of eight" failure the reduce and the
          // clamp were written to prevent, reached through the operand instead.
          // `?? 0` alone does not catch it — only `null`/`undefined` are.
          lastAccessed:
            typeof data.lastAccessed === "number" && Number.isFinite(data.lastAccessed)
              ? data.lastAccessed
              : 0,
          // Strict `=== true`, same don't-trust-a-bare-`JSON.parse` rule as
          // `narrowConflict`: this value comes off disk and decides whether the
          // restored tab is writable, so `"true"`, `1` or `{}` must all restore
          // writable rather than truthily locking a document the user can edit.
          // Absent → false, which is every record written before this field
          // existed, and every writable document today.
          readOnly: data.readOnly === true,
          // Both halves are narrowed, for the same don't-trust-a-bare-
          // `JSON.parse` reason as `readOnly` above — and here the cost of
          // being loose is specific: this flag is the ONE exemption from
          // `restoreOpenDocuments`'s window, so a record that satisfies it
          // is reopened and re-autosaved on every boot forever, which is the
          // immortal-session cycle that bound exists to break. `!= null`
          // would hand that exemption to `{}`, `0` or `"resolved"`, so
          // `conflict` goes through `narrowConflict` — the same predicate
          // `sessionModelIsStale` already uses — and `dirty` gets `=== true`.
          holdsUnsavedWork: data.dirty === true || narrowConflict(data.conflict) !== undefined,
        });
      } catch (err) {
        // The boot sweep never reaches loadSession for an unparseable file —
        // its own JSON.parse throws first — so without this third quarantine
        // caller the corrupt-JSON class still silently loses the tab at
        // startup. Stays BROAD: ENOENT/EACCES on a file that vanished
        // mid-sweep must still `continue`; only the quarantine is
        // SyntaxError-gated. NOTE the absolute path: `file` is a bare
        // `readdir` name, and passing it would resolve against cwd, ENOENT,
        // and be swallowed by the tolerance below into a silent no-quarantine.
        // This list has three callers (restoreOpenDocuments,
        // listSessionsMetadata, clearAllSessions), so a Recents refresh can
        // quarantine mid-session — a live, deliverable toast path, and why a
        // quarantine can originate from a listing, not only from an open.
        if (err instanceof SyntaxError) {
          await quarantineSession(path.join(SESSION_DIR, file));
        }
        console.error(`[Tandem] Skipping unreadable session file ${file}:`, err);
      }
    }

    const deduped = await dedupeByFilePath(results);
    // The sort keeps `lastAccessed`; the dedupe above uses file MTIME. The two
    // clocks answer different questions — "when did the user last touch this
    // document" versus "which of these two files was written more recently" —
    // and the migration criterion has to be the same one `loadSession` uses.
    deduped.sort((a, b) => b.lastAccessed - a.lastAccessed);
    return deduped.map(({ file: _file, ...entry }) => entry);
  } catch (err) {
    console.error("[Tandem] Failed to read session directory:", err);
    return [];
  }
}

/**
 * Collapse records that describe the same `filePath` to one, keeping the file
 * with the newer MTIME — the same criterion `loadSession`'s migration uses, so
 * the restore list and the restore itself cannot pick different records and
 * restore with the loser's `readOnly` (#1591's class).
 *
 * Duplicates exist only inside the #1750 migration window, so the `stat` is
 * LAZY: groups of one are passed through untouched. The session directory is
 * bounded only by the 30-day GC, and an unconditional per-file stat would be a
 * permanent boot cost for a one-shot need.
 */
async function dedupeByFilePath(entries: RawSessionFileEntry[]): Promise<RawSessionFileEntry[]> {
  const groups = new Map<string, RawSessionFileEntry[]>();
  for (const entry of entries) {
    const group = groups.get(entry.filePath);
    if (group) group.push(entry);
    else groups.set(entry.filePath, [entry]);
  }
  const out: RawSessionFileEntry[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      out.push(group[0]);
      continue;
    }
    let best = group[0];
    let bestMtime = (await mtimeOf(path.join(SESSION_DIR, best.file))) ?? -1;
    for (const candidate of group.slice(1)) {
      const mtime = (await mtimeOf(path.join(SESSION_DIR, candidate.file))) ?? -1;
      if (mtime > bestMtime) {
        best = candidate;
        bestMtime = mtime;
      }
    }
    out.push(best);
  }
  return out;
}

/** Metadata for a single persisted document session, surfaced in the Sessions UI. */
export interface SessionMetadata {
  filePath: string;
  /** Last-accessed timestamp (ms since epoch) from the session record. */
  lastAccessed: number;
  /** Count of live (non-tombstoned) annotations in the durable envelope, 0 if none. */
  annotationCount: number;
}

/**
 * Count live annotations for a document path by reading its durable annotation
 * envelope (`<docHash>.json`). Tombstones and replies don't count. Returns 0 if
 * the envelope is missing, corrupt, or a future schema version — the count is a
 * best-effort UI hint, never load-bearing.
 */
async function annotationCountForPath(filePath: string): Promise<number> {
  const hash = docHash(filePath);
  const envelopePath = path.join(getAnnotationsDir(), `${hash}.json`);
  let raw: string;
  try {
    raw = await fs.readFile(envelopePath, "utf-8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[Tandem] annotationCountForPath: failed to read", envelopePath, err);
    }
    return 0;
  }
  const parsed = parseAnnotationDoc(raw);
  if (!parsed.ok) return 0;
  return parsed.doc.annotations.length;
}

/**
 * List persisted document sessions with display metadata for the Sessions UI:
 * file path, last-accessed time, and live annotation count. Sorted most
 * recently accessed first (inherits ordering from `listSessionFilePaths`).
 */
export async function listSessionsMetadata(): Promise<SessionMetadata[]> {
  const sessions = await listSessionFilePaths();
  return Promise.all(
    sessions.map(async ({ filePath, lastAccessed }) => ({
      filePath,
      lastAccessed,
      annotationCount: await annotationCountForPath(filePath),
    })),
  );
}

/**
 * Delete every persisted document session (the "Clear all" action). The
 * CTRL_ROOM chat session and upload:// sessions are preserved — only the
 * document sessions surfaced in the UI are removed. Returns the count deleted.
 * No-op in read-only mode.
 */
export async function clearAllSessions(): Promise<number> {
  if (isStoreReadOnly()) return 0;
  const sessions = await listSessionFilePaths();
  let deleted = 0;
  for (const { filePath } of sessions) {
    await deleteSession(filePath);
    deleted++;
  }
  return deleted;
}

/**
 * The boot-time age-out of per-document annotation files (#318, #2009).
 *
 * Only `<64-hex>.json` and `upload_<id>.json` are considered; `.corrupt.*`,
 * `.future`, `.partial.*` and `store.lock` have their own lifecycles. A file
 * whose mtime is within `SESSION_MAX_AGE` (the 30-day cutoff `cleanupSessions`
 * uses) is skipped. A stale one is classified by `classifyStaleEnvelope`:
 *
 *   - **unlinked**, as it always was, unless it holds a deterministic-id
 *     tombstone still in force;
 *   - **trimmed** to those tombstones otherwise (#2009). The tutorial injector
 *     and the Word import re-mint the same ids, so the tombstone is the only
 *     memory that the user deleted the item; unlinking the whole file brought
 *     the tutorial seeds back every 30 untouched days;
 *   - **kept** when it is already that trimmed file (no write every 30 days),
 *     or when this process cannot rewrite it.
 *
 * Gates: in read-only mode (another instance holds `store.lock`) the sweep
 * touches nothing, like compaction, the temp reaper and the backup sweep. A
 * rewrite also needs `isStoreLockHeld()`: with the store feature off nothing
 * may be written, and after `acquireStoreLock` threw nothing shows that no
 * peer is writing, so a trimmable file is kept rather than rewritten or
 * unlinked. The unlink of an
 * unprotected file keeps its old gate (not read-only), because deleting it is
 * what every earlier build did.
 *
 * Growth bound: a trimmed file is never unlinked while its tombstones are in
 * force, so one small file stays per document path (never per upload) where
 * the user deleted a tutorial seed or a hash-form imported Word comment and
 * never brought it back — at most four tombstones for `welcome.md`, one per
 * distinct deleted comment or reply for an imported document. A document
 * deleted from disk keeps its file (the sweep never stats `meta.filePath`, by
 * design: `short-name-open.test.ts` pins that it names no stored path; the
 * rewrite's content carries `meta.filePath`, which that pin would flag if its
 * fixture were stale and trimmable, but the path must stay for rename
 * recovery). A kept file does not block rename recovery onto its path:
 * recovery treats a row-less file as vacant, keeps its tombstones beside the
 * recovered rows, and never lets one outrank a candidate with rows.
 *
 * Every write is awaited before this resolves: `index.ts` awaits the sweep
 * before restore reads the envelopes (#334).
 */
export async function cleanupOrphanedAnnotationFiles(): Promise<SweepCounts> {
  const counts: SweepCounts = { cleaned: 0, trimmed: 0, kept: 0, raced: 0, failed: 0 };
  if (isStoreReadOnly()) return counts;
  const dir = getAnnotationsDir();
  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT")
      console.error("[Tandem] Failed to read annotations directory:", err);
    return counts;
  }

  // Fan out so this isn't O(N) serial syscalls on startup. Distinct files have
  // distinct hashes, so the rewrites never share a store write queue.
  const now = Date.now();
  const results = await Promise.all(
    files
      .filter((file) => ENVELOPE_FILENAME_RE.test(file))
      .map((file) => sweepOneEnvelope(dir, file, now)),
  );
  for (const result of results) if (result !== "skipped") counts[result]++;
  return counts;
}

interface SweepCounts {
  cleaned: number;
  trimmed: number;
  kept: number;
  raced: number;
  failed: number;
}

type SweepResult = keyof SweepCounts | "skipped";

/** What the boot sweep does with one stale envelope. */
export type StaleEnvelopeAction = "unlink" | "keep" | { trim: AnnotationDocV1; bytes: string };

/**
 * Classify one stale envelope from its name and bytes. Pure; the order is the
 * contract (#2009):
 *
 *   1. `upload_*`: unlink. Upload and scratchpad ids are random, uploads are
 *      not restored, and a kept upload tombstone could never be read again.
 *   2. Neither id prefix anywhere in the text: unlink without parsing (so the
 *      corrupt fixtures elsewhere add no log noise).
 *   3. Unparseable or a future schema: unlink, as before.
 *   4. A partial parse that skipped an ANNOTATION row: unlink, as before. That
 *      row may be a replayed seed overriding a tombstone, which this build
 *      cannot see. Skipped replies alone do not matter: the trimmed file drops
 *      every reply, as deletion would, so no `.partial.` copy is kept (#1791).
 *   5. No deterministic tombstone in force (`deterministicTombstonesToKeep`,
 *      which reads an old-format envelope conservatively): unlink.
 *   6. The trimmed bytes equal the file: keep. Otherwise trim.
 */
export function classifyStaleEnvelope(file: string, raw: string): StaleEnvelopeAction {
  if (file.startsWith("upload_")) return "unlink";
  if (
    !raw.includes(`"${TUTORIAL_ANNOTATION_PREFIX}`) &&
    !raw.includes(`"${IMPORT_ANNOTATION_ID_PREFIX}`)
  )
    return "unlink";
  const parsed = parseAnnotationDoc(raw);
  if (!parsed.ok || parsed.skipped.annotations > 0) return "unlink";
  const doc = parsed.doc;
  const kept = deterministicTombstonesToKeep(doc);
  if (kept.length === 0) return "unlink";

  const { filePath, lastUpdated, contentHash, keyIdentity } = doc.meta;
  // Only what a row-less file can vouch for. `threadAnswersTrusted` vouched for
  // reply rows that are gone; `contentHash` lets rename recovery carry the
  // tombstones to a moved document. `docHash` is the filename: the storage key.
  const trim: AnnotationDocV1 = {
    schemaVersion: SCHEMA_VERSION,
    docHash: file.slice(0, -".json".length),
    meta: { filePath, lastUpdated, contentHash, keyIdentity },
    annotations: [],
    tombstones: kept,
    replies: [],
  };
  const bytes = JSON.stringify(trim);
  return bytes === raw ? "keep" : { trim, bytes };
}

/**
 * The tombstones of deterministic ids (`isDeterministicAnnotationId`) still in
 * force: no row that the merge could place on the tombstone's key at a rev the
 * tombstone does not beat (`tombstoneDeletesRow`). Settings > Replay tutorial
 * re-mints a seed above its tombstone and the ledger keeps the tombstone, so
 * keeping it alone would delete the replayed seed for good.
 *
 * Which rows can reach a key depends on the format:
 *
 *   - **Marked** (`meta.keyIdentity`): every row id is its key, so only rows
 *     with the tombstone's id.
 *   - **Old format** (every released build up to v0.32.0 wrote this): the
 *     merge routes rows through `assignEnvelopeRows` (`legacy-envelope.ts`),
 *     which can place a row's body on another record's key. That routing reads
 *     the live Y.Map after session restore and the in-memory alias ledger, and
 *     neither exists at boot, so it cannot be replayed here. What it never
 *     does is change a row's `rev`, or place a row anywhere but a live key, an
 *     alias-ledger key, the row's own id or a fresh `ann_rk_` key. So any row
 *     might land on the tombstone's key, and the bound taken is the one over
 *     every routing: the tombstone is in force only if EVERY row's rev loses
 *     to it. The usual upgrade passes (seeds kept untouched beside one
 *     deleted seed, whose tombstone is one rev above them); otherwise this
 *     errs, as deletion did, toward dropping a tombstone some row might
 *     supersede.
 */
export function deterministicTombstonesToKeep(doc: AnnotationDocV1): TombstoneRecordV1[] {
  const rowRev = new Map<string, number>();
  for (const row of doc.annotations)
    rowRev.set(row.id, Math.max(rowRev.get(row.id) ?? -1, row.rev));
  const anyRowRev = rowRev.size > 0 ? Math.max(...rowRev.values()) : undefined;
  const marked = doc.meta.keyIdentity === KEY_IDENTITY_FORMAT;
  return doc.tombstones.filter((stone) => {
    if (!isDeterministicAnnotationId(stone.id)) return false;
    const rev = marked ? rowRev.get(stone.id) : anyRowRev;
    return rev === undefined || tombstoneDeletesRow(stone.rev, rev);
  });
}

async function sweepOneEnvelope(dir: string, file: string, now: number): Promise<SweepResult> {
  const filePath = path.join(dir, file);
  try {
    const stat = await fs.stat(filePath);
    if (now - stat.mtimeMs <= SESSION_MAX_AGE) return "skipped";
    const action = classifyStaleEnvelope(file, await fs.readFile(filePath, "utf-8"));
    if (action === "unlink") {
      await fs.unlink(filePath);
      return "cleaned";
    }
    if (action === "keep" || !isStoreLockHeld()) return "kept";
    return await trimEnvelope(file, action);
  } catch (err) {
    // ENOENT is benign — another tandem instance racing the same GC got
    // there first. Anything else (permissions, locks, I/O) points at a
    // real problem the operator needs to see with a code to triage on.
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return "raced";
    console.error(
      `[Tandem] cleanupOrphanedAnnotationFiles: failed to process ${file} (${code ?? "unknown"}):`,
      err,
    );
    return "failed";
  }
}

/**
 * Rewrite through the store's writer (atomic temp + rename, owner-only mode),
 * never a raw write, and never unlink as a fallback: a failed rename leaves the
 * original intact. Unreported: a failed trim is logged here, not pushed to the
 * user as a failed save, and does not count toward disabling the document's
 * annotation writes when it is next opened.
 */
async function trimEnvelope(
  file: string,
  action: { trim: AnnotationDocV1; bytes: string },
): Promise<SweepResult> {
  try {
    await writeEnvelopeUnreported(action.trim);
    return "trimmed";
  } catch (err) {
    console.error(`[Tandem] cleanupOrphanedAnnotationFiles: failed to trim ${file}:`, err);
  }
  return "failed";
}

/**
 * Whether an annotation or reply id is minted deterministically, so that the
 * producer re-creates the SAME id on its next run (#2009): the onboarding
 * tutorial's seeds (`tutorial-*`, re-injected on every open of
 * `sample/welcome.md`) and imported Word comments and replies
 * (`import-<hash>` / `import-reply-<hash>`, re-created on every re-import).
 *
 * Random ids can never match: `generateId` always joins its prefix with an
 * underscore (`ann_…`, `rpl_…`), and both prefixes here end in a hyphen. An
 * import id must also have the hash shape `importAnnotationId` and
 * `importReplyId` mint (12 hex characters), because the pre-#337 format
 * `import-{commentId}-{timestamp}` shares the prefix but was never
 * re-created, so exempting its tombstones would keep them forever for nothing.
 */
const IMPORT_HASH_ID_RE = new RegExp(`^${IMPORT_ANNOTATION_ID_PREFIX}(?:reply-)?[0-9a-f]{12}$`);

export function isDeterministicAnnotationId(id: string): boolean {
  return id.startsWith(TUTORIAL_ANNOTATION_PREFIX) || IMPORT_HASH_ID_RE.test(id);
}

/**
 * Compact stale tombstones from CLOSED documents' annotation envelopes (#318).
 *
 * Tombstones prevent a stale reconnecting browser tab from resurrecting a
 * deleted annotation (the anti-resurrection merge in `sync.ts`). They are only
 * needed while such a stale peer might reconnect, which is bounded by SESSION
 * GC: a session older than `SESSION_MAX_AGE` (30d) is itself reaped, so a
 * tombstone older than that horizon can no longer be contradicted by a
 * reconnecting peer carrying the pre-deletion copy.
 *
 * Safety contract:
 *   - Only CLOSED docs are swept. `openDocHashes` (the docHashes of currently
 *     open documents) is the guard: an open doc's in-memory `tombstonesByDoc`
 *     ledger is authoritative and MUST NOT be contradicted by a disk rewrite.
 *     (At the current pre-`restoreOpenDocuments` call site this set is empty,
 *     but the guard is load-bearing if the call site ever moves.)
 *   - Only tombstones with `deletedAt` older than `SESSION_MAX_AGE` are
 *     dropped. Annotations, replies, and fresh tombstones are preserved.
 *   - Tombstones of deterministic ids (`isDeterministicAnnotationId`) are
 *     never dropped (#2009). The stale-peer argument above does not cover them:
 *     the tutorial injector and the Word-comment import re-mint the same id on
 *     their next run, and the tombstone is the only thing that remembers the
 *     user deliberately deleted it — compacting it resurrects the seed or the
 *     comment. Growth stays bounded: at most four tutorial ids, all in
 *     `welcome.md`'s envelope, and import ids bounded by the distinct Word
 *     comments ever deleted in that document; `recordTombstone` keys by id, so
 *     a re-delete replaces rather than appends. The orphan sweep, which runs
 *     first, honours the same predicate: it trims an envelope untouched for
 *     `SESSION_MAX_AGE` down to these tombstones rather than unlinking it.
 *   - The rewrite is routed through the store's `queueWrite`/`flush` (atomic
 *     write + debounce coalescing), never a raw `fs.writeFile`.
 *   - No-op in read-only mode.
 *
 * @param openDocHashes docHashes of documents currently open (skip these).
 * @returns count of envelopes whose tombstone array was compacted.
 */
export async function cleanupStaleTombstones(
  openDocHashes: ReadonlySet<string> = new Set(),
): Promise<number> {
  if (isStoreReadOnly()) return 0;

  const dir = getAnnotationsDir();
  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    console.error("[Tandem] cleanupStaleTombstones: failed to read annotations dir:", err);
    return 0;
  }

  const now = Date.now();
  let compacted = 0;

  for (const file of files) {
    if (!ENVELOPE_FILENAME_RE.test(file)) continue;
    const fileHash = file.slice(0, -".json".length);
    // Open-doc guard: never mutate an open doc's envelope from disk — its
    // in-memory tombstone ledger is authoritative.
    if (openDocHashes.has(fileHash)) continue;

    let raw: string;
    try {
      raw = await fs.readFile(path.join(dir, file), "utf-8");
    } catch (err) {
      console.error(`[Tandem] cleanupStaleTombstones: failed to read ${file}:`, err);
      continue;
    }

    const parsed = parseAnnotationDoc(raw);
    if (!parsed.ok) continue; // corrupt/future files have their own lifecycle
    // #1791(a): a partially-tolerated envelope is not a safe base for a
    // full-envelope clobber. `rewritten` below is built from `parsed.doc` and
    // flushed over `<hash>.json`, so rewriting one would durably delete every
    // row this build could not read.
    if (isPartialParse(parsed)) continue;
    const doc = parsed.doc;
    if (doc.tombstones.length === 0) continue;

    const kept = doc.tombstones.filter(
      (t) => isDeterministicAnnotationId(t.id) || now - t.deletedAt <= SESSION_MAX_AGE,
    );
    if (kept.length === doc.tombstones.length) continue; // nothing stale

    // Re-key the rewrite to the FILENAME hash, not the envelope's internal
    // docHash — a hand-edited file whose internal docHash disagrees with its
    // filename must not write to a different path (which would orphan the
    // stale file and create a duplicate). The filename is the storage key.
    const rewritten = { ...doc, docHash: fileHash, tombstones: kept };
    const store = createStore(fileHash, { filePath: doc.meta.filePath });
    store.queueWrite(() => rewritten);
    try {
      await store.flush();
      compacted++;
    } catch (err) {
      console.error(`[Tandem] cleanupStaleTombstones: failed to rewrite ${file}:`, err);
    }
  }

  return compacted;
}

/** Delete sessions older than 30 days */
export async function cleanupSessions(): Promise<number> {
  let cleaned = 0;
  let files: string[];
  try {
    files = await fs.readdir(SESSION_DIR);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    console.error("[Tandem] Failed to read session directory:", err);
    return 0;
  }

  const now = Date.now();
  for (const file of files) {
    try {
      const filePath = path.join(SESSION_DIR, file);
      const stat = await fs.stat(filePath);
      if (now - stat.mtimeMs > SESSION_MAX_AGE) {
        await fs.unlink(filePath);
        cleaned++;
      }
    } catch (err) {
      console.error(`[Tandem] cleanupSessions: failed to process ${file}:`, err);
    }
  }
  return cleaned;
}

// --- Auto-save ---

let autoSaveTimer: ReturnType<typeof setInterval> | null = null;
let autoSaveCallback: (() => Promise<void>) | null = null;

/** Check if auto-save is currently running */
export function isAutoSaveRunning(): boolean {
  return autoSaveTimer !== null;
}

/** Start auto-saving every 60 seconds. Pass a callback that saves the current session. */
export function startAutoSave(callback: () => Promise<void>): void {
  stopAutoSave();
  autoSaveCallback = callback;
  autoSaveTimer = setInterval(async () => {
    try {
      await autoSaveCallback?.();
    } catch (err) {
      console.error("[Tandem] Auto-save failed:", err);
    }
  }, AUTO_SAVE_INTERVAL);
}

/** Stop auto-save timer */
export function stopAutoSave(): void {
  if (autoSaveTimer) {
    clearInterval(autoSaveTimer);
    autoSaveTimer = null;
  }
  autoSaveCallback = null;
}
