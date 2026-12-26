/**
 * Scratchpad persistence + close-warning hook (#864).
 *
 * A scratchpad (synthetic path `upload://scratchpad/<uuid>/Scratchpad.md`) has
 * no file. The server reopens the ones open when it stopped (#2361), and closing
 * the tab discards it. This hook covers what the server cannot:
 *
 *  1. Observes each open scratchpad tab's Y.Doc `update` event and persists its
 *     plain-text content to localStorage (debounced) keyed by install id plus
 *     the scratchpad UUID — NOT by docHash. All scratchpads collapse to one
 *     docHash, so keying by hash would let concurrent scratchpads overwrite each
 *     other's recovery content; the install segment is #1387.
 *  2. Restores the most-recently-persisted unsaved scratchpad content into a
 *     freshly-opened scratchpad (each Ctrl+N mints a new UUID, so recovery
 *     targets the latest persisted text rather than an exact UUID match). When
 *     the server reopened a scratchpad without text this browser still has, that
 *     text goes to a new scratchpad instead (`scratchpad-recovery.ts`).
 *  3. Registers a `beforeunload` warning when any scratchpad has unsaved
 *     content, and exposes `hasUnsavedContent(uuid)` for the tab-close
 *     confirmation.
 *
 * All localStorage access is wrapped in try/catch — some browsers (incognito,
 * storage-disabled) throw on access (CLAUDE.md gotcha).
 *
 * Only document text is persisted here; the server's copy also has the notes.
 */
import type { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import { isScratchpadPath, scratchpadUuidFromPath } from "../../shared/paths.js";
import { notifyUser } from "../actions/executor.js";
import type { OpenTab } from "../types.js";
import { type Debounced, debounce } from "../utils/debounce.js";
import { encodeHeldEdits, fillBlank, holdsEdits, isBlankFragment } from "./scratchpad-recovery.js";
import {
  keysWithPrefix,
  readCopy,
  readStorage,
  removeCopy,
  removeStorage,
  type SavedCopy,
  writeCopy,
  writeStorage,
} from "./scratchpad-storage.js";

/**
 * localStorage key for a scratchpad's persisted text.
 *
 * Keyed by INSTALL as well as UUID (#1387). Successive Tandem servers are
 * reached at the same host:port, which is one `localStorage` bucket, so a key
 * carrying only the UUID is readable by all of them in turn — and since a
 * fresh scratchpad has no key of its own, the
 * latest-pointer fallback below would restore one server's content into
 * another's document. Scoping by install makes that lookup miss, which is the
 * whole fix; see `utils/install-id.ts` for why the server's session-store path
 * is the right discriminator and `generationId` is not.
 */
export function scratchpadStorageKey(installId: string, uuid: string): string {
  return `tandem:scratchpad:${installId}:${uuid}`;
}

/**
 * Pointer to the UUID of the most recently persisted unsaved scratchpad, per
 * install. Must be install-scoped for the same reason as the content key — a
 * global pointer would send every install to the same content.
 *
 * The `tandem:scratchpad:` prefix is load-bearing beyond tidiness: the E2E
 * cleanups clear recovery by prefix match, so keeping it means that clearing
 * still reaches both key kinds, for every install.
 *
 * Delegates to `scratchpadStorageKey` rather than repeating its template —
 * `"latest"` can never collide with a real scratchpad UUID, and hand-writing
 * the same prefix twice would let a future format change (e.g. a version
 * segment) update one and not the other, desyncing the content key from its
 * own pointer.
 */
function scratchpadLatestKey(installId: string): string {
  return scratchpadStorageKey(installId, "latest");
}

/** Text set aside from the scratchpad `uuid`, waiting for an empty one (#2361). */
function setAsideKey(installId: string, uuid = ""): string {
  return scratchpadStorageKey(installId, `set-aside-${uuid}`);
}

/**
 * Text typed into the scratchpad `uuid` while its stored copy held more, one key
 * per window. It belongs to that scratchpad: the window that wrote it drops it
 * once it has caught up, and otherwise it is dealt with when `uuid` next syncs.
 */
function unsentKey(installId: string, uuid = "", attachId = ""): string {
  return scratchpadStorageKey(installId, `unsent-${uuid}${attachId && `-${attachId}`}`);
}

/**
 * Delete the pre-#1387 unscoped keys (`tandem:scratchpad:<uuid>` and
 * `tandem:scratchpad:latest`) on hook creation, without reading them.
 *
 * Nothing addresses those keys any more, so left alone they sit in the user's
 * browser forever holding document text — and it is precisely the text that
 * crossed installs, so "forever" is the wrong retention for it.
 *
 * Deliberately a purge and not a migration. Adopting a legacy value would have
 * to guess which install wrote it, and the whole class of gated read-throughs
 * was rejected on the plan: the gating condition is not client-detectable, so
 * every variant fails open on a foreign install's content. The cost is one
 * release's worth of unsaved scratchpad text for someone upgrading mid-edit —
 * already the accepted cost of not reading these at all. This only makes the
 * loss immediate instead of leaving the content behind to be lost silently.
 *
 * The discriminator is segment count: a scoped key is
 * `tandem:scratchpad:<install>:<uuid|latest>` (four segments) and neither an
 * install id (8 hex chars) nor a `randomUUID()` contains a colon, so exactly
 * three segments means legacy. The `tandem:scratchpad:` prefix check is the
 * other half of the guard and is load-bearing: `tandem:headingCollapse:<docId>`
 * is a real neighbour with the same segment count, and sweeping it would wipe
 * every user's heading-collapse state on every start.
 *
 * Scoped keys belonging to an install this browser no longer talks to are
 * deliberately NOT swept. Two installs alternate legitimately on one machine —
 * the desktop sidecar and a dev server take turns on the same port — so
 * "not the current install" does not mean "dead", and deleting on that basis
 * would destroy a real draft. Growth is bounded in practice because the paths
 * that vary are fixed, not per-run (`playwright.config.ts` pins
 * `/tmp/tandem-e2e-data`, design baselines pin their own); a user accumulates
 * one or two ids for life, and a new one is minted only by something as rare as
 * an app-data root move.
 */
function purgeLegacyScratchpadKeys(): void {
  try {
    const doomed: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key === null) continue;
      if (!key.startsWith("tandem:scratchpad:")) continue;
      if (key.split(":").length === 3) doomed.push(key);
    }
    // Collected first: removing during the walk reindexes localStorage under
    // the loop and would skip every other match.
    for (const key of doomed) localStorage.removeItem(key);
  } catch {
    // Ignore — storage-disabled browsers (CLAUDE.md gotcha). A SecurityError
    // mid-loop leaves a PARTIAL purge rather than none; harmless, since this
    // runs again on the next hook creation and nothing writes these keys.
  }
}

