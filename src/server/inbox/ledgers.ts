/**
 * The ledgers a poll writes through (staged, cursor, settled-notice, handled-thread) and the log that undoes a pass.
 */
import * as Y from "yjs";
import { Y_MAP_ANNOTATION_REPLIES, Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import type { Annotation, AnnotationReply } from "../../shared/types.js";
import {
  commentEntryKey,
  finiteOrNull,
  replyEntryKey,
  settledKeysByThread,
} from "../annotations/thread-handled.js";
import {
  type DeliveryRegistry,
  deliveryRegistry,
  type RegistryEntry,
  type ScopeView,
  seenBy,
} from "../mcp/inbox-cursor.js";
import {
  inboxLedgerKey,
  ledgerKey,
  noticeKeysAmong,
  replySurfacedIds,
  surfacedIds,
} from "./state.js";
import type { InboxLedger, ReplyLedger } from "./types.js";

/**
 * What the notice rule settled on one document for one pass
 * ({@link settleNotices}): the settled notice entries, and per notice key the
 * newest settled `editedAt`, which the pass's ledger reports as already seen
 * ({@link SettledNoticeLedger}).
 */
export interface NoticeSettlement {
  versions: Map<string, number>;
  /**
   * Entries at or below the mark that are no longer the current version of a
   * current notice (an observed change, R1.3a). Retired only once the poll
   * committed, and only where it read the document as its holder
   * (`endObservedNotices`): a poll that is not the holder's, or that does
   * not commit, observed nothing.
   */
  ended: RegistryEntry[];
}

/**
 * The notice rule (#2358, ADR-054's notice-rule amendment; ownership design
 * §6.3 step 2 and §6.4's last bullet, as that PR's brief rules), for one pass
 * over `documentId`. `through` is the document's handover mark
 * (`InboxPollScope.settledThrough`), never 0 here: the caller skips this
 * entirely for a document that never had a handover, and for every poll
 * while ownership is off.
 *
 * **Settled.** A live annotation entry at or below the mark whose key is a
 * current notice key ({@link noticeKeysAmong}). Under inbox scope only the
 * document's holder, or a poll whose claim of it is judged at the commit,
 * reads the document and so registers an entry on it; a claim not applied,
 * a response that failed validation and a pass that threw retire what they
 * registered (`undoPassOn`). A handover retires every entry on the document
 * except current notices and then writes the mark. So an entry at or below
 * the mark that is still a current notice was handed to a holder the
 * document has since left: it is handed to nobody again. A notice with no
 * entry (pushed only, held back from its first poll on, or created while the
 * document was unowned) is not settled, and goes to whoever reads next.
 *
 * **An observed change ends it** (the brief's R1.3a). An entry at or below
 * the mark whose Claude record now stands at another status, or at another
 * `editedAt`, is recorded in `into.ended`; the handler retires it, and
 * forgets its cursor-less ledger key, only once the poll committed and only
 * where the poll read the document as its holder (`endObservedNotices`), so
 * a later return to that state is a new notice. A status that moves away and
 * back with no such poll in between is the same settled notice (accepted).
 * A record that is gone stays settled (its entry is kept), so an Undo of the
 * delete restores a settled notice. That holds for a delete made after the
 * handover. For one made before it, the handover finds no current record
 * for the key and forgets it (`handOverDocumentInbox` keeps only current
 * notice keys), so an Undo restores a notice that is not settled, and
 * whoever next reads the document (its holder, or a poll that may claim it)
 * is handed it once: an accepted duplicate (ADR-054's
 * notice-rule amendment, as the change-notice PR records it). An entry under any current record's
 * bare-id key (a client-written id that collides) is not settled while the
 * collision lasts, and is kept. The walk itself writes nothing and logs
 * nothing; `carryHeld` never retires an annotation entry at or below the
 * mark, so nothing here can be lost to a pass.
 *
 * **Bound.** The walk visits the entries at or below the mark, in seq
 * order, and stops at the first above it. A handover leaves only current
 * notice entries there; an ended one is retired by the first committed
 * holder poll that sees it. What stays besides current notices: entries of
 * deleted Claude records (one per resolved Claude annotation kept at a
 * handover and since deleted) and entries under a colliding key, until a
 * later handover forgets them. The pass already reads every annotation.
 */
export function settleNotices(
  documentId: string,
  through: number,
  annotations: readonly Annotation[],
  ydoc: Y.Doc,
  into: NoticeSettlement,
): void {
  const notices = noticeKeysAmong(documentId, annotations, ydoc);
  // Every record's bare-id key, as `noticeKeysAmong` reads them (sanitised
  // ids, raw map keys, raw `value.id`): an entry under one of these may be a
  // user record's, so the walk leaves it to master's rules.
  const bare = new Set<string>(annotations.map((ann) => ledgerKey(documentId, ann.id)));
  ydoc.getMap(Y_MAP_ANNOTATIONS).forEach((value, mapKey) => {
    bare.add(ledgerKey(documentId, mapKey));
    const id = (value as { id?: unknown } | null)?.id;
    if (typeof id === "string") bare.add(ledgerKey(documentId, id));
  });
  // Claude records by their bare ledger key.
  const claude = new Map<string, Annotation>();
  for (const ann of annotations) {
    if (ann.author === "claude") claude.set(ledgerKey(documentId, ann.id), ann);
  }
  for (const entry of deliveryRegistry.entriesIn(documentId)) {
    if (entry.seq > through) break;
    if (entry.kind !== "a" || bare.has(entry.base)) continue;
    const cut = entry.base.lastIndexOf("#");
    const record = cut > 0 ? claude.get(entry.base.slice(0, cut)) : undefined;
    // A record that is gone stays settled: if it comes back (an Undo of a
    // delete), it is the same notice.
    if (!record) continue;
    if (notices.has(entry.base) && (record.editedAt ?? 0) === entry.editedAt) {
      into.versions.set(entry.base, entry.editedAt);
      continue;
    }
    // Its record stands at another status (R1.3a), or at another version.
    if (inboxLedgerKey(documentId, record) !== entry.base || notices.has(entry.base)) {
      into.ended.push(entry);
    }
  }
}

/**
 * End the settled marks a committed poll observed changing
 * (`NoticeSettlement.ended`), on documents it read as their holder: retire
 * each entry, and forget its cursor-less ledger key, so a later return to
 * that state is a new notice. Only ever re-owes.
 */
export function endObservedNotices(ended: readonly RegistryEntry[]): void {
  for (const entry of ended) {
    deliveryRegistry.retire(entry);
    // Only a key that still records this version or an older one: a holder
    // handed the current version of the same key keeps it.
    const known = surfacedIds.get(entry.base);
    if (known !== undefined && known <= entry.editedAt) surfacedIds.delete(entry.base);
  }
}

/**
 * A pass's annotation ledger with the notice rule applied: a settled notice
 * key reads as seen at its settled version ({@link settleNotices}), so the
 * collectors never hand it, never refresh it and never count it as an item
 * (a document whose only items are settled notices yields nothing and is
 * not claimed). Writes go to the wrapped ledger unchanged.
 */
export class SettledNoticeLedger implements InboxLedger {
  constructor(
    private readonly inner: InboxLedger,
    private readonly settlement: NoticeSettlement,
  ) {}
  get(key: string): number | undefined {
    const own = this.inner.get(key);
    const settled = this.settlement.versions.get(key);
    if (settled === undefined) return own;
    return own === undefined || settled > own ? settled : own;
  }
  set(key: string, value: number): void {
    this.inner.set(key, value);
  }
  has(key: string): boolean {
    return this.get(key) !== undefined;
  }
}

/**
 * The thread entries on one document that a final Claude reply's `answers`
 * covers (#2360 PR B, the handled filter; `docs/plans/2360-thread-replies.md`
 * §3 and §5): a user comment at its CURRENT version (`c:<editedAt>`), and a
 * user reply (`r:<replyId>`), each listed by a final Claude reply on its own
 * thread (`settledKeysByThread`). No clock is compared: an edit makes a new
 * comment key, so it is no longer handled, and a new user reply has its own
 * key; an in-progress acknowledgement, the local model's reply and a row
 * written before #2360 settle nothing (`isFinalClaudeThreadReply`).
 *
 * Keyed as the inbox's ledgers are (`ledgerKey`), so the collectors' ledgers
 * and the waiting rule read one answer. It is recomputed from persisted rows
 * on every read and nothing in the registry depends on it: an entry the
 * filter skips is retired as any unhanded entry is (`carryHeld`, the
 * handover), so a handled mark that is later lost re-owes its item rather
 * than leaving it read as delivered (a deliberate departure from the plan's
 * "marked acknowledged", ADR-054's #2360 PR B amendment). It applies no gate of its
 * own: it only ever withholds, and every record it names is still judged by
 * the collectors' gates (author, type, audience, Solo, ADR-027) before
 * anything is handed, so a record no collector would hand (a note, a private
 * comment, Claude's own record, whose ledger key carries its status) gains
 * nothing by being named here. The one exception is a key collision: a record
 * whose bare key is a current Claude record's notice key (ids are
 * client-written) is never handled, so no notice is hidden by it.
 */
export interface HandledThreadKeys {
  /** User comments handled at their current version: ledger key → that version, normalized as its key is (`finiteOrNull(editedAt) ?? 0`). */
  readonly comments: ReadonlyMap<string, number>;
  /** User replies handled, by ledger key. */
  readonly replies: ReadonlySet<string>;
}

export const NOTHING_HANDLED: HandledThreadKeys = Object.freeze({
  comments: new Map<string, number>(),
  replies: new Set<string>(),
});

/** {@link HandledThreadKeys} over records already read. Reads the replies map; writes nothing. */
export function handledThreadKeysAmong(
  documentId: string,
  annotations: readonly Annotation[],
  ydoc: Y.Doc,
): HandledThreadKeys {
  const rows = [...ydoc.getMap(Y_MAP_ANNOTATION_REPLIES).values()];
  const settled = settledKeysByThread(rows);
  if (settled.size === 0) return NOTHING_HANDLED;
  const noticeKeys = new Set<string>();
  for (const ann of annotations) {
    if (ann.author === "claude") noticeKeys.add(inboxLedgerKey(documentId, ann));
  }
  const comments = new Map<string, number>();
  for (const ann of annotations) {
    if (!settled.get(ann.id)?.has(commentEntryKey(ann.editedAt))) continue;
    const key = ledgerKey(documentId, ann.id);
    if (!noticeKeys.has(key)) comments.set(key, finiteOrNull(ann.editedAt) ?? 0);
  }
  const replies = new Set<string>();
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const reply = row as Partial<AnnotationReply>;
    if (typeof reply.id !== "string" || typeof reply.annotationId !== "string") continue;
    if (settled.get(reply.annotationId)?.has(replyEntryKey(reply.id))) {
      replies.add(ledgerKey(documentId, reply.id));
    }
  }
  return { comments, replies };
}

