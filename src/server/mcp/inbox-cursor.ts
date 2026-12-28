/**
 * The caller-held inbox cursor (#2064, #2294).
 *
 * `tandem_checkInbox` used to keep ONE process-wide record of what it had
 * returned, and committed it before the response reached anybody. Two
 * consequences: a second Claude session polling the same server drained the
 * first one's items (#2064), and a response lost in transit lost its items for
 * the life of the process (#2294).
 *
 * Under the cursor contract the server keeps no per-reader state at all. It
 * keeps one ITEM-keyed registry: every item version any poll returns gets a
 * process-wide sequence number the first time it is returned. Each reader's
 * position — "every seq up to here, except these, has reached me" — lives
 * entirely in the opaque cursor it is handed and passes back on its next poll.
 * So a reader's acknowledgement is simply its next poll, a lost response is
 * re-delivered when the old cursor comes back, and one reader's position can
 * never move another's. Nothing here is keyed on `Mcp-Session-Id`,
 * `X-Claude-Session-Id` or any transport identity (CLAUDE.md: do not key new
 * per-client state on the legacy session id), and
 * `tests/server/inbox-cursor.test.ts` pins that this module imports neither.
 *
 * What a reader has seen, per scope (one scope per document, one for chat):
 *  - a numeric `mark` — every seq ≤ mark has reached it, except those in `held`;
 *  - `mark === null` — a FRESH reader (`"start"`, or a cursor this server cannot
 *    read). It has seen exactly what SOME reader has acknowledged (`acked`), so
 *    a new session is not handed the whole reply and resolution history of
 *    every open document; it gets what is still unacknowledged, plus anything
 *    never returned to anybody.
 *  - `held` — seqs at or below the mark that were withheld from this reader
 *    when its mark passed them (Solo hold, or a record `admit` refused), so a
 *    mark that moved past them does not lose them.
 *
 * For chat the cursor also carries the hand-out token of the response it came
 * in ({@link DeliveryRegistry.recordHandOut}), when that response handed any
 * chat out. Passing it back is the one proof that a model RECEIVED those
 * messages, which is what lets a reply to the latest of a batch settle the
 * earlier ones; a mark cannot prove it, since a mark also passes entries its
 * reader was never handed.
 *
 * Any OTHER entry a reader's mark passes without handing it over — the item
 * did not qualify at that moment — is retired from the registry
 * ({@link DeliveryRegistry.retire}), so the item gets a new seq if it ever
 * qualifies again.
 *
 * Every overflow resolves toward DUPLICATES, never loss: an oversize held list
 * lowers the mark below what it drops, and a cursor that does not fit the size
 * budget is folded into a lower mark. A cursor that cannot be read is treated
 * as fresh, which is loss-free only for one minted before a restart (the new
 * registry is empty, so a fresh reader is owed everything). One that is
 * malformed or altered within the same epoch — never one this server emitted
 * — reads as fresh too, so its holder counts what other readers acknowledged
 * as seen: that is the cost of a caller editing its cursor, which the tool
 * description forbids.
 *
 * Content never enters this module: entries hold item keys and integers only,
 * and a key is created only for an item that passed every privacy gate and was
 * returned, so notes and private records never get one, and an item the Solo
 * hold withholds has one only if some reader was handed it before the hold.
 * The cursor is encoded, not encrypted: it can name such an item's number and
 * document, though never its content.
 */

import { randomInt, randomUUID } from "node:crypto";
import { z } from "zod";
import { CTRL_ROOM } from "../../shared/constants.js";

/** Which kind of item an entry versions: annotation, user reply, or chat message. */
export type EntryKind = "a" | "r" | "c";

/** One returned item version. Removed only by {@link DeliveryRegistry.retire}, `retireWhere` or `reset`. */
export interface RegistryEntry {
  readonly seq: number;
  readonly kind: EntryKind;
  readonly scope: string;
  /** The item's ledger key (`inboxLedgerKey`, `ledgerKey`, or the chat message id). */
  readonly base: string;
  /** The version: an annotation's `editedAt` (0 if never edited); 0 for replies and chat. */
  readonly editedAt: number;
  /**
   * Some reader acknowledged it (or a cursor-less poll returned it). Reset only
   * by {@link DeliveryRegistry.unacknowledge}, the undo of a refused claim.
   */
  acked: boolean;
  /**
   * Chat only: a cursor reader that was HANDED this entry passed back the cursor
   * from that response (`confirmHandOut`) — proof some model received it. Not
   * `acked`, which a cursor-less return (whose response may be lost) also sets,
   * and which a fresh reader's acknowledgement sets on entries its mark passed
   * without handing them over. Never reset.
   */
  received: boolean;
}