const PERSIST_DEBOUNCE_MS = 500;

/**
 * One run of text in a scratchpad block, with whatever inline marks it carries.
 *
 * This is Yjs's own delta shape (`Y.XmlText.toDelta()`), kept as-is so no third
 * format has to be maintained.
 *
 * INLINE formatting round-trips; block structure does not. Every block restores
 * as a `paragraph`, so a heading or a list item comes back as plain text — the
 * pre-existing scope, unchanged here. And two sibling `Y.XmlText` nodes inside
 * one block concatenate into a single run, which is also pre-existing (the old
 * code concatenated the characters the same way). So this is not a general
 * inverse of the editor's state; it preserves the characters and their marks.
 */
export interface ScratchpadOp {
  insert: string;
  attributes?: Record<string, unknown>;
}

/** A block (paragraph, heading, list item…) as its sequence of formatted runs. */
export type ScratchpadBlock = ScratchpadOp[];

/**
 * Extract a Y.XmlFragment's blocks, preserving inline formatting.
 *
 * Uses `toDelta()`, NEVER `toString()` (#1489). `Y.XmlText.toString()` renders
 * marks as HTML TAGS — a bolded run comes back as the literal characters
 * `<strong>bold</strong>`. Those were persisted verbatim and then restored into
 * a plain `Y.XmlText`, so crash recovery handed the user their own text with
 * markup spelled out in it. Same reason `getElementText()` uses `toDelta()` on
 * the server side.
 *
 * Marks are CARRIED rather than stripped, which is a change from the previous
 * "recovery is plain text" scope. Stripping them would also fix the tags, but
 * silently unbolding recovered text is its own unexpected change to the user's
 * content — and this hook exists precisely to not lose their work.
 */
