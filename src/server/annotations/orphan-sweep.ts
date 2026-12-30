/**
 * The boot-time orphan sweep of per-document annotation envelopes (#318,
 * #2009), out of `session/manager.ts`. `index.ts` runs it, awaited, before
 * session restore reads the envelopes (#334); compaction
 * (`cleanupStaleTombstones`) runs after it.
 */

import fs from "node:fs/promises";
import path from "node:path";
import {
  IMPORT_ANNOTATION_ID_PREFIX,
  SESSION_MAX_AGE,
  TUTORIAL_ANNOTATION_PREFIX,
} from "../../shared/constants.js";
import { isPmdPath } from "../../shared/pmd/path.js";
import { isDeterministicAnnotationId } from "../session/manager.js";
import { withoutAnchorText } from "./anchor-text.js";
import { ENVELOPE_FILENAME_RE } from "./doc-hash.js";
import { tombstoneDeletesRow } from "./pick-winner.js";
import { filesWithComments } from "./pmd-comment-store.js";
import {
  type AnnotationDocV1,
  KEY_IDENTITY_FORMAT,
  parseAnnotationDoc,
  SCHEMA_VERSION,
  type TombstoneRecordV1,
} from "./schema.js";
import {
  getAnnotationsDir,
  isStoreLockHeld,
  isStoreReadOnly,
  writeEnvelopeUnreported,
} from "./store.js";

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
 *     when this process cannot rewrite it, or when it holds what the user did
 *     with a `.pmd`'s own comments (`holdsPmdDecision`). A kept file loses the
 *     document's text (`withoutAnchorText`), which counts as trimmed.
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
 * recovery). A kept file does not block rename recovery onto its path, nor
 * the move of records saved under a Windows short spelling's key (#2400):
 * both treat it as vacant (`isSweepTrimmed`, keyed on the `meta.sweepTrimmed`
 * mark only the trim writes) and keep its tombstones beside the rows they
 * bring, and recovery never lets one outrank another candidate.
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

  // Fan out in bounded batches: not O(N) serial syscalls on startup, and not
  // every stale file read at once either (EMFILE, a memory spike). Distinct
  // files have distinct hashes, so the rewrites never share a write queue.
  const now = Date.now();
  const inFile = filesWithComments();
  const envelopes = files.filter((file) => ENVELOPE_FILENAME_RE.test(file));
  for (let i = 0; i < envelopes.length; i += SWEEP_BATCH) {
    const batch = envelopes.slice(i, i + SWEEP_BATCH);
    const results = await Promise.all(
      batch.map((file) => sweepOneEnvelope(dir, file, now, inFile)),
    );
    for (const result of results) if (result !== "skipped") counts[result]++;
  }
  return counts;
}

/** How many envelopes the sweep works on at once. */
const SWEEP_BATCH = 32;

interface SweepCounts {
  cleaned: number;
  trimmed: number;
  kept: number;
  raced: number;
  failed: number;
}

type SweepResult = keyof SweepCounts | "skipped";

/**
 * Is this the file the sweep's trim leaves (#2009): marked `meta.sweepTrimmed`
 * (which only the trim writes, and `snapshot()` never carries forward), no
 * annotation or reply rows, and at least one tombstone, every one of a
 * deterministic id? Only such a file is vacant to rename recovery and to the
 * short-name move, which merge its tombstones into what they bring. Any other
 * existing envelope blocks both, as it always did. The marker is what tells a
 * trim from a live document whose only records are deletions of tutorial seeds
 * or imported Word comments: the two have the same rows and tombstones.
 */
export function isSweepTrimmed(doc: AnnotationDocV1): boolean {
  return (
    doc.meta.sweepTrimmed === true &&
    doc.annotations.length === 0 &&
    doc.replies.length === 0 &&
    doc.tombstones.length > 0 &&
    doc.tombstones.every((stone) => isDeterministicAnnotationId(stone.id))
  );
}

/**
 * Does this envelope hold what the user did with a `.pmd`'s own comments: hid
 * one, answered one, or sent one to Claude? Unlike everything else a stale
 * envelope holds, the comments come back from the file at its next open, so
 * without the envelope a hidden one would show again and a sent one would
 * stand there unsent, its answers gone.
 */
