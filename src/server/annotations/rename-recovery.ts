/**
 * Rename recovery for durable annotations (#313).
 *
 * Annotations persist per-document at `<annotationsDir>/<docHash>.json`, where
 * `docHash = SHA-256(normalized abs path)`. Renaming a file changes its path
 * and therefore its hash, orphaning the annotation envelope (the new path
 * resolves to a fresh, empty envelope). This module re-associates the orphaned
 * envelope with the renamed document.
 *
 * ## The signal: byte-identical content + a vanished old path
 *
 * On open, when no envelope exists for the current document's path hash, or
 * only the file the boot sweep cuts down to the tombstones of deleted tutorial
 * seeds or Word comments (`isSweepTrimmed`, #2009), we scan
 * every envelope in the annotations dir for one whose stored `meta.contentHash`
 * EXACTLY equals the current document's `contentHash(extractText(doc))` AND
 * whose `meta.filePath` no longer exists on disk. The vanished old path is the
 * rename signal: if the old path still exists, this is a COPY (not a rename),
 * and stealing the original's annotations would be wrong — so we leave it.
 *
 * ## Safety rails (a naïve version causes silent data loss)
 *
 *   - **Unique 1:1 match only.** If two orphaned envelopes share the content
 *     hash, we can't tell which one belongs to this document — bail. The
 *     sweep's trimmed file (`isSweepTrimmed`) is considered only when no other
 *     candidate matches, so it never blocks a real one; any other candidate,
 *     row-less or not, still makes the match ambiguous.
 *   - **Never over a live envelope.** The target key must hold no file, or
 *     the sweep's trimmed one. Its tombstones are kept: they are unioned with the source's, and
 *     a recovered row one of them beats (`tombstoneDeletesRow`, as the merge
 *     decides) is dropped, as `loadAndMerge` would drop it.
 *   - **Skip empty/whitespace bodies.** Every brand-new file collides on the
 *     empty-content hash, so the empty hash carries no rename signal.
 *   - **Exact content match.** Flat-offset re-anchoring (done downstream by
 *     `loadAndMerge`/`refreshRange`) is valid ONLY because the exact match
 *     guarantees byte-identical text. An edited-then-renamed file will NOT
 *     re-associate (its content hash no longer matches) — correct-but-limited
 *     beats silent mis-anchoring. A bulk-migration CLI and `upload://` handling
 *     are deferred to a follow-up.
 *   - **Re-key, never raw-rename.** We rewrite the ENTIRE envelope (annotations
 *     + tombstones + replies) under the new docHash through the store's
 *     `queueWrite`/`flush`, then unlink the old file — never an `fs.rename`
 *     that could race a pending debounce on either hash.
 */