export function extractFragmentBlocks(fragment: Y.XmlFragment): ScratchpadBlock[] {
  const blocks: ScratchpadBlock[] = [];
  const collect = (node: Y.XmlElement | Y.XmlText | Y.XmlHook, into: ScratchpadBlock): void => {
    if (node instanceof Y.XmlText) {
      for (const op of node.toDelta() as ScratchpadOp[]) {
        // A delta can carry embeds, whose `insert` is an object rather than a
        // string. Nothing in a scratchpad produces one today; skip rather than
        // stringify, so a future embed cannot arrive as "[object Object]".
        if (typeof op.insert !== "string" || op.insert.length === 0) continue;
        into.push(
          op.attributes ? { insert: op.insert, attributes: op.attributes } : { insert: op.insert },
        );
      }
      return;
    }
    if (node instanceof Y.XmlElement) {
      for (let i = 0; i < node.length; i++) {
        collect(node.get(i) as Y.XmlElement | Y.XmlText | Y.XmlHook, into);
      }
    }
  };
  for (let i = 0; i < fragment.length; i++) {
    const child = fragment.get(i);
    if (child instanceof Y.XmlElement || child instanceof Y.XmlText) {
      const block: ScratchpadBlock = [];
      collect(child as Y.XmlElement | Y.XmlText, block);
      blocks.push(block);
    }
  }
  while (blocks.length > 0 && blockText(blocks[blocks.length - 1]).length === 0) blocks.pop();
  return blocks;
}

/** The plain characters of a block, marks discarded. */
export function blockText(block: ScratchpadBlock): string {
  return block.map((op) => op.insert).join("");
}

/**
 * Rebuild a paragraph from a stored block. The inverse of one iteration of
 * {@link extractFragmentBlocks}, and exported so the tests exercise the code
 * that actually runs rather than re-implementing it beside it.
 *
 * EVERY mark key is passed on EVERY run, `null` where the run does not carry
 * it. That is not defensive noise — it is the whole correctness of this
 * function. `Y.XmlText.insert` with `undefined` attributes does not insert
 * unformatted text; it INHERITS whatever formatting is active at the insertion
 * point. And `toDelta()` normalizes a mark-off to the absence of a key, so an
 * unformatted run always extracts as a bare `{insert}`. Take the two together
 * and a bolded word followed by ordinary typing — the single most common
 * formatting gesture there is — comes back with the rest of the paragraph
 * bolded:
 *
 *     stored    "plain " + "bold"{strong} + " tail"
 *     restored  "plain " + "bold tail"{strong}
 *
 * Passing an explicit `null` is what turns the mark off. A fresh object per run
 * also matters: `insert` MUTATES the attributes object it is given, adding the
 * keys it turned off, so a shared one would accumulate them.
 */
export function scratchpadBlockToParagraph(block: ScratchpadBlock): Y.XmlElement {
  const p = new Y.XmlElement("paragraph");
  if (block.length === 0) return p;

  const text = new Y.XmlText();
  p.insert(0, [text]);
  const markKeys = new Set<string>();
  for (const op of block) for (const key of Object.keys(op.attributes ?? {})) markKeys.add(key);

  let at = 0;
  for (const op of block) {
    const attributes: Record<string, unknown> = {};
    for (const key of markKeys) attributes[key] = op.attributes?.[key] ?? null;
    text.insert(at, op.insert, attributes);
    at += op.insert.length;
  }
  return p;
}

/**
 * Encode a scratchpad's blocks for localStorage.
 *
 * JSON, not `blocks.join("\n")`, because since #1448 a paragraph's own text can
 * contain a literal `\n` — that is what stops a soft wrap becoming a hard break.
 * With `\n` doing double duty as both the intra-block character and the
 * block separator, the split on restore could not tell them apart, and a
 * recovered scratchpad came back with one paragraph per WRAPPED LINE: crash
 * recovery silently reformatting the thing it exists to preserve.
 */
export function encodeScratchpadBlocks(blocks: ScratchpadBlock[]): string {
  return JSON.stringify(blocks);
}

/**
 * Decode what {@link encodeScratchpadBlocks} wrote.
 *
 * Falls back to the pre-#1448 newline-delimited form for a value already sitting
 * in a user's localStorage from an older build — an upgrade must not be the
 * thing that discards their unsaved text. That form genuinely cannot represent
 * an intra-block newline, so splitting it is the correct reading of it.
 */
export function decodeScratchpadBlocks(stored: string): ScratchpadBlock[] {
  const plain = (blocks: string[]): ScratchpadBlock[] =>
    blocks.map((b) => (b.length > 0 ? [{ insert: b }] : []));

  if (stored.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(stored);
      if (Array.isArray(parsed)) {
        // Current form: an array of blocks, each an array of delta ops. A block
        // is an ARRAY where the pre-#1489 form had a STRING, so the two are
        // structurally distinguishable and no version field is needed.
        if (parsed.every(isScratchpadBlock)) return parsed as ScratchpadBlock[];
        // Pre-#1489 form: an array of plain strings.
        if (parsed.every((b) => typeof b === "string")) return plain(parsed as string[]);
      }
    } catch {
      // Not our JSON after all — read it as legacy text below.
    }
  }
  return plain(stored.split("\n"));
}