function holdsPmdDecision(doc: AnnotationDocV1): boolean {
  if (!isPmdPath(doc.meta.filePath)) return false;
  const imported = new Set<string>();
  for (const a of doc.annotations) {
    if (!a.id.startsWith(IMPORT_ANNOTATION_ID_PREFIX)) continue;
    // One dismissed because its text was deleted is no one's decision.
    const decided = a.status !== "pending" && a.dismissReason !== "text-deleted";
    if (decided || a.author !== "import") return true;
    imported.add(a.id);
  }
  return doc.replies.some((r) => r.author !== "import" && imported.has(r.annotationId));
}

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
  if (holdsPmdDecision(doc)) return "keep";
  const kept = deterministicTombstonesToKeep(doc);
  if (kept.length === 0) return "unlink";

  const { filePath, lastUpdated, contentHash, keyIdentity } = doc.meta;
  // Only what a row-less file can vouch for. `threadAnswersTrusted` vouched for
  // reply rows that are gone; `contentHash` lets rename recovery carry the
  // tombstones to a moved document. `docHash` is the filename: the storage key.
  // `sweepTrimmed` is the trim's own mark (`isSweepTrimmed`); it is part of the
  // bytes, so an already-trimmed file compares equal below.
  const trim: AnnotationDocV1 = {
    schemaVersion: SCHEMA_VERSION,
    docHash: file.slice(0, -".json".length),
    meta: { filePath, lastUpdated, contentHash, keyIdentity, sweepTrimmed: true },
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
  // A loop, not `Math.max(...)`: spreading every row as an argument throws a
  // RangeError on a very large envelope.
  let anyRowRev: number | undefined;
  for (const row of doc.annotations) {
    rowRev.set(row.id, Math.max(rowRev.get(row.id) ?? -1, row.rev));
    anyRowRev = Math.max(anyRowRev ?? -1, row.rev);
  }
  const marked = doc.meta.keyIdentity === KEY_IDENTITY_FORMAT;
  return doc.tombstones.filter((stone) => {
    if (!isDeterministicAnnotationId(stone.id)) return false;
    const rev = marked ? rowRev.get(stone.id) : anyRowRev;
    return rev === undefined || tombstoneDeletesRow(stone.rev, rev);
  });
}

async function sweepOneEnvelope(
  dir: string,
  file: string,
  now: number,
  inFile: ReadonlySet<string>,
): Promise<SweepResult> {
  const filePath = path.join(dir, file);
  try {
    const stat = await fs.stat(filePath);
    if (now - stat.mtimeMs <= SESSION_MAX_AGE) return "skipped";
    const raw = await fs.readFile(filePath, "utf-8");
    const docHash = file.slice(0, -".json".length);
    // Its comments are in the `.pmd` too, where only these records say whose they are.
    const action = inFile.has(docHash) ? "keep" : classifyStaleEnvelope(file, raw);
    if (action === "unlink") {
      await fs.unlink(filePath);
      return "cleaned";
    }
    if (!isStoreLockHeld()) return "kept";
    if (action !== "keep") return await trimEnvelope(file, action.trim);
    // The document's own text is not kept past the 30 days.
    const textless = withoutAnchorText(raw);
    return textless ? await trimEnvelope(file, { ...textless, docHash }) : "kept";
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
async function trimEnvelope(file: string, trim: AnnotationDocV1): Promise<SweepResult> {
  try {
    await writeEnvelopeUnreported(trim);
    return "trimmed";
  } catch (err) {
    console.error(`[Tandem] cleanupOrphanedAnnotationFiles: failed to trim ${file}:`, err);
  }
  return "failed";
}

/** Log the sweep's counts at boot (kept files are not news). */
export function logOrphanSweep(counts: SweepCounts): void {
  const { cleaned, trimmed, raced, failed } = counts;
  if (cleaned > 0) console.error(`[Tandem] Cleaned up ${cleaned} orphaned annotation file(s)`);
  if (trimmed > 0)
    console.error(`[Tandem] Trimmed ${trimmed} stale annotation file(s) to what must be kept`);
  if (raced > 0) console.error(`[Tandem] ${raced} orphaned annotation file(s) cleaned by peer`);
  if (failed > 0)
    console.error(`[Tandem] Failed to clean up ${failed} orphaned annotation file(s) — see above`);
}