/** How many chat hand-out tokens the registry keeps unspent. */
export const MAX_HAND_OUT_TOKENS = 4096;

/** Exclusive upper bound of a random hand-out token (2^48, `randomInt`'s limit). */
const HAND_OUT_TOKEN_SPACE = 2 ** 48;

/** The scope chat entries live in. Not a document id: it never appears in a cursor's `d`. */
export const CHAT_SCOPE = "\u0000chat";

/** A reader's position in one scope. */
export interface ScopeView {
  mark: number | null;
  held: ReadonlySet<number>;
}

/** Whether the reader holding `view` has already been handed `entry`. */
export function seenBy(view: ScopeView, entry: RegistryEntry): boolean {
  if (view.held.has(entry.seq)) return false;
  return view.mark === null ? entry.acked : entry.seq <= view.mark;
}

/**
 * The item-keyed, process-wide registry. Grows for the life of the process,
 * like the legacy ledgers do; `reset()` (via `resetInbox`) empties it and
 * changes the epoch, so every outstanding cursor reads as fresh.
 */
export class DeliveryRegistry {
  #epoch = "";
  #generation = 0;
  #counter = 0;
  readonly #byVersion = new Map<string, RegistryEntry>();
  readonly #bySeq = new Map<number, RegistryEntry>();
  readonly #byBase = new Map<string, RegistryEntry[]>();
  readonly #byScope = new Map<string, RegistryEntry[]>();
  readonly #unacked = new Map<string, Set<RegistryEntry>>();
  /** Chat hand-out token → the seqs that one response handed out. */
  readonly #handOuts = new Map<number, readonly number[]>();
  /** The same, keyed by the seq list, so an identical hand-out reuses its token. */
  readonly #handOutTokens = new Map<string, number>();
  /**
   * Told the scope of every entry whose acknowledgement changed (#2358 PR
   * 5a-3 review): acknowledged, unacknowledged, or retired while
   * acknowledged, the three changes that move what `documentWaiting` reads
   * (`handedAtOrAbove`). Unset (the default, and always while ownership is
   * off) nothing is told; set only by `ownership-publish.ts`'s
   * `startOwnershipPublishing`, flag on. Called synchronously, so it must be
   * cheap and must not throw (its caller is the inbox's commit).
   */
  #ackListener: ((scope: string) => void) | undefined;

  constructor() {
    this.reset();
  }

  /** Set or clear the acknowledgement listener (see `#ackListener`). */
  setAckListener(listener: ((scope: string) => void) | undefined): void {
    this.#ackListener = listener;
  }