/**
 * Is this a block of delta ops? Validates the op SHAPE, not just that it is an
 * array — an empty array is a valid (empty) block and would otherwise satisfy
 * both branches above, and anything reaching here came out of `localStorage`,
 * which the user can edit.
 */
function isScratchpadBlock(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (op) =>
        typeof op === "object" &&
        op !== null &&
        typeof (op as ScratchpadOp).insert === "string" &&
        ((op as ScratchpadOp).attributes === undefined ||
          (typeof (op as ScratchpadOp).attributes === "object" &&
            (op as ScratchpadOp).attributes !== null)),
    )
  );
}

interface ScratchpadEntry {
  uuid: string;
  ydoc: Y.Doc;
  provider: HocuspocusProvider;
  updateHandler: () => void;
  /** One-shot `synced` listener used to defer restore until after initial sync. */
  syncedHandler: (() => void) | null;
  persist: Debounced<[]>;
  /**
   * The install id this entry's content belongs to, locked in the first time
   * `resolveInstallId` observes a non-null value — see that function for why.
   */
  lockedInstallId: string | null;
  /** This browser's copy as the tab attached; null once the sync has dealt with it. */
  copyAtAttach: SavedCopy | null;
  /** The text last stored for, or synced into, this window. */
  settledBlocks: string | null;
  /** Names this attachment's own unsent text, apart from other windows'. */
  attachId: string;
}

export interface ScratchpadPersistence {
  /** True when the scratchpad with this UUID currently has unsaved content. */
  hasUnsavedContent: (uuid: string) => boolean;
  /**
   * Discard a scratchpad's persisted recovery content (localStorage + the
   * `latest` pointer). Called when the user confirms closing a scratchpad whose
   * content they accept losing — without this the next open would restore the
   * just-discarded text, contradicting the "content will be lost" warning.
   */
  clearUnsaved: (uuid: string) => void;
  /** Caller invokes this in component teardown. */
  destroy: () => void;
}

/**
 * Wire scratchpad persistence for the live set of open tabs.
 *
 * @param getTabs Reactive accessor for the current open tabs. The hook diffs
 *   this on every change to attach/detach Y.Doc observers per scratchpad.
 * @param getInstallId Accessor for the connected server's install id, or `null`
 *   before `/api/info` has answered. Injected rather than read from module
 *   state so the cross-install behaviour is testable without a live connection.
 *   **Storage is suppressed while this is `null`** — fail closed. A fail-open
 *   default would restore under whatever key happened to be reachable, which is
 *   the #1387 bug with extra steps.
 *
 *   Scoped deliberately to *storage*: the unsaved-content warning still fires
 *   (see `persistEntry`), and `clearUnsaved` still clears its flag. Widening the
 *   guard to those would trade a content leak for silent content loss.
 *
 *   Note the two suppressed paths recover differently. Persist retries on the
 *   next debounced update, so a null window costs nothing once the id lands.
 *   **Restore does not retry** — it runs once per attach (directly, or from a
 *   one-shot `synced` listener), so a null read forfeits recovery for that tab's
 *   whole lifetime. That asymmetry is tolerable only because the branch is
 *   unreachable in production: `yjsSync` builds no provider until
 *   `fetchServerIdentity` resolves, and that same response carries both the
 *   generation id and `storagePath` (they share one `if (loopback)` block in
 *   `server/mcp/routes/info.ts`). Split those two fields and this comes alive.
 * @param openScratchpad Opens a new scratchpad, for text set aside from a
 *   reopened one. When it fails, the text waits for the next one opened.
 */