import fs from "node:fs/promises";
import path from "node:path";
import type * as Y from "yjs";
import { Y_MAP_ANNOTATION_REPLIES, Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import { withInternal } from "../../shared/origins.js";
import { isUploadPath } from "../../shared/paths.js";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";
import { linkLeadsAwayAsync } from "../file-io/screened-real-path.js";
import { extractText } from "../mcp/document-model.js";
import { getAliasLedger } from "./alias-ledger.js";
import { contentHash, ENVELOPE_FILENAME_RE } from "./doc-hash.js";
import { assignEnvelopeRows } from "./legacy-envelope.js";
import { isSweepTrimmed } from "./orphan-sweep.js";
import { preservePartialEnvelope } from "./partial-envelope.js";
import { pickWinner, tombstoneDeletesRow } from "./pick-winner.js";
import { moveCommentChoice } from "./pmd-comment-store.js";
import { privateStamp } from "./reply-privacy.js";
import {
  type AnnotationDocV1,
  type AnnotationReplyRecordV1,
  finiteRev,
  isPartialParse,
  KEY_IDENTITY_FORMAT,
  parseAnnotationDoc,
  SCHEMA_VERSION,
  type TombstoneRecordV1,
} from "./schema.js";
import {
  createStore,
  getAnnotationsDir,
  isStoreFeatureDisabled,
  isStoreReadOnly,
} from "./store.js";
import { normalizeReply, quarantineReplies, recordTombstone } from "./sync.js";
import { unreadableFiles } from "./unread-envelope.js";
import { isTransientWriteError, withOpenRetry } from "./write-retry.js";

// Envelope filename shape is hoisted to ./doc-hash.ts as ENVELOPE_FILENAME_RE
// so rename-recovery + session-cleanup share one source of truth (any drift
// would silently widen the trust surface).

/**
 * Whether a candidate envelope's recorded path is a usable rename source: a
 * local absolute path, other than the current one, that no longer exists.
 * `oldPath` is untrusted envelope JSON, so every screen runs before the one
 * filesystem call.
 */
async function isVanishedRenameSource(
  oldPath: string | undefined,
  currentFilePath: string,
): Promise<boolean> {
  if (!oldPath || oldPath === currentFilePath) return false;
  // Exclude upload://… envelopes from rename-source candidacy: their
  // `oldPath` (e.g. `upload://<id>/<name>`) is never reachable via
  // `fs.access`, so the "vanished" probe below would always succeed and
  // a content-matching local doc could be silently re-keyed onto the
  // upload's envelope — then `fs.unlink` the upload's recovery. The
  // legitimate upload would lose its annotations.
  if (isUploadPath(oldPath)) return false;
  // Only accept absolute paths — relative paths from untrusted JSON could
  // resolve to unexpected locations. path.isAbsolute rejects them early.
  if (!path.isAbsolute(oldPath)) return false;
  // Reject UNC/device-namespace prefixes to prevent NTLM hash leakage via
  // Windows authentication challenges — on the RAW string and again after
  // resolving. Checking only the resolved form (which is what this did) is
  // a platform-dependent guard: on Windows `resolve` preserves a leading
  // `\\`, but on POSIX it treats `\\server\share\x` as a RELATIVE name and
  // prepends cwd, erasing the prefix. It was safe here only by accident —
  // the `path.isAbsolute` check above happens to reject backslash-UNC on
  // POSIX — and an accident that nothing documents is not a guard.
  if (rejectUnsafeWindowsPrefix(oldPath) !== null) return false;
  // Normalize via path.resolve so the downstream fs.access receives a
  // fully-resolved path; re-check to catch a `..` traversal onto a share.
  const resolvedOldPath = path.resolve(oldPath);
  if (rejectUnsafeWindowsPrefix(resolvedOldPath) !== null) return false;
  if (await linkLeadsAwayAsync(resolvedOldPath)) return false;

  // The rename signal: the old path must no longer exist. If it still
  // exists, this is a copy — do NOT steal its annotations.
  // Safety: path is validated above (isAbsolute + resolve + no-UNC).
  let oldStillExists: boolean;
  try {
    await fs.access(resolvedOldPath);
    oldStillExists = true;
  } catch {
    oldStillExists = false;
  }
  return !oldStillExists;
}

/**
 * What rename recovery writes for one recovered reply, or `null` to leave the
 * live copy as it is. The live copy is a raw `map.get` and nothing about it is
 * trusted (#2594, #2626 reviews):
 *
 * - It wins only if it survives `normalizeReply` (the same read every snapshot
 *   and merge makes, which fills a missing `rev` with 0) AND beats the
 *   recovered copy under `pickWinner`, the annotation loop's rule (a bare set
 *   wrote an older envelope copy over a newer live edit). A live copy that
 *   `normalizeReply` rejects would be dropped by the next snapshot, so the
 *   recovered copy replaces it.
 * - `private` is sticky either way, applied HERE rather than left to the next
 *   `loadAndMerge`, which merges nothing when the file can't be read: a winning
 *   live copy is stamped private if the recovered one is, and a recovered copy
 *   is stamped if the live one is.
 */
function recoveredReplyToWrite(
  reply: AnnotationReplyRecordV1,
  live: unknown,
): AnnotationReplyRecordV1 | null {
  const valid = live === undefined ? null : normalizeReply(live);
  if (valid && liveCopyWins(reply, valid)) return privateStamp(true, valid, [reply]);
  return privateStamp(true, reply, [live]) ?? reply;
}

/**
 * Does a live record (a raw Y.Map value) beat the recovered file copy under
 * `pickWinner`? A missing or non-object live value never wins; a non-finite
 * `rev` counts as 0.
 */
function liveCopyWins(fileRec: { rev: number; editedAt?: number }, live: unknown): boolean {
  if (typeof live !== "object" || live === null) return false;
  const editedAt = (live as { editedAt?: unknown }).editedAt;
  const liveStamp = {
    rev: finiteRev(live),
    editedAt: typeof editedAt === "number" ? editedAt : undefined,
  };
  return pickWinner(fileRec, liveStamp) !== "file";
}

interface RenameScan {
  dir: string;
  files: readonly string[];
  currentFile: string;
  currentFilePath: string;
  /** Every content hash the scan has met, so a hash nobody has needs no second one. */
  seen: Set<string>;
}

/** Reads files for one scan, `null` for one it can't. It waits for one held file at most. */
function patientReader(): (file: string) => Promise<string | null> {
  let patient = true; // a folder can hold hundreds
  return async (file) => {
    let raw = "";
    const read = async () => (raw = await fs.readFile(file, "utf-8"));
    const wait = patient && !unreadableFiles.has(file);
    try {
      await (wait ? withOpenRetry(read) : read());
      unreadableFiles.delete(file);
      return raw;
    } catch (err) {
      if (isTransientWriteError(err)) {
        if (wait) patient = false;
        unreadableFiles.add(file);
      }
      return null;
    }
  };
}

/** The orphaned envelopes stored against `wantHash`: content-hash match + old path vanished. */
async function findRenameSources(
  { dir, files, currentFile, currentFilePath, seen }: RenameScan,
  wantHash: string,
): Promise<{ doc: AnnotationDocV1; file: string }[]> {
  // Track the source FILENAME alongside the parsed doc — the filename is the
  // storage key and the only path-safe handle (it passed ENVELOPE_FILENAME_RE). The
  // envelope's internal `meta`/`docHash` are unconstrained JSON and must never
  // be used to build a filesystem path (path-injection + a legacy envelope's
  // `docHash` can disagree with its filename, e.g. `docHash: ""`).
  const candidates: { doc: AnnotationDocV1; file: string }[] = [];
  const read = patientReader();
  for (const file of files) {
    if (!ENVELOPE_FILENAME_RE.test(file)) continue;
    if (file === currentFile) continue; // can't be its own source

    const raw = await read(path.join(dir, file));
    if (raw === null) continue; // unreadable: skip, never fail the whole recovery
    const met = /"contentHash":"([a-f0-9]+)"/.exec(raw)?.[1];
    if (met) seen.add(met);
    // Perf: short-circuit on hash mismatch before the Zod parse. The store
    // serializes `meta.contentHash` as a compact `"contentHash":"<hex>"`
    // substring (no spacing, JSON.stringify default), so this substring
    // check is a cheap O(N) filter that rejects 99%+ of envelopes without
    // paying the parser cost. Whitespace-sensitive: if the writer ever
    // switches to pretty-printed JSON, this optimization silently stops
    // working — guarded by the freshly-written-envelope test below.
    if (!raw.includes(`"contentHash":"${wantHash}"`)) continue;
    const parsed = parseAnnotationDoc(raw);
    if (!parsed.ok) continue;

    const stored = parsed.doc.meta.contentHash;
    if (typeof stored !== "string" || stored !== wantHash) continue;

    if (!(await isVanishedRenameSource(parsed.doc.meta.filePath, currentFilePath))) continue;

    // #1791(a): a partially-tolerated envelope is not a safe base for a
    // full-envelope clobber. Recovery re-keys `parsed.doc` under the NEW
    // docHash, flushes it, then unlinks the source — so recovering one would
    // durably delete every row this build could not read. Skip this
    // candidate (the function's existing "never fail the recovery" rule).
    // Skipping alone is not enough: the source is now an orphan whose old
    // path is gone, and `cleanupOrphanedAnnotationFiles` unlinks it after 30
    // days. Park the same `.partial.` copy `loadOne` keeps, which no sweeper
    // matches. Checked last so only a genuine rename source gets one.
    if (isPartialParse(parsed)) {
      await preservePartialEnvelope(path.join(dir, file), raw);
      continue;
    }

    candidates.push({ doc: parsed.doc, file });
  }
  return candidates;
}

/**
 * The hash of the first older reading of the file that `wanted` accepts, if any.
 * The versions of Tandem read a file in more than one way.
 */
export type OlderHash = (
  wanted: (hash: string) => boolean | Promise<boolean>,
) => Promise<string | undefined>;

/**
 * The sources stored against `wantHash`, else those stored against an older
 * reading of the file (`older` is then its hash): a file with math or an uneven
 * table reads differently since document models 6 and 7.
 */
async function findCurrentOrOlderSources(
  scan: RenameScan,
  wantHash: string,
  olderHash: OlderHash | undefined,
): Promise<{ candidates: Awaited<ReturnType<typeof findRenameSources>>; older?: string }> {
  const candidates = await findRenameSources(scan, wantHash);
  const others = new Set([...scan.seen].filter((hash) => hash !== wantHash));
  if (candidates.length > 0 || others.size === 0) return { candidates };
  let found = candidates;
  // On to the next reading when this one's hash belongs only to files still there.
  const older = await olderHash?.(async (hash) => {
    if (others.has(hash)) found = await findRenameSources(scan, hash);
    return found.length > 0;
  });
  return { candidates: found, older };
}

/**
 * Attempt to recover an orphaned annotation envelope for a renamed document.
 *
 * Called from `wireAnnotationStore` on a normal open; it returns `false` at
 * once unless the document's current path-hash holds no envelope or the
 * sweep's trimmed one (so it never steals into a live envelope). On a
 * unique exact-content match against an orphaned envelope (old path gone), the
 * envelope is re-keyed to `currentHash` on disk and its annotations + replies
 * are injected into the Y.Doc via `withInternal` (open-time population);
 * tombstones are seeded into the in-memory ledger so the anti-resurrection
 * merge survives the rename. `loadAndMerge` then runs as usual (it sees the
 * re-keyed file and the now-populated Y.Map as identical — an idempotent
 * merge — and registers the observer).
 *
 * Best-effort: any failure is swallowed (logged to stderr). Recovery never
 * blocks a doc open; annotations are additive durability.
 *
 * `olderHash` finds the content hash of the file as an older version read it,
 * asked for only when nothing matches the current one. A match on it is re-keyed
 * but NOT injected: its positions are in the older text, so the `loadAndMerge`
 * that follows has to take the rows from the file and hand them to `afterMerge`.
 *
 * @returns `true` if an envelope was recovered and re-keyed, `false` otherwise.
 */
export async function recoverRenamedEnvelope(
  doc: Y.Doc,
  currentHash: string,
  currentFilePath: string,
  olderHash?: OlderHash,
): Promise<boolean> {
  try {
    // Read-only mode OR the feature kill-switch (`TANDEM_ANNOTATION_STORE=off`):
    // queueWrite is a no-op and flush won't persist the re-keyed envelope.
    // Injecting + unlinking the old file would then lose data. The feature-off
    // case is the dangerous one — the inert flush "succeeds" silently, and the
    // old envelope would be unlinked with no durable copy.
    // Bail before mutating anything. Likewise never steal into a live
    // envelope: only an absent or sweep-trimmed target.
    const dir = getAnnotationsDir();
    const currentFile = `${currentHash}.json`;
    const store = createStore(currentHash, { filePath: currentFilePath });
    const targetStones = await writableTargetTombstones(path.join(dir, currentFile));
    if (targetStones === null || store.isDisabled(currentHash)) return false;

    const text = extractText(doc);
    // Empty/whitespace bodies carry no rename signal — every new file collides
    // on (near-)empty content. Skip them entirely.
    if (text.trim().length === 0) return false;
    const wantHash = contentHash(text);

    let files: string[];
    try {
      files = await fs.readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }

    const scan = { dir, files, currentFile, currentFilePath, seen: new Set<string>() };
    const { candidates, older } = await findCurrentOrOlderSources(scan, wantHash, olderHash);

    // Re-key only on a unique 1:1 match. Ambiguity → bail (don't guess).
    const picked = pickSource(candidates);
    if (!picked) return false;
    const source = picked.doc;
    const sourceFile = picked.file;
    const tombstones = unionTombstones(source.tombstones, targetStones);

    // Route the found envelope's rows onto target keys BEFORE anything is
    // flushed (`legacy-envelope.ts`): an old-format envelope can hold a record
    // under another record's id, and the flush below must never carry such a
    // body forward, let alone under the `keyIdentity` marker. Ambiguous user
    // replies are stamped private in the same pass.
    const annMap = doc.getMap(Y_MAP_ANNOTATIONS);
    const repMap = doc.getMap(Y_MAP_ANNOTATION_REPLIES);
    const routed = withInternal(doc, () => {
      const assignment = assignEnvelopeRows(source, annMap, getAliasLedger(doc), currentHash);
      const replies = quarantineReplies(source.replies, repMap, assignment.quarantineIds);
      const rows = [...assignment.rows.values()];
      const annotations = dropBeatenRows(rows, tombstones);
      // A reply whose parent row a tombstone beat goes with it, or it would be
      // persisted and injected with no parent.
      const kept = new Set(annotations.map((a) => a.id));
      const beaten = new Set(rows.map((a) => a.id).filter((rowId) => !kept.has(rowId)));
      return {
        annotations,
        replies: replies.fileReplies.filter((r) => !beaten.has(r.annotationId)),
      };
    });

    // Rewrite the ENTIRE envelope under the new docHash via the store's
    // queueWrite/flush (never a raw fs.rename that could race a pending
    // debounce on either hash). lastUpdated/contentHash are refreshed; the
    // snapshot observer will re-stamp contentHash on the next live write too.
    // Its rows are now keyed by target key, so it carries the marker. It is a
    // live document's file now, never the sweep's trim: `sweepTrimmed` is
    // dropped, as `snapshot()` drops it.
    const { sweepTrimmed: _trimmed, ...sourceMeta } = source.meta;
    const rekeyed: AnnotationDocV1 = {
      ...source,
      schemaVersion: SCHEMA_VERSION,
      docHash: currentHash,
      meta: {
        ...sourceMeta,
        filePath: currentFilePath,
        lastUpdated: Date.now(),
        contentHash: older ?? wantHash,
        keyIdentity: KEY_IDENTITY_FORMAT,
      },
      annotations: routed.annotations,
      tombstones,
      replies: routed.replies,
    };

    // A hash whose writes are disabled (`failureState.disabled`, after repeated
    // failures) drops the write silently and the flush resolves, so the old
    // file would be unlinked with no copy on disk. Checked again here, in the
    // same tick as `queueWrite`: the awaits above could have crossed it.
    if (store.isDisabled(currentHash)) return false;
    store.queueWrite(() => rekeyed);
    await store.flush();

    // Inject recovered annotations + replies into the Y.Doc (open-time
    // population → withInternal). Each row's id is its target key. A row lands
    // only on an empty key or where the file copy wins `pickWinner`: the routing
    // leaves a doubtful row on its own id precisely when the live copy would
    // win, so a bare set here would write one record's body over another. A
    // live copy that wins stays, and the `loadAndMerge` that runs next persists
    // it over the envelope's row.
    withInternal(doc, () => {
      if (older) return;
      for (const ann of rekeyed.annotations) {
        if (liveCopyWins(ann, annMap.get(ann.id))) continue;
        annMap.set(ann.id, ann);
      }
      // Replies follow the same rule, with `private` sticky in both directions
      // (`recoveredReplyToWrite`).
      for (const reply of rekeyed.replies) {
        const write = recoveredReplyToWrite(reply, repMap.get(reply.id));
        if (write) repMap.set(reply.id, write);
      }
    });

    // Seed tombstones into the in-memory ledger under the NEW hash so a stale
    // reconnecting tab can't resurrect a deletion that happened before the
    // rename. `recordTombstone` dedupes by id (keeps the higher rev); it stores
    // at `prevRev + 1`, so we pass `rev - 1` to preserve the recorded rev.
    //
    // The REV round-trips exactly — the schema pins it non-negative, so the floor
    // case `0 - 1 = -1` restamps to 0, and a corrupt value never reaches here
    // because `parseAnnotationDoc` rejected the envelope above. The RECORD does
    // not: `recordTombstone` builds a fresh `{ id, rev, deletedAt: Date.now() }`,
    // dropping the stored `deletedAt` and any passthrough fields (unlike
    // `migrateTombstoneLedger`, which spreads). That reaches disk on the next
    // durable write — the re-keyed envelope is flushed above, before this — and
    // it survives once there, because the load-time seed only overwrites on a
    // strictly higher rev and the file copy ties. So a rename resets a
    // tombstone's retention clock by up to a full SESSION_MAX_AGE.
    //
    // Fail-safe on the axis that matters here — a tombstone living longer
    // resists resurrection, and every merge rule reads `rev` alone. The cost is
    // on the other axis: #318's compaction sweep ages on `deletedAt`, so a
    // document renamed more often than SESSION_MAX_AGE keeps tombstones that
    // should have been swept. Deliberate to leave alone at this size (three
    // fields each); noted so it is not mistaken for exactness, and so the
    // trade is visible rather than implied by the word "fail-safe".
    for (const stone of rekeyed.tombstones) {
      recordTombstone(currentHash, stone.id, stone.rev - 1);
    }
    await moveCommentChoice(sourceFile.slice(0, -".json".length), currentHash);

    // Unlink the old envelope now that the re-keyed copy is durably flushed.
    // Use the actual source FILENAME (path-safe, passed ENVELOPE_FILENAME_RE) — never
    // the envelope's internal `docHash`, which is unconstrained JSON.
    try {
      await fs.unlink(path.join(dir, sourceFile));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        // Constant format string + args (filenames are user-controlled — keep
        // them out of the printf-style format slot; CodeQL js/format-string).
        console.error(
          "[ANNOTATION-RECOVERY] re-keyed %s -> %s but failed to unlink old file:",
          sourceFile,
          currentFile,
          err,
        );
      }
    }

    console.error(
      "[ANNOTATION-RECOVERY] recovered renamed annotations: %s -> %s (%d annotation(s))",
      sourceFile,
      currentFile,
      rekeyed.annotations.length,
    );
    return true;
  } catch (err) {
    // Best-effort — never block a doc open.
    console.error(
      "[ANNOTATION-RECOVERY] recovery failed for %s:",
      currentFilePath,
      err instanceof Error ? err.message : err,
    );
    return false;
  }
}