/**
 * The handled filter on the comment ledger (#2360 PR B; flag on only, the
 * scoped poll wraps it): a handled user comment reads as already surfaced at
 * its current version, so the collector excludes it — no hand-out, no stamp,
 * no drop logged (exclusion, ownership design §6.2). `handled` is read at
 * call time: the pass fills it once it has read the document's records.
 */
export class HandledThreadLedger implements InboxLedger {
  constructor(
    private readonly inner: InboxLedger,
    private readonly handled: () => HandledThreadKeys,
  ) {}
  get(key: string): number | undefined {
    const own = this.inner.get(key);
    const version = this.handled().comments.get(key);
    if (version === undefined) return own;
    return own === undefined || version > own ? version : own;
  }
  set(key: string, value: number): void {
    this.inner.set(key, value);
  }
  has(key: string): boolean {
    return this.get(key) !== undefined;
  }
}

/** The handled filter on the reply ledger: a handled user reply reads as already surfaced. */
export class HandledReplyLedger implements ReplyLedger {
  constructor(
    private readonly inner: ReplyLedger,
    private readonly handled: () => HandledThreadKeys,
  ) {}
  has(key: string): boolean {
    return this.handled().replies.has(key) || this.inner.has(key);
  }
  add(key: string): unknown {
    return this.inner.add(key);
  }
}