  #ackChanged(scope: string): void {
    try {
      this.#ackListener?.(scope);
    } catch {
      // A listener's fault never reaches the inbox; it only delays a republish.
    }
  }

  /** Changes on every reset; a cursor from another epoch reads as fresh. */
  get epoch(): string {
    return this.#epoch;
  }

  /** The highest seq assigned so far (0 when none). */
  get counter(): number {
    return this.#counter;
  }

  reset(): void {
    this.#generation += 1;
    this.#epoch = `${randomUUID().slice(0, 8)}-${this.#generation}`;
    this.#counter = 0;
    this.#byVersion.clear();
    this.#bySeq.clear();
    this.#byBase.clear();
    this.#byScope.clear();
    this.#unacked.clear();
    this.#handOuts.clear();
    this.#handOutTokens.clear();
  }

  /**
   * Record that one cursor response hands out the chat `seqs`, and return the
   * token its next cursor carries (none when it hands out no chat). The token,
   * not the cursor's chat mark, is what proves receipt: a mark also passes
   * entries the reader was never handed (a fresh reader skips what is already
   * acknowledged or read). An unspent token is reused for the same seq list,
   * so a retry with the same cursor gets the same next cursor; whoever passes
   * it back proves a response holding exactly those seqs arrived. Only the
   * newest {@link MAX_HAND_OUT_TOKENS} are kept; a dropped one simply proves
   * nothing (a later duplicate, never a loss).
   */
  recordHandOut(seqs: readonly number[]): number | undefined {
    if (seqs.length === 0) return undefined;
    const key = seqs.join(",");
    const known = this.#handOutTokens.get(key);
    if (known !== undefined) return known;
    // Random, not sequential: a token is the one proof of receipt, so a caller
    // that edits its cursor must not be able to guess another reader's unspent
    // token by trying a neighbour (2^48 values, at most MAX_HAND_OUT_TOKENS live).
    let token = randomInt(1, HAND_OUT_TOKEN_SPACE);
    while (this.#handOuts.has(token)) token = randomInt(1, HAND_OUT_TOKEN_SPACE);
    this.#handOuts.set(token, [...seqs]);
    this.#handOutTokens.set(key, token);
    if (this.#handOuts.size > MAX_HAND_OUT_TOKENS) {
      const oldest = this.#handOuts.keys().next().value;
      if (oldest !== undefined) this.#spend(oldest);
    }
    return token;
  }

  #spend(token: number): readonly number[] | undefined {
    const seqs = this.#handOuts.get(token);
    if (!seqs) return undefined;
    this.#handOuts.delete(token);
    this.#handOutTokens.delete(seqs.join(","));
    return seqs;
  }

  /**
   * The cursor carrying `token` came back, so the response that minted it
   * arrived: mark what it handed out `received`. Unknown or spent tokens do
   * nothing; a token is spent on first use.
   *
   * Returns copies of the entries it marked (`base`, `seq`): the hand-out's entries still live now (one
   * retired since the hand-out, by a re-owe for instance, is not among them),
   * in hand-out order; empty for an unknown or spent token. The posts PR
   * (#2358, R3.8): with ownership on, the inbox settles a confirmed hand-out's
   * batch from this list at once, so the spend and the settling happen in one
   * step and a poll that fails afterwards cannot lose it. While ownership is
   * off the caller ignores it.
   */
  confirmHandOut(token: number): ReadonlyArray<{ readonly base: string; readonly seq: number }> {
    const seqs = this.#spend(token);
    if (!seqs) return [];
    const marked: Array<{ base: string; seq: number }> = [];
    for (const seq of seqs) {
      const entry = this.#bySeq.get(seq);
      if (!entry) continue;
      entry.received = true;
      marked.push({ base: entry.base, seq: entry.seq });
    }
    return marked;
  }

  lookup(kind: EntryKind, base: string, editedAt: number): RegistryEntry | undefined {
    return this.#byVersion.get(versionId(kind, base, editedAt));
  }

  /** The existing entry for this version, or a new one with the next seq. */
  assign(kind: EntryKind, scope: string, base: string, editedAt: number): RegistryEntry {
    const id = versionId(kind, base, editedAt);
    const known = this.#byVersion.get(id);
    if (known) return known;
    this.#counter += 1;
    const entry: RegistryEntry = {
      seq: this.#counter,
      kind,
      scope,
      base,
      editedAt,
      acked: false,
      received: false,
    };
    this.#byVersion.set(id, entry);
    this.#bySeq.set(entry.seq, entry);
    push(this.#byBase, baseId(kind, base), entry);
    push(this.#byScope, scope, entry);
    let unacked = this.#unacked.get(scope);
    if (!unacked) {
      unacked = new Set();
      this.#unacked.set(scope, unacked);
    }
    unacked.add(entry);
    return entry;
  }

  /** Every live (unretired) version of one item, oldest seq first. */
  versionsOf(kind: EntryKind, base: string): readonly RegistryEntry[] {
    return this.#byBase.get(baseId(kind, base)) ?? [];
  }

  /** Every live (unretired) entry in a scope, in seq order. */
  entriesIn(scope: string): readonly RegistryEntry[] {
    return this.#byScope.get(scope) ?? [];
  }

  /** Whether `seq` still names a live (unretired) entry in `scope`. */
  isLive(scope: string, seq: number): boolean {
    return this.#bySeq.get(seq)?.scope === scope;
  }

  /**
   * Every live entry in `scope` the reader at `view` has not seen (`seenBy`
   * false), without walking the scope's whole history: a fresh reader's are
   * the unacknowledged ones, a numeric mark's are those above it (a binary
   * search, the list being in seq order), plus the held seqs either way.
   */
  unseenIn(scope: string, view: ScopeView): RegistryEntry[] {
    const out: RegistryEntry[] = [];
    for (const seq of view.held) {
      const entry = this.#bySeq.get(seq);
      // A held seq above a numeric mark is collected by the range below.
      if (entry?.scope === scope && (view.mark === null || seq <= view.mark)) out.push(entry);
    }
    if (view.mark === null) {
      for (const entry of this.#unacked.get(scope) ?? []) {
        if (!view.held.has(entry.seq)) out.push(entry);
      }
      return out;
    }
    const entries = this.#byScope.get(scope) ?? [];
    let lo = 0;
    let hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((entries[mid] as RegistryEntry).seq <= view.mark) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < entries.length; i++) out.push(entries[i] as RegistryEntry);
    return out;
  }

  /**
   * Forget that this version was ever returned, for EVERY reader: it leaves
   * `lookup`, `versionsOf` and `entriesIn`, so if the item qualifies again at
   * the same version, `assign` gives it a NEW seq — above every outstanding
   * mark, so every reader is owed it again.
   *
   * Why this exists: a reader whose mark passes an entry it was never handed,
   * because the item did not qualify at that moment (a resolved user comment,
   * a Claude record whose status moved, a deleted record, one made private),
   * would otherwise count it as delivered when the item qualifies again at the
   * same version — the user's Undo, a restore — and never be handed it. The
   * registry cannot tell that reader from one that WAS handed it (both cursors
   * say only "my mark is past it"), so retiring re-owes it to both: the reader
   * that had it gets a duplicate. Holding the seq in the passing reader's
   * cursor instead would be exact, but those held lists grow with every item
   * another session settles first, and an overflowing held list lowers the
   * mark — re-delivering everything above it on every poll.
   *
   * Only ever re-owes: a reader's ledger reading lower can only admit more.
   */
  retire(entry: RegistryEntry): void {
    const id = versionId(entry.kind, entry.base, entry.editedAt);
    if (this.#byVersion.get(id) !== entry) return;
    this.#byVersion.delete(id);
    this.#bySeq.delete(entry.seq);
    remove(this.#byBase, baseId(entry.kind, entry.base), entry);
    remove(this.#byScope, entry.scope, entry);
    this.#unacked.get(entry.scope)?.delete(entry);
    if (entry.acked) this.#ackChanged(entry.scope);
  }

  /**
   * {@link retire} every entry of one DOCUMENT scope that `drop` selects, in
   * one pass over the scope (per-entry `retire` searches the scope's list each
   * time, which is quadratic for a whole scope). Returns how many went.
   *
   * Two phases, so a `drop` that throws has changed nothing: the scope is
   * partitioned first, and only then are the dropped entries removed from
   * every index. The kept entries stay in seq order, which `unseenIn`'s
   * binary search relies on, and a scope left with none stops being listed
   * by `documentScopes`.
   *
   * Never the chat scope: a chat entry carries `received` and hand-out
   * tokens, which only `reset` may forget. Two callers, both in
   * the inbox: the ownership handover (`handOverDocumentInbox`, `inbox/state.ts`)
   * and the scope PR's undo of a failed or unclaimed poll (`undoPassOn`,
   * `inbox/ledgers.ts`).
   */
  retireWhere(scope: string, drop: (entry: RegistryEntry) => boolean): number {
    if (scope === CHAT_SCOPE) return 0;
    const entries = this.#byScope.get(scope);
    if (!entries) return 0;
    const kept: RegistryEntry[] = [];
    const dropped: RegistryEntry[] = [];
    for (const entry of entries) (drop(entry) ? dropped : kept).push(entry);
    if (dropped.length === 0) return 0;
    const unacked = this.#unacked.get(scope);
    for (const entry of dropped) {
      const id = versionId(entry.kind, entry.base, entry.editedAt);
      if (this.#byVersion.get(id) === entry) this.#byVersion.delete(id);
      if (this.#bySeq.get(entry.seq) === entry) this.#bySeq.delete(entry.seq);
      remove(this.#byBase, baseId(entry.kind, entry.base), entry);
      unacked?.delete(entry);
    }
    if (kept.length > 0) this.#byScope.set(scope, kept);
    else this.#byScope.delete(scope);
    if (dropped.some((entry) => entry.acked)) this.#ackChanged(scope);
    return dropped.length;
  }

  /** The highest seq in a scope, or 0. */
  maxSeq(scope: string): number {
    const entries = this.#byScope.get(scope);
    return entries && entries.length > 0 ? (entries[entries.length - 1]?.seq ?? 0) : 0;
  }

  /** Document scopes with at least one entry. */
  documentScopes(): string[] {
    return [...this.#byScope.keys()].filter((scope) => scope !== CHAT_SCOPE);
  }

  /**
   * Record that a reader at `view` has acknowledged everything it has seen in
   * `scope`. Feeds only the FRESH-reader floor; it never changes what a reader
   * with a numeric mark is owed.
   */
  acknowledge(scope: string, view: ScopeView): void {
    if (view.mark === null) return;
    const unacked = this.#unacked.get(scope);
    if (!unacked) return;
    for (const entry of unacked) {
      if (entry.seq <= view.mark && !view.held.has(entry.seq)) this.markAcked(entry);
    }
  }

  /**
   * Take back an acknowledgement this process just made, for a live entry
   * only: the inbox's undo of a cursor-less poll whose claim was refused at
   * commit (the scope PR, R1.7), which acknowledged an entry that predated it.
   * Only re-owes, like {@link retire}.
   */
  unacknowledge(entry: RegistryEntry): void {
    if (this.#bySeq.get(entry.seq) !== entry || !entry.acked) return;
    entry.acked = false;
    let unacked = this.#unacked.get(entry.scope);
    if (!unacked) {
      unacked = new Set();
      this.#unacked.set(entry.scope, unacked);
    }
    unacked.add(entry);
    this.#ackChanged(entry.scope);
  }

  markAcked(entry: RegistryEntry): void {
    const was = entry.acked;
    entry.acked = true;
    this.#unacked.get(entry.scope)?.delete(entry);
    if (!was) this.#ackChanged(entry.scope);
  }
}

function versionId(kind: EntryKind, base: string, editedAt: number): string {
  return `${kind}\u0000${base}\u0000${editedAt}`;
}

function baseId(kind: EntryKind, base: string): string {
  return `${kind}\u0000${base}`;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function remove<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (!list) return;
  const index = list.indexOf(value);
  if (index !== -1) list.splice(index, 1);
  if (list.length === 0) map.delete(key);
}

/** The process-wide registry `tandem_checkInbox` uses. */
export const deliveryRegistry = new DeliveryRegistry();

/**
 * The registry base of a document item: a user comment's or a user reply's
 * ledger key (`inbox/state.ts`' `ledgerKey` delegates here, so the format has
 * one spelling).
 */
export function documentItemKey(documentId: string, itemId: string): string {
  return `${documentId}:${itemId}`;
}

/**
 * Whether the registry holds a live ACKNOWLEDGED entry of `kind` for item
 * `id` on `documentId` at version `version` or above, registered above
 * `aboveSeq` (#2360, condition (b) of the plan's §3): the read
 * `documentWaiting`'s `handedAtOrAbove` makes, narrowed to entries newer than
 * the caller's hold mark (its ownership entry's `holdSinceSeq`, passed in), so an
 * entry some other reader acknowledged before the caller's hold began never
 * counts as the caller's (PR B, closing PR A's known gap). Asked only about user
 * comments (`"a"`, version `editedAt`) and user replies (`"r"`, version 0),
 * whose registry base is the bare item key.
 */
export function acknowledgedAtOrAbove(
  kind: "a" | "r",
  documentId: string,
  id: string,
  version: number,
  aboveSeq: number,
): boolean {
  return deliveryRegistry
    .versionsOf(kind, documentItemKey(documentId, id))
    .some((entry) => entry.acked && entry.editedAt >= version && entry.seq > aboveSeq);
}

// ── The cursor ───────────────────────────────────────────────────────────────

/** A decoded cursor: one reader's whole position. */
export interface ReaderCursor {
  /** The mark of every document scope not listed in `docs`. */
  m: number | null;
  docs: Map<string, ScopeView>;
  chat: ScopeView;
  /** The chat hand-out token of the response that carried this cursor, if it handed out chat. */
  handOut?: number;
}

/** What the caller passes on its first poll. */
export const START_CURSOR = "start";

/** Upper bound on an encoded cursor, both accepted and emitted. */
export const MAX_CURSOR_LENGTH = 8192;

/** Upper bound on one scope's held list and on the number of listed documents. */
export const MAX_CURSOR_ENTRIES = 256;

const markSchema = z.number().int().min(0).nullable();
const seqSchema = z.number().int().min(1);

const cursorWireSchema = z.strictObject({
  v: z.literal(1),
  e: z.string().min(1).max(64),
  m: markSchema,
  c: z
    .tuple([markSchema], seqSchema)
    .refine((t) => t.length <= MAX_CURSOR_ENTRIES + 1, "held list too long"),
  // An array of tuples, not a record: a JSON key of `__proto__` never becomes
  // an object key anywhere in this path.
  d: z
    .array(
      z
        .tuple([z.string().min(1).max(256), markSchema], seqSchema)
        .refine((t) => t.length <= MAX_CURSOR_ENTRIES + 2, "held list too long"),
    )
    .max(MAX_CURSOR_ENTRIES)
    .optional(),
  t: z.number().int().min(1).optional(),
});

type CursorWire = z.infer<typeof cursorWireSchema>;

/** A reader that has seen nothing anyone has not acknowledged. */
export function freshCursor(): ReaderCursor {
  return { m: null, docs: new Map(), chat: { mark: null, held: new Set() } };
}

/**
 * Read a caller's cursor. Anything this server cannot vouch for — malformed,
 * oversize, altered, or minted before a restart — reads as FRESH. After a
 * restart that hides nothing (the registry is empty); within one epoch it
 * hides what other readers acknowledged from a caller that edited its cursor
 * (see the module header). `recognised` is false for every such input except
 * the literal `"start"`, so the summary can say why items repeated.
 */
export function decodeCursor(
  raw: string,
  registry: DeliveryRegistry = deliveryRegistry,
): { cursor: ReaderCursor; recognised: boolean } {
  if (raw === START_CURSOR) return { cursor: freshCursor(), recognised: true };
  const unrecognised = { cursor: freshCursor(), recognised: false };
  if (raw.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(raw)) return unrecognised;
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return unrecognised;
  }
  const parsed = cursorWireSchema.safeParse(json);
  if (!parsed.success) return unrecognised;
  const wire = parsed.data;
  if (wire.e !== registry.epoch) return unrecognised;

  const counter = registry.counter;
  const clamp = (mark: number | null): number | null =>
    mark === null ? null : Math.min(mark, counter);
  const view = (mark: number | null, held: readonly number[]): ScopeView => {
    const clamped = clamp(mark);
    // A held seq above the mark means nothing: it is owed anyway.
    return {
      mark: clamped,
      held: new Set(held.filter((seq) => clamped !== null && seq <= clamped)),
    };
  };
  const docs = new Map<string, ScopeView>();
  for (const [id, mark, ...held] of wire.d ?? []) {
    // CTRL_ROOM is never a document; a duplicate id is not something this
    // server emits. Either way the cursor was not ours.
    if (id === CTRL_ROOM || id === CHAT_SCOPE || docs.has(id)) return unrecognised;
    docs.set(id, view(mark, held));
  }
  const [chatMark, ...chatHeld] = wire.c;
  return {
    cursor: {
      m: clamp(wire.m),
      docs,
      chat: view(chatMark, chatHeld),
      ...(wire.t !== undefined ? { handOut: wire.t } : {}),
    },
    recognised: true,
  };
}

/**
 * Cap one held list at {@link MAX_CURSOR_ENTRIES}, keeping the LOWEST seqs and
 * lowering the mark to just below the lowest one dropped, so every dropped seq
 * is owed again (as are the delivered ones above it: duplicates, not loss).
 */
function capHeld(view: ScopeView): ScopeView {
  if (view.held.size <= MAX_CURSOR_ENTRIES) return view;
  const sorted = [...view.held].sort((a, b) => a - b);
  const firstDropped = sorted[MAX_CURSOR_ENTRIES] ?? 1;
  return { mark: firstDropped - 1, held: new Set(sorted.slice(0, MAX_CURSOR_ENTRIES)) };
}

/**
 * The lowest numeric mark that still owes everything `view` is owed. A held
 * list cannot be folded into a bare mark without going below it; a fresh
 * (null) mark folds to 0, since "everything" is the only numeric mark that
 * owes every unacknowledged item.
 */
function foldedMark(view: ScopeView): number {
  if (view.held.size > 0) return Math.min(...view.held) - 1;
  return view.mark ?? 0;
}

function toWire(cursor: ReaderCursor, epoch: string): CursorWire {
  const d: CursorWire["d"] = [];
  for (const [id, view] of cursor.docs) {
    if (view.mark === cursor.m && view.held.size === 0) continue;
    d.push([id, view.mark, ...[...view.held].sort((a, b) => a - b)]);
  }
  return {
    v: 1,
    e: epoch,
    m: cursor.m,
    c: [cursor.chat.mark, ...[...cursor.chat.held].sort((a, b) => a - b)],
    ...(d.length > 0 ? { d } : {}),
    ...(cursor.handOut !== undefined ? { t: cursor.handOut } : {}),
  };
}

function serialize(wire: CursorWire): string {
  return Buffer.from(JSON.stringify(wire), "utf8").toString("base64url");
}

/**
 * Encode a cursor, folding it until it fits {@link MAX_CURSOR_LENGTH} and the
 * entry caps — so the server never emits a cursor its own decoder would read
 * as fresh. Each fold drops the largest listed document into the shared mark,
 * lowering that mark first so the document loses nothing.
 */
export function encodeCursor(
  cursor: ReaderCursor,
  registry: DeliveryRegistry = deliveryRegistry,
): string {
  let m = cursor.m;
  const docs = new Map<string, ScopeView>();
  for (const [id, view] of cursor.docs) docs.set(id, capHeld(view));
  let chat = capHeld(cursor.chat);
  for (;;) {
    const wire = toWire(
      { m, docs, chat, ...(cursor.handOut !== undefined ? { handOut: cursor.handOut } : {}) },
      registry.epoch,
    );
    const encoded = serialize(wire);
    const listed = wire.d?.length ?? 0;
    if (encoded.length <= MAX_CURSOR_LENGTH && listed <= MAX_CURSOR_ENTRIES) return encoded;
    if (listed > 0) {
      let widest: string | undefined;
      let widestSize = -1;
      for (const [id, view] of docs) {
        if (view.mark === m && view.held.size === 0) continue;
        if (view.held.size > widestSize) {
          widest = id;
          widestSize = view.held.size;
        }
      }
      if (widest === undefined) break;
      const folded = foldedMark(docs.get(widest) as ScopeView);
      // Every unlisted document shares `m`, so it may only go DOWN (a fresh
      // null mark has no numeric equivalent that loses nothing but 0).
      m = Math.min(m ?? 0, folded);
      docs.delete(widest);
      // Listed documents whose own mark now equals `m` drop out on their own.
      continue;
    }
    // Only chat's held list is left to shrink.
    if (chat.held.size === 0) break;
    chat = { mark: foldedMark(chat), held: new Set() };
  }
  // Unreachable: neither `break` can fire before the loop returns — `widest`
  // is found whenever anything is listed, and a cursor with nothing listed and
  // no held seqs is a few dozen bytes. Should it ever be reached, the answer is
  // NOT `"start"`: a fresh reader counts whatever another reader acknowledged
  // as seen, so it would hide those items from this one. Mark 0 everywhere
  // owes every entry (duplicates, never loss) and always fits.
  return serialize(
    toWire({ m: 0, docs: new Map(), chat: { mark: 0, held: new Set() } }, registry.epoch),
  );
}