/**
 * The tombstones of the envelope at the recovery target, when recovery may
 * write over it: `[]` when there is no file, its tombstones when it is the
 * boot sweep's trimmed file (`isSweepTrimmed`, #2009). `null` when the store
 * cannot write (read-only, or the feature off), or the file is any other
 * envelope (rows, random-id tombstones, or none at all), or cannot be read or
 * fully parsed: recovery then leaves it alone, as it always left an existing
 * envelope.
 */
async function writableTargetTombstones(file: string): Promise<TombstoneRecordV1[] | null> {
  if (isStoreReadOnly() || isStoreFeatureDisabled()) return null;
  let raw: string | null;
  try {
    raw = await readUnlessAnnotationRows(file);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
  // Cheap filter before the parse, on the store's compact serialization: an
  // envelope with rows never contains both empty arrays.
  if (raw === null || !raw.includes('"annotations":[]') || !raw.includes('"replies":[]'))
    return null;
  const parsed = parseAnnotationDoc(raw);
  if (!parsed.ok || isPartialParse(parsed) || !isSweepTrimmed(parsed.doc)) return null;
  return parsed.doc.tombstones;
}

/** How much of the target is read before deciding whether to read it all. */
const TARGET_HEAD_BYTES = 4096;

/**
 * The target file's text, or `null` when its first bytes already show an
 * annotation row (the store writes `annotations` right after the small
 * `meta`). So an ordinary open, whose envelope holds rows, reads a few KiB
 * here rather than the whole file a second time; a file that fits in the head
 * is read once. Throws as `fs` does (ENOENT for no file).
 */
async function readUnlessAnnotationRows(file: string): Promise<string | null> {
  const handle = await fs.open(file, "r");
  try {
    const { size } = await handle.stat();
    const head = Buffer.alloc(Math.min(size, TARGET_HEAD_BYTES));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const text = head.subarray(0, bytesRead).toString("utf-8");
    if (text.includes('"annotations":[{')) return null;
    if (bytesRead >= size) return text;
  } finally {
    await handle.close();
  }
  return fs.readFile(file, "utf-8");
}

/**
 * The one candidate to recover from, or `null` when ambiguous or none. The
 * sweep's trimmed file (`isSweepTrimmed`, #2009) carries only tombstones, so it
 * counts only when no other candidate matches: beside a real envelope it would
 * otherwise make the match ambiguous and lose that envelope's annotations. Any
 * other row-less candidate is a live document's (its user deleted every
 * annotation) and still makes the match ambiguous.
 */
function pickSource<T extends { doc: AnnotationDocV1 }>(candidates: readonly T[]): T | null {
  const real = candidates.filter((c) => !isSweepTrimmed(c.doc));
  const pool = real.length > 0 ? real : candidates;
  return pool.length === 1 ? pool[0] : null;
}

/** Drop the rows a tombstone at the same key beats, as `loadAndMerge` would. */
function dropBeatenRows<R extends { id: string; rev: number }>(
  rows: readonly R[],
  tombstones: readonly TombstoneRecordV1[],
): R[] {
  const stoneRev = new Map(tombstones.map((t) => [t.id, t.rev]));
  return rows.filter((row) => {
    const rev = stoneRev.get(row.id);
    return rev === undefined || !tombstoneDeletesRow(rev, row.rev);
  });
}

/** Both sets, one record per id, the higher rev winning (as the merge's seed). */
export function unionTombstones(
  a: readonly TombstoneRecordV1[],
  b: readonly TombstoneRecordV1[],
): TombstoneRecordV1[] {
  const byId = new Map<string, TombstoneRecordV1>();
  for (const stone of [...a, ...b]) {
    const existing = byId.get(stone.id);
    if (!existing || stone.rev > existing.rev) byId.set(stone.id, stone);
  }
  return [...byId.values()];
}