/**
 * A per-document view of an inbox ledger that BUFFERS its writes (#2187).
 * Reads see the module ledger plus this pass's own writes; nothing reaches the
 * module ledger until `commit()`, which runs only once the whole poll's
 * response has validated (PR #2225 review). A default poll isolates a document
 * that throws, and a write that landed before the throw would mark items
 * delivered that the poll then discarded — lost for the server run. Buffering
 * makes that impossible whichever read throws, rather than relying on every
 * throwing read staying above the first stamp.
 *
 * A plain class over a private buffer, not a `Map` subclass: a subclass
 * inherited `size`, `forEach`, `entries` and `delete`, every one of which
 * silently answered for the buffer alone.
 */
class StagedInboxLedger implements InboxLedger {
  readonly #ledger: Map<string, number>;
  readonly #staged = new Map<string, number>();
  constructor(ledger: Map<string, number>) {
    this.#ledger = ledger;
  }
  get(key: string): number | undefined {
    return this.#staged.has(key) ? this.#staged.get(key) : this.#ledger.get(key);
  }
  set(key: string, value: number): void {
    this.#staged.set(key, value);
  }
  has(key: string): boolean {
    return this.#staged.has(key) || this.#ledger.has(key);
  }
  commit(): void {
    for (const [key, value] of this.#staged) this.#ledger.set(key, value);
  }
  /** This pass's writes, so a commit can also register them (see `teeLegacyCommit`). */
  staged(): ReadonlyMap<string, number> {
    return this.#staged;
  }
}

/** {@link StagedInboxLedger} for the reply ledger. */
class StagedReplyLedger implements ReplyLedger {
  readonly #ledger: Set<string>;
  readonly #staged = new Set<string>();
  constructor(ledger: Set<string>) {
    this.#ledger = ledger;
  }
  has(key: string): boolean {
    return this.#staged.has(key) || this.#ledger.has(key);
  }
  add(key: string): void {
    this.#staged.add(key);
  }
  commit(): void {
    for (const key of this.#staged) this.#ledger.add(key);
  }
  /** This pass's writes, so a commit can also register them (see `teeLegacyCommit`). */
  staged(): ReadonlySet<string> {
    return this.#staged;
  }
}

/**
 * A cursor-less poll's commit, mirrored into the cursor registry: each item it
 * returned is registered (so a cursor reader whose mark is below it is still
 * handed it — a cursor-less drain hides nothing from a cursor reader) and
 * acknowledged at once (so a FRESH reader does not repeat it: the legacy
 * contract treats returning as delivering).
 */
function teeLegacyCommit(
  documentId: string,
  surfaced: StagedInboxLedger,
  replySurfaced: StagedReplyLedger,
  /** Told of each entry that existed unacknowledged before this commit acknowledged it. */
  ackedExisting: (entry: RegistryEntry) => void = () => {},
): void {
  const ack = (kind: "a" | "r", base: string, editedAt: number) => {
    const known = deliveryRegistry.lookup(kind, base, editedAt);
    if (known && !known.acked) ackedExisting(known);
    deliveryRegistry.markAcked(deliveryRegistry.assign(kind, documentId, base, editedAt));
  };
  for (const [base, editedAt] of surfaced.staged()) ack("a", base, editedAt);
  for (const base of replySurfaced.staged()) ack("r", base, 0);
}

/**
 * The {@link InboxLedger} a CURSOR reader's pass uses (#2064, #2294): the
 * reader's own view of one document, answered from the shared registry.
 *
 * `get(base)` is the newest `editedAt` among the versions of `base` this reader
 * has seen (`seenBy` — handed, or passed by its mark; `carryHeld`'s PASSED arm
 * is where the two differ) — so `edited: true`, `hasUnaccountedEdit` and the
 * #1770 status dimension all keep their meaning PER READER — plus this pass's own
 * writes, mirroring {@link StagedInboxLedger}'s read-your-writes. `set`
 * registers the version (assigning a seq the first time any poll returns it)
 * and records it as delivered in this pass. Assigning is not acknowledging, so
 * nothing here needs staging: the reader acknowledges by passing the next
 * cursor back.
 */
export class CursorInboxLedger implements InboxLedger {
  readonly #staged = new Map<string, number>();
  constructor(
    private readonly registry: DeliveryRegistry,
    private readonly scope: string,
    private readonly view: ScopeView,
    private readonly delivered: Set<RegistryEntry>,
  ) {}
  get(key: string): number | undefined {
    if (this.#staged.has(key)) return this.#staged.get(key);
    let newest: number | undefined;
    for (const entry of this.registry.versionsOf("a", key)) {
      if (seenBy(this.view, entry) && (newest === undefined || entry.editedAt > newest)) {
        newest = entry.editedAt;
      }
    }
    return newest;
  }
  set(key: string, value: number): void {
    this.#staged.set(key, value);
    this.delivered.add(this.registry.assign("a", this.scope, key, value));
  }
  has(key: string): boolean {
    return this.get(key) !== undefined;
  }
}

/** {@link CursorInboxLedger} for user replies (one version per reply id). */
export class CursorReplyLedger implements ReplyLedger {
  readonly #staged = new Set<string>();
  constructor(
    private readonly registry: DeliveryRegistry,
    private readonly scope: string,
    private readonly view: ScopeView,
    private readonly delivered: Set<RegistryEntry>,
  ) {}
  has(key: string): boolean {
    return (
      this.#staged.has(key) ||
      this.registry.versionsOf("r", key).some((entry) => seenBy(this.view, entry))
    );
  }
  add(key: string): void {
    this.#staged.add(key);
    this.delivered.add(this.registry.assign("r", this.scope, key, 0));
  }
}

/**
 * What one poll registered and committed, per document, so it can be undone
 * (the scope PR, R1.7; flag on only): the registry counter before the
 * document's pass (every entry in its scope above that is this poll's: only a
 * pass registers in a document scope, and the poll is synchronous), and the
 * cursor-less ledger keys its commit wrote, with what each held before and
 * what this poll wrote there.
 */
export interface PassLog {
  counterBefore: Map<string, number>;
  legacyWrites: Map<
    string,
    {
      /** `[key, what it held before, what this poll wrote]`. */
      surfaced: Array<[string, number | undefined, number]>;
      replies: Array<[string, boolean]>;
    }
  >;
  /**
   * Per document, entries that existed and were unacknowledged before this
   * cursor-less poll's commit acknowledged them (`teeLegacyCommit`), so a
   * refused claim can take the acknowledgement back.
   */
  ackedExisting: Map<string, RegistryEntry[]>;
}

/**
 * Undo what this poll left on `documentId` (flag on only, R1.7): retire the
 * registry entries its pass created there, so they hide nothing from the next
 * reader, and put back the cursor-less ledger keys its commit wrote. Entries
 * created by earlier polls, chat entries and hand-out tokens are untouched.
 *
 * `ownKeysOnly` is the undo of a claim whose ownership change ran but left
 * the caller without the document (outcome `changed`): the handover inside
 * that change deleted keys on purpose, to re-owe them, so a key is put back
 * only where it still holds exactly what this poll wrote. That takes back the
 * notice keys the handover keeps, so a cursor-less next holder is handed the
 * notice this caller, which never held the document, was handed (the
 * notice-rule PR, R1.6); a key the handover deleted stays deleted.
 */
export function undoPassOn(
  log: PassLog,
  documentId: string,
  options: { ownKeysOnly?: boolean } = {},
): void {
  const before = log.counterBefore.get(documentId);
  if (before !== undefined) {
    deliveryRegistry.retireWhere(documentId, (entry) => entry.seq > before);
  }
  // Acknowledgements this cursor-less poll made of entries that predated it
  // (only re-owes).
  for (const entry of log.ackedExisting.get(documentId) ?? []) {
    deliveryRegistry.unacknowledge(entry);
  }
  log.ackedExisting.delete(documentId);
  const writes = log.legacyWrites.get(documentId);
  if (!writes) return;
  for (const [key, prior, wrote] of writes.surfaced) {
    if (options.ownKeysOnly && surfacedIds.get(key) !== wrote) continue;
    if (prior === undefined) surfacedIds.delete(key);
    else surfacedIds.set(key, prior);
  }
  for (const [key, had] of writes.replies) {
    if (options.ownKeysOnly && !replySurfacedIds.has(key)) continue;
    if (!had) replySurfacedIds.delete(key);
  }
  log.legacyWrites.delete(documentId);
}

/** {@link undoPassOn} for every document this poll touched. */
export function undoPass(log: PassLog): void {
  for (const id of new Set([
    ...log.counterBefore.keys(),
    ...log.legacyWrites.keys(),
    ...log.ackedExisting.keys(),
  ])) {
    undoPassOn(log, id);
  }
}

/** The two ledgers one document's pass reads and writes, and how to commit them. */
export interface DocumentLedgers {
  surfaced: InboxLedger;
  replySurfaced: ReplyLedger;
  /** Make the pass's writes durable. Call only once the whole response validated. */
  commit: () => void;
}

/** A cursor-less pass: the shared ledgers, staged, mirrored into the registry on commit. */
export function legacyLedgers(documentId: string, log: PassLog | null): DocumentLedgers {
  const surfaced = new StagedInboxLedger(surfacedIds);
  const replySurfaced = new StagedReplyLedger(replySurfacedIds);
  return {
    surfaced,
    replySurfaced,
    commit: () => {
      // Flag on only (`log` is null otherwise): what each key held before,
      // so a claim not applied can put it back (R1.7).
      if (log) {
        log.legacyWrites.set(documentId, {
          surfaced: [...surfaced.staged()].map(([key, wrote]) => [
            key,
            surfacedIds.get(key),
            wrote,
          ]),
          replies: [...replySurfaced.staged()].map((key) => [key, replySurfacedIds.has(key)]),
        });
      }
      surfaced.commit();
      replySurfaced.commit();
      teeLegacyCommit(documentId, surfaced, replySurfaced, (entry) => {
        if (!log) return;
        const list = log.ackedExisting.get(documentId) ?? [];
        list.push(entry);
        log.ackedExisting.set(documentId, list);
      });
    },
  };
}