export function createScratchpadPersistence(
  getTabs: () => OpenTab[],
  getInstallId: () => string | null,
  openScratchpad: () => Promise<void> = async () => {},
): ScratchpadPersistence {
  // Tracked scratchpad rooms keyed by UUID. Non-reactive — observers drive
  // persistence directly; the unsaved-content map below carries reactive state.
  const entries = new Map<string, ScratchpadEntry>();
  // Reactive unsaved-content flags keyed by UUID (drives beforeunload + close
  // confirmation). $state so consumers re-derive when content appears/clears.
  const unsaved = $state<Record<string, boolean>>({});

  const anyUnsaved = () => Object.values(unsaved).some(Boolean);

  purgeLegacyScratchpadKeys();

  /**
   * Resolve the install id an entry's storage writes belong to, and lock it
   * onto the entry the first time it's non-null.
   *
   * Locking (not a live re-read every call) closes a leak the live-read design
   * left open: `getInstallId()` reflects the CURRENTLY connected server, but a
   * generation-rebuild swaps that value BEFORE tearing tabs down — the
   * scheduler's `fetchGenerationId` (aliased to `fetchServerIdentity`, which
   * updates the module-level install id) resolves first, then `rebuild()`
   * calls `teardownAllTabs()`. `detach()` flushes each entry's pending
   * debounced write as part of that teardown, so an unflushed keystroke typed
   * in the moment before a same-port server swap (a `npm run dev:server`
   * stopped and the shipped product started in its place, both on :3478/:3479,
   * for instance — the test harnesses have their own reserved pair since #1492
   * and are no longer in this rotation) would otherwise be persisted under the
   * NEW server's install id — content misattributed to a foreign installation,
   * the same leak class #1387 exists to close, reopened through the teardown
   * path instead of the initial-open one.
   *
   * Once locked, a later live change is deliberately ignored: the only way the
   * connected install id changes during an entry's life IS that rebuild path,
   * which destroys every entry shortly after via the tabs-diff effect, so a
   * locked entry never legitimately needs to follow it. Locking still starts
   * as null and keeps re-reading live until a value lands — that's what lets
   * persistence recover once `/api/info` answers after a tab attached before
   * it did (documented on `getInstallId` above).
   */
  const resolveInstallId = (entry: ScratchpadEntry): string | null => {
    if (entry.lockedInstallId !== null) return entry.lockedInstallId;
    const id = getInstallId();
    if (id !== null) entry.lockedInstallId = id;
    return id;
  };

  const persistEntry = (entry: ScratchpadEntry) => {
    const fragment = entry.ydoc.getXmlFragment("default");
    const blocks = extractFragmentBlocks(fragment);
    const hasContent = blocks.some((b) => blockText(b).length > 0);
    // The warning flag tracks the DOCUMENT, not whether we managed to store it.
    // It is set before the fail-closed return below and outside the empty/
    // non-empty split, because the two questions are independent: "is there
    // unsaved text here" is answered by the fragment alone. Deriving it from a
    // successful write instead would mean content we could not persist closes
    // with no prompt at all — the case where the warning matters MOST, since
    // the recovery net is exactly what is missing. (The pre-existing storage
    // wrappers swallow QuotaExceededError for the same reason: on a failed
    // write the flag stays true and the user is warned.)
    unsaved[entry.uuid] = !isBlankFragment(fragment);

    const installId = resolveInstallId(entry);
    if (installId === null) return; // fail closed on STORAGE only — see getInstallId
    const latestKey = scratchpadLatestKey(installId);
    const key = scratchpadStorageKey(installId, entry.uuid);
    const encoded = encodeScratchpadBlocks(blocks);
    const ownUnsent = unsentKey(installId, entry.uuid, entry.attachId);
    const current = { blocks: encoded, held: encodeHeldEdits(entry.ydoc) };
    if (storedCopyHasMore(entry, key, encoded)) {
      // Never overwrite it. Text typed here as well is kept beside it.
      if (hasContent && encoded !== entry.settledBlocks) writeCopy(ownUnsent, current);
      return;
    }
    removeCopy(ownUnsent);
    entry.settledBlocks = encoded;
    if (!hasContent) {
      // Empty scratchpad — clear any stale recovery so a later open doesn't
      // resurrect text the user deleted.
      removeCopy(key);
      if (readStorage(latestKey) === entry.uuid) {
        removeStorage(latestKey);
      }
      return;
    }
    writeCopy(key, current);
    writeStorage(latestKey, entry.uuid);
  };

  /**
   * Whether the stored copy holds text this Y.Doc lacks: always, as far as
   * anyone can tell, before the sync; afterwards, when another window typed
   * while the server was down.
   */
  const storedCopyHasMore = (entry: ScratchpadEntry, key: string, encoded: string): boolean => {
    if (entry.syncedHandler !== null) return entry.copyAtAttach !== null;
    const stored = readCopy(key);
    if (stored === null || stored.held === null || stored.blocks === encoded) return false;
    return !holdsEdits(entry.ydoc, stored.held);
  };

  const attach = (uuid: string, ydoc: Y.Doc, provider: HocuspocusProvider) => {
    const entry: ScratchpadEntry = {
      uuid,
      ydoc,
      provider,
      updateHandler: () => {},
      syncedHandler: null,
      persist: debounce(() => {}, PERSIST_DEBOUNCE_MS),
      lockedInstallId: null,
      copyAtAttach: null,
      settledBlocks: null,
      attachId: crypto.randomUUID(),
    };
    entry.persist = debounce(() => persistEntry(entry), PERSIST_DEBOUNCE_MS);
    // Observe the Y.Doc `update` event (NOT a content-reading $effect, which
    // would re-run per keystroke). Persistence is debounced behind it.
    entry.updateHandler = () => entry.persist();
    ydoc.on("update", entry.updateHandler);
    entries.set(uuid, entry);

    // Prime the lock HERE, synchronously, rather than leaving it to whichever
    // of restoreInto/persistEntry/detach's flush happens to call
    // resolveInstallId first. attach() always runs while the live id still
    // genuinely corresponds to this entry's own room: a restarted server's id is
    // learned while the old tabs are still up (`rebuild-scheduler.ts`), so a
    // LATER first-lock could be on the wrong server. Without
    // this, an entry whose provider hasn't synced yet defers restoreInto (and
    // so its lock attempt) behind the one-shot `synced` listener; if a
    // rebuild's detach-triggered flush fires first, THAT becomes the entry's
    // first resolution and locks onto the NEW server's id instead of the one
    // this room was actually opened against. A no-op when the id isn't known
    // yet (resolveInstallId leaves it unlocked, matching the documented
    // null-retry behavior on `getInstallId` above).
    const installId = resolveInstallId(entry);
    if (installId !== null) entry.copyAtAttach = readCopy(scratchpadStorageKey(installId, uuid));

    // Restore must wait until the provider has synced the room's authoritative
    // state — restoring before sync races the incoming server content and the
    // CRDT merge would DUPLICATE it (server content + our injected paragraphs).
    // One already synced (made ready before a rebuild, `prepared-rooms.ts`) is
    // settled by the caller once every tab is attached: `findRecoveryKey` must
    // see the others, or it would take an open scratchpad's copy.
    if (!provider.synced) {
      const onSynced = () => {
        entry.syncedHandler = null;
        provider.off("synced", onSynced);
        // The entry may have been detached while waiting.
        if (entries.get(uuid) === entry) settle(entry);
      };
      entry.syncedHandler = onSynced;
      provider.on("synced", onSynced);
    }
  };

  const restoreInto = (entry: ScratchpadEntry) => {
    // Before any return below: a reopened scratchpad must warn on close at once.
    unsaved[entry.uuid] = !isBlankFragment(entry.ydoc.getXmlFragment("default"));
    const installId = resolveInstallId(entry);
    if (installId === null) {
      // Fail closed — see getInstallId. Warn rather than return silently: this
      // is one-shot, so the user simply sees an empty scratchpad and cannot
      // distinguish "nothing to recover" from "recovery was skipped", and a
      // developer chasing it has no artifact but an unread localStorage key.
      // Same reasoning as `buildDecorations`' CRDT-fallback warning.
      console.warn(
        "[Tandem] Scratchpad recovery skipped: install id unknown (/api/info reported no storagePath). This does not retry for this scratchpad.",
      );
      return;
    }

    const fragment = entry.ydoc.getXmlFragment("default");
    // Only restore into a genuinely empty scratchpad (provider has synced, so
    // a non-empty fragment means real server content we must not clobber).
    const copy = entry.copyAtAttach;
    entry.copyAtAttach = null;
    if (!isBlankFragment(fragment)) {
      if (copy !== null) {
        reconcileCopy(entry, scratchpadStorageKey(installId, entry.uuid), copy, installId);
      }
      entry.settledBlocks = encodeScratchpadBlocks(extractFragmentBlocks(fragment));
      return;
    }

    const ownKey = scratchpadStorageKey(installId, entry.uuid);
    // Emptied after that copy was made, by the user or by Claude.
    if (copy?.held && holdsEdits(entry.ydoc, copy.held)) {
      removeCopy(ownKey);
      return;
    }

    // Prefer an exact-UUID match (same room reopened), then text set aside from
    // a reopened scratchpad; else fall back to the latest persisted scratchpad
    // for cross-session recovery.
    //
    // The `latest`-pointer fallback is GATED to single-open sessions
    // (`entries.size === 1`). Without this gate, opening a fresh scratchpad
    // B while A is still open and unsaved would copy A's content into B and
    // then `removeStorage(scratchpadStorageKey(A))` below — deleting A's
    // recovery key while A is still open and dirty. Attach order is
    // load-bearing here: `attach()` calls `entries.set(uuid, entry)` BEFORE
    // invoking `restoreInto`, so at this point `entries.size === 1` means
    // "this is the only open scratchpad" regardless of caller timing.
    const sourceKey = findRecoveryKey(ownKey, installId);
    const stored = sourceKey === null ? null : readStorage(sourceKey);
    if (sourceKey === null || !stored) return;

    // Insert restored text as paragraphs into the (empty) fragment. y-prosemirror
    // reconciles this into the editor on mount. Build elements detached then
    // insert in one transaction so the populate path stays atomic.
    const paragraphs = decodeScratchpadBlocks(stored).map(scratchpadBlockToParagraph);
    // A stored "[]" decodes to zero blocks. Clearing the fragment and inserting
    // nothing leaves it empty, which y-prosemirror does not expect — bail
    // instead, leaving whatever is already there.
    if (paragraphs.length === 0) return;
    // Privacy invariant. The RISK here is real and unchanged: there is no
    // channel observer over the document's content XmlFragment — existing
    // observers (annotations, replies, awareness, ctrl-chat, ctrl-meta) don't
    // fire on content inserts, and ctrl-meta filters
    // document:opened/document:switched by isUploadPath. If a future change
    // adds a content-XmlFragment channel observer, it MUST filter on
    // opts.uploadDoc (matching the annotations-observer pattern in queue.ts) —
    // otherwise scratchpad content would leak via the channel.
    //
    // What is NOT true is the causal claim this comment used to make about the
    // tag. Client-side origins never cross the wire: Yjs updates carry no
    // origin field, and Hocuspocus re-tags every incoming update with the
    // client's connection (`src/server/yjs/client-origin.ts`). The server's
    // CHANNEL_SKIP check therefore never sees BROWSER_ORIGIN from a browser at
    // all, so `withBrowser` (in `fillBlank`) is neither the danger nor the safeguard — it
    // is one mental model per Critical Rule 2. See docs/gotchas.md.
    fillBlank(entry.ydoc, paragraphs, `${entry.uuid}:${stored}`);

    // Re-point latest at THIS scratchpad's UUID and persist under it so the
    // recovered content survives a subsequent reload of this room.
    removeCopy(sourceKey); // First: storage may not fit both.
    persistEntry(entry);
  };

  /** In turn, because a request made while another is running opens nothing. */
  let opening = Promise.resolve();

  /** Where an empty scratchpad's text may be waiting: its own copy first. */
  const findRecoveryKey = (ownKey: string, installId: string): string | null => {
    if (readStorage(ownKey) !== null) return ownKey;
    const [setAside] = keysWithPrefix(setAsideKey(installId));
    if (setAside !== undefined) return setAside;
    // Unsent text of a scratchpad that is gone. An open one's own window may
    // still be about to send it.
    const orphan = keysWithPrefix(unsentKey(installId)).find(
      (key) => ![...entries.keys()].some((uuid) => key.startsWith(unsentKey(installId, uuid))),
    );
    if (orphan !== undefined) return orphan;
    const latest = entries.size === 1 ? readStorage(scratchpadLatestKey(installId)) : null;
    return latest === null ? null : scratchpadStorageKey(installId, latest);
  };

  /**
   * This scratchpad has synced, and `copy` was stored under `key` for it. Let it
   * go if the scratchpad has every edit in it; otherwise move it to a scratchpad
   * of its own, because the server never received some of its text.
   */
  const reconcileCopy = (
    entry: ScratchpadEntry,
    key: string,
    copy: SavedCopy,
    installId: string,
  ) => {
    // Another window has already dealt with it.
    if (readCopy(key)?.held !== copy.held) return;
    const synced = extractFragmentBlocks(entry.ydoc.getXmlFragment("default"));
    // Edits can be missing with the same text: moving the cursor is one.
    const missing =
      (copy.held === null || !holdsEdits(entry.ydoc, copy.held)) &&
      copy.blocks !== encodeScratchpadBlocks(synced);
    removeCopy(key); // First: storage may not fit both.
    const aside = `${setAsideKey(installId, entry.uuid)}-${crypto.randomUUID()}`;
    if (missing && !writeStorage(aside, copy.blocks)) {
      // Put it back, as text the scratchpad lacks, so nothing overwrites it.
      writeCopy(key, { blocks: copy.blocks, held: copy.held ?? "" });
      return;
    }
    persistEntry(entry);
    if (!missing) return;
    notifyUser(
      "info",
      "A scratchpad had changes that weren't saved when Tandem stopped. That version is in a separate scratchpad.",
      { dedupKey: "scratchpad-set-aside", id: "scratchpad-set-aside" },
    );
    opening = opening.then(openScratchpad).catch(() => {});
  };

  /** Deal with the synced room, then with what other windows typed and never sent. */
  const settle = (entry: ScratchpadEntry) => {
    restoreInto(entry);
    const installId = resolveInstallId(entry);
    if (installId === null) return;
    for (const key of keysWithPrefix(unsentKey(installId, entry.uuid))) {
      const copy = readCopy(key);
      if (copy !== null) reconcileCopy(entry, key, copy, installId);
    }
  };

  const detach = (uuid: string) => {
    const entry = entries.get(uuid);
    if (!entry) return;
    // Flush a pending debounced write so the final keystroke is persisted.
    entry.persist.flush();
    entry.ydoc.off("update", entry.updateHandler);
    if (entry.syncedHandler) entry.provider.off("synced", entry.syncedHandler);
    entries.delete(uuid);
    // Leave the reactive `unsaved` flag and localStorage content in place: a
    // closed scratchpad's content is still recoverable on the next open unless
    // the caller explicitly discards it via clearUnsaved (confirmed close).
  };

  const clearUnsaved = (uuid: string) => {
    // Unlike persist/restore this does NOT fail closed on a null install id:
    // the reactive flag must still clear so a confirmed close stops warning.
    // Guarding it too would latch `unsaved[uuid]` true forever — the confirm
    // dialog would re-fire on every close attempt and `beforeunload` would warn
    // permanently, since detach() runs right after and nothing recomputes it.
    //
    // The storage removal IS skipped, and there is NO retry to recover it: the
    // sole caller is the confirmed-close path, after which detach() drops the
    // entry and each new scratchpad mints a fresh UUID. A skipped removal
    // therefore leaves both the content key and the `latest` pointer behind,
    // and the fallback below can restore the very text the user confirmed
    // discarding. Acceptable only because the null branch is unreachable in
    // production (see getInstallId) — not because it self-heals.
    //
    // Prefers the entry's locked id (see resolveInstallId) over a live read:
    // content was persisted under whichever id was locked when it was written,
    // and a live read could have already moved on to a different server's id
    // in the same rebuild-teardown window `resolveInstallId` guards against —
    // targeting the wrong key here would leave the real content key behind.
    const entry = entries.get(uuid);
    const installId = entry?.lockedInstallId ?? getInstallId();
    if (installId !== null) {
      removeCopy(scratchpadStorageKey(installId, uuid));
      if (entry) removeCopy(unsentKey(installId, uuid, entry.attachId));
      const latestKey = scratchpadLatestKey(installId);
      if (readStorage(latestKey) === uuid) removeStorage(latestKey);
    }
    // Drop any pending debounced write so it can't re-persist after discard.
    entry?.persist.cancel();
    unsaved[uuid] = false;
  };

  // Use $effect.root so the hook owns its effect lifetime and can be fully torn
  // down via destroy() (mirrors createYjsSync's pattern; the hook is created at
  // App.svelte script top-level, not inside a render-scoped effect).
  const stopEffects = $effect.root(() => {
    // Diff open tabs → attach/detach scratchpad observers. Reading getTabs()
    // makes this effect re-run on any tab open/close.
    $effect(() => {
      const liveUuids = new Set<string>();
      const ready: string[] = [];
      for (const tab of getTabs()) {
        if (!isScratchpadPath(tab.filePath)) continue;
        const uuid = scratchpadUuidFromPath(tab.filePath);
        if (!uuid) continue;
        liveUuids.add(uuid);
        // Keyed by the document, not the uuid: after a server restart the same
        // scratchpad comes back with a new one, and the old is destroyed.
        if (entries.get(uuid)?.ydoc === tab.ydoc) continue;
        detach(uuid);
        attach(uuid, tab.ydoc, tab.provider);
        if (tab.provider.synced) ready.push(uuid);
      }
      for (const uuid of [...entries.keys()]) {
        if (!liveUuids.has(uuid)) detach(uuid);
      }
      for (const uuid of ready) {
        const entry = entries.get(uuid);
        if (entry) settle(entry);
      }
    });

    // beforeunload warning when any scratchpad has unsaved content. Follows the
    // existing addEventListener-in-$effect-with-cleanup pattern.
    $effect(() => {
      const onBeforeUnload = (ev: BeforeUnloadEvent) => {
        if (!anyUnsaved()) return;
        // Flush all pending debounced writes so a reload doesn't lose the tail.
        for (const entry of entries.values()) entry.persist.flush();
        ev.preventDefault();
        // Legacy browsers require returnValue set; the string is not shown.
        ev.returnValue = "You have unsaved scratchpad content.";
        return "You have unsaved scratchpad content.";
      };
      window.addEventListener("beforeunload", onBeforeUnload);
      return () => window.removeEventListener("beforeunload", onBeforeUnload);
    });
  });

  return {
    hasUnsavedContent: (uuid: string) => unsaved[uuid] === true,
    clearUnsaved,
    destroy: () => {
      stopEffects();
      for (const uuid of [...entries.keys()]) detach(uuid);
    },
  };
}
