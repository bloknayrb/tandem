/**
 * Document registry (ADR-033).
 *
 * Owns the multi-document state previously spread across
 * `src/server/mcp/document-service.ts`:
 *   - `openDocs` — the per-tab metadata map (filePath, format, readOnly, source)
 *   - `activeDocId` — which document MCP tools default to
 *   - the `documentMeta` broadcast that publishes both to every client
 *
 * The registry layers ABOVE `provider.ts`'s `documents: Map<string, Y.Doc>`.
 * It does NOT absorb Y.Doc instance storage — `provider.ts` legitimately
 * keeps two classes of entries (tracked-open tabs + Hocuspocus-internal
 * rooms like CTRL_ROOM) that the registry's `OpenDoc` shape cannot model
 * uniformly. See ADR-033 § "Options considered" (a) vs (b).
 *
 * ## Why the mutators are composites and the primitives are private
 *
 * The three primitives — track, untrack, set-active — used to be exported, and
 * every caller was responsible for following them with exactly one
 * `broadcastOpenDocs()`. That is a rule no type could state, and getting it
 * wrong is silent in both directions:
 *
 *   - **Broadcasting between two primitives publishes an inconsistent
 *     snapshot** — a document already listed under the *previous* active id.
 *   - **Broadcasting per primitive advances the activation epoch twice for one
 *     user gesture.** The epoch is how a client tells a genuine focus event
 *     from a stale CRDT re-broadcast, so a second advance silently overrides a
 *     tab switch the user made in between (`client/hooks/tab-reconcile.ts`).
 *
 * So `openDocument` / `openDocumentWhenReady` / `activateDocument` /
 * `updateDocumentWhenReady` / `closeDocument` are the mutating surface, each
 * ending in exactly one broadcast, and the
 * primitives are not reachable from outside this file. `broadcastOpenDocs`
 * stays exported for the one honest remaining case: content changed, the tab
 * list did not.
 *
 * Save/auto-save and session-restore concerns stay in `document-service.ts`;
 * a document *close* there is a broader teardown (store flush, file-sync
 * context, dirty state, session file) that calls this module's narrow
 * `closeDocument` as one step. The registry does not own that teardown.
 */

import path from "path";
import type * as Y from "yjs";
import {
  CTRL_ROOM,
  Y_MAP_ACTIVE_DOCUMENT_EPOCH,
  Y_MAP_ACTIVE_DOCUMENT_ID,
  Y_MAP_DOCUMENT_META,
  Y_MAP_OPEN_DOCUMENTS,
} from "../../shared/constants.js";
import { withInternal } from "../../shared/origins.js";
import { publishedOwnerFields } from "../sessions/ownership.js";
import { getOrCreateDocument } from "../yjs/provider.js";
import { editableTier } from "./editable-tier.js";
import { noteOpened, settle } from "./just-opened.js";

export interface OpenDoc {
  id: string;
  filePath: string;
  format: string;
  readOnly: boolean;
  source: "file" | "upload";
}

/** All open documents, keyed by document ID (which is also the Hocuspocus room name). */
const openDocs = new Map<string, OpenDoc>();

/** The active document ID — tools default to this when no documentId is specified. */
let activeDocId: string | null = null;

// Monotonic activation counter. Every activation advances it, even when the id
// is unchanged — clients treat an advance as an intentional focus event (e.g.
// re-opening the already-active doc). Broadcast alongside the active id so
// clients can distinguish a genuine (re)activation from a stale CRDT re-broadcast
// of unchanged state, which must not clobber a local (keyboard/click) tab switch.
let activeDocEpoch = 0;

/** Private primitive — see the module doc for why it is not exported. */
function setActive(id: string | null): void {
  activeDocId = id;
  activeDocEpoch++;
}

/**
 * #1447: a scratchpad/upload can never reach disk without a Save As promotion,
 * so its dirty flag must NOT be mirrored into documentMeta — the tab would show
 * an unsaved dot that no code path could clear, across every reload. Evaluated
 * live (not latched when the dirty observer registers) so a promoted scratchpad
 * — source flips upload→file on the same docId/room — starts mirroring at its
 * post-promote markClean.
 *
 * Registered by `bootstrap/hocuspocus-lifecycle.ts` alongside the Hocuspocus
 * lifecycle (ADR-033). It used to be registered here, at module-import time;
 * that made "is it registered?" depend on whether anything had happened to
 * import this file, which is not a fact any test could state. Tests that call
 * `dirty.resetForTesting()` reinstall it through the same export.
 */
export function isDirtyMirrorEligible(id: string): boolean {
  return openDocs.get(id)?.source !== "upload";
}

export function getOpenDocs(): ReadonlyMap<string, OpenDoc> {
  return openDocs;
}

/**
 * Whether `id` is open and still at `filePath`: false once it is closed, and
 * once Save As has moved it to another path. For `saveSession`'s `stillOpen`.
 */
export function isStillOpenAs(id: string, filePath: string): boolean {
  return openDocs.get(id)?.filePath === filePath;
}

export function hasDoc(id: string): boolean {
  return openDocs.has(id);
}

export function docCount(): number {
  return openDocs.size;
}

export function getActiveDocId(): string | null {
  return activeDocId;
}

/** Current activation epoch — broadcast in documentMeta so clients can tell a
 * genuine (re)activation from a redundant re-broadcast. See `activeDocEpoch`. */
export function getActiveDocEpoch(): number {
  return activeDocEpoch;
}

// ---------------------------------------------------------------------------
// Broadcast
// ---------------------------------------------------------------------------

/** Build the document list entry for a single OpenDoc */
export function toDocListEntry(d: OpenDoc) {
  return {
    id: d.id,
    filePath: d.filePath,
    fileName: path.basename(d.filePath),
    format: d.format,
    readOnly: d.readOnly,
    // `source` distinguishes on-disk files ("file") from ephemeral
    // scratchpads/uploads ("upload"). The client uses it to gate the rename
    // affordance (only "file" docs are renamable); see #1017.
    source: d.source,
  };
}

/**
 * Publish the open documents list.
 *
 * Writes the bootstrap room (CTRL_ROOM) so new clients discover docs, and every
 * open document's own room so no per-doc Y.Doc ever holds a stale list — one
 * transaction each, `1 + N` in total, all seeded from a single epoch read so no
 * two rooms can skew within a call.
 *
 * `withInternal`, never `withBrowser`: this is server bookkeeping mirrored to
 * clients. The CTRL_ROOM write still produces `document:opened` / `closed` /
 * `switched` — the ctrl-meta observer special-cases these two keys and emits
 * for every origin except `mcp` (#2069, `shouldSkipDocumentLifecycle`). A
 * `withBrowser` tag would ALSO make the per-document rooms' writes below
 * channel-eligible and the durable observer persist bookkeeping, so the helper
 * choice stays `withInternal`.
 *
 * Exported for the one caller shape the composites below cannot express: a
 * document's *content* changed while the tab list did not (the reload path).
 * Reaching for it after a state mutation is the bug the composites exist to
 * prevent — the mutators already broadcast.
 */
export function broadcastOpenDocs(): void {
  const docs = Array.from(openDocs.values());
  const docList = docs.map(toPublishedEntry);
  lastPublishedList = docList;
  const id = activeDocId;
  const epoch = activeDocEpoch;
  // What this broadcast publishes, for the owner fields' republish and
  // restore (#2358 PR 5a-3). Copies, so a later in-place change of an entry
  // is not published before its own broadcast. Only read flag on.
  publishedDocs = docs.map((d) => ({ ...d }));

  try {
    const ctrl = getOrCreateDocument(CTRL_ROOM);
    const ctrlMeta = ctrl.getMap(Y_MAP_DOCUMENT_META);
    withInternal(ctrl, () => {
      ctrlMeta.set(Y_MAP_OPEN_DOCUMENTS, docList);
      ctrlMeta.set(Y_MAP_ACTIVE_DOCUMENT_ID, id);
      ctrlMeta.set(Y_MAP_ACTIVE_DOCUMENT_EPOCH, epoch);
    });
  } catch (err) {
    console.error("[Tandem] broadcastOpenDocs: failed to update CTRL_ROOM:", err);
  }

  // Update ALL open doc rooms so no per-doc Y.Doc ever has a stale list.
  for (const [docId] of openDocs) {
    try {
      const ydoc = getOrCreateDocument(docId);
      const meta = ydoc.getMap(Y_MAP_DOCUMENT_META);
      withInternal(ydoc, () => {
        meta.set(Y_MAP_OPEN_DOCUMENTS, docList);
        meta.set(Y_MAP_ACTIVE_DOCUMENT_ID, id);
        meta.set(Y_MAP_ACTIVE_DOCUMENT_EPOCH, epoch);
      });
    } catch (err) {
      console.error("[Tandem] broadcastOpenDocs: failed to update doc %s:", docId, err);
    }
  }
  notifyOpenDocsWritten();
}

// ---------------------------------------------------------------------------
// The owner fields (#2358 PR 5a-3; ownership design §10.2, §10.3). Flag off
// none of this changes a write: `publishedOwnerFields` answers undefined, so
// each published entry is exactly `toDocListEntry`'s, and nothing calls the
// republish or the restore.

/**
 * The docs the last {@link broadcastOpenDocs} published, as copies, or null
 * before the first. The republish and the restore rebuild the list from this,
 * never from `openDocs` directly: an open in progress
 * ({@link openDocumentWhenReady}) is in `openDocs` before it is ready, and an
 * ownership change during its `prepare` must not publish it early.
 */
let publishedDocs: OpenDoc[] | null = null;

/**
 * The list last written by the broadcast or the republish, entry for entry
 * with {@link publishedDocs}: what a narrow republish keeps for every entry it
 * does not recompute. Server memory, never read from a map.
 */
let lastPublishedList: Array<ReturnType<typeof toPublishedEntry>> | null = null;

/** Told after each broadcast (`ownership-publish.ts` attaches its guards). */
let openDocsWrittenListener: (() => void) | undefined;

/**
 * Set the listener told after each {@link broadcastOpenDocs} (#2358 PR
 * 5a-3): `ownership-publish.ts` guards the rooms the broadcast wrote. Only
 * stored; set only by a flag-on start of publishing.
 */
export function setOpenDocsWrittenListener(listener: (() => void) | undefined): void {
  openDocsWrittenListener = listener;
}

function notifyOpenDocsWritten(): void {
  try {
    openDocsWrittenListener?.();
  } catch (err) {
    console.error("[Tandem] broadcastOpenDocs: the owner-field guard could not attach:", err);
  }
}

/**
 * An entry as the `Y_MAP_OPEN_DOCUMENTS` broadcast publishes it: the tool
 * shape ({@link toDocListEntry}, which `tandem_listDocuments` also returns and
 * which therefore never carries owner fields) plus, flag on, the owner fields
 * (`publishedOwnerFields`), and for a read-only document how it can be edited
 * (`editable`, #1590). Otherwise it is exactly the tool shape.
 */
function toPublishedEntry(d: OpenDoc) {
  const owner = publishedOwnerFields(d.id);
  const editable = editableTier(d);
  return { ...toDocListEntry(d), ...(editable ? { editable } : {}), ...owner };
}

/** The ids of the rooms the last broadcast wrote: `CTRL_ROOM` and each published document still open. */
export function publishedRoomIds(): string[] {
  return [CTRL_ROOM, ...(publishedDocs ?? []).filter((d) => openDocs.has(d.id)).map((d) => d.id)];
}

/**
 * Write the published list, with owner fields computed now, into each of
 * `rooms` (`CTRL_ROOM` or a published document's room) whose
 * `Y_MAP_OPEN_DOCUMENTS` differs from it, under `withInternal`, and nothing
 * else (the active id and its epoch are left as the last broadcast wrote
 * them, so no client reads a focus event). Returns how many rooms it wrote.
 * Before the first broadcast the list is empty and only `CTRL_ROOM` is a room.
 *
 * The one writer of the owner fields besides {@link broadcastOpenDocs}: step
 * 4's republish, the stale tick and the restore against a client write
 * (ownership design §10.3) all come here (`ownership-publish.ts`). The
 * restore therefore rebuilds from server state, never from the map, which by
 * then holds the forgery; and `withInternal` is Bryan's pick "Yes, emit them
 * (Recommended)" (2026-11-23): the ctrl-meta observer derives `document:*`
 * from this key for every origin but `mcp` (#2069), so a restore that undoes
 * a forged id emits the event that undoes the forgery's own.
 */
export function writePublishedOpenDocs(
  rooms: readonly string[] = publishedRoomIds(),
  onlyDocumentIds?: ReadonlySet<string>,
): number {
  const docs = publishedDocs ?? [];
  // Narrow (a holder's check-in): only those entries are rebuilt, with the
  // same builder; every other entry is the one last published. With nothing
  // published yet, or an entry missing, it falls back to the full build.
  const last = onlyDocumentIds === undefined ? undefined : lastPublishedList;
  const kept = new Map((last ?? []).map((e) => [e.id, e]));
  const docList = docs.map((d) =>
    onlyDocumentIds === undefined || onlyDocumentIds.has(d.id) || !kept.has(d.id)
      ? toPublishedEntry(d)
      : (kept.get(d.id) as ReturnType<typeof toPublishedEntry>),
  );
  lastPublishedList = docList;
  const wanted = JSON.stringify(docList);
  const allowed = new Set(publishedRoomIds());
  let written = 0;
  for (const room of rooms) {
    if (!allowed.has(room)) continue;
    try {
      const ydoc = getOrCreateDocument(room);
      const meta = ydoc.getMap(Y_MAP_DOCUMENT_META);
      if (JSON.stringify(meta.get(Y_MAP_OPEN_DOCUMENTS) ?? null) === wanted) continue;
      withInternal(ydoc, () => {
        meta.set(Y_MAP_OPEN_DOCUMENTS, docList);
      });
      written++;
    } catch (err) {
      console.error("[Tandem] the owner fields could not be republished to a room:", err);
    }
  }
  return written;
}

/** @internal Test seam: forget what the last broadcast published, and the listener. */
export function unsafeResetPublished(): void {
  publishedDocs = null;
  lastPublishedList = null;
  openDocsWrittenListener = undefined;
}

// ---------------------------------------------------------------------------
// Composite operations — the whole mutating surface
// ---------------------------------------------------------------------------

/** Track a document and make it active, publishing both in one broadcast. */
export function openDocument(entry: OpenDoc): void {
  const isNew = !openDocs.has(entry.id);
  if (isNew) noteOpened(entry.filePath);
  openDocs.set(entry.id, entry);
  setActive(entry.id);
  broadcastOpenDocs();
  if (isNew) settle(entry.filePath);
}

/**
 * `openDocument`, but the publish waits for `prepare`.
 *
 * Most opens are not finished at the moment the registry changes: the document
 * meta, the saved baseline, the annotation store and the dirty observer all
 * have to be wired first, and publishing the tab before that shows clients a
 * document that is not ready. Passing that work in — rather than leaving the
 * caller to mutate, prepare, then remember to broadcast — is what keeps the
 * primitives private without moving the publish earlier than it was.
 *
 * A throw from `prepare` propagates and skips the broadcast, matching the
 * hand-rolled sequences this replaces: a failed open must not publish a tab.
 *
 * `activate: false` adds the tab without switching to it, for a document the
 * user did not ask for: activating moves every window, and Claude's calls that
 * name no document (#2837).
 */
export async function openDocumentWhenReady(
  entry: OpenDoc,
  prepare: () => void | Promise<void>,
  { activate = true }: { activate?: boolean } = {},
): Promise<void> {
  // New content for one already open is `clearAndReload`'s to note.
  if (!openDocs.has(entry.id)) noteOpened(entry.filePath);
  openDocs.set(entry.id, entry);
  if (activate) setActive(entry.id);
  try {
    await prepare();
    broadcastOpenDocs();
  } finally {
    settle(entry.filePath);
  }
}

/**
 * Make a document active and publish it.
 *
 * Advances the activation epoch even when `id` is already active: re-selecting
 * the open document is a real focus event the client must honour.
 */
export function activateDocument(id: string | null): void {
  setActive(id);
  broadcastOpenDocs();
}

/**
 * Put the open documents in the order of `paths`, those it doesn't name last,
 * and publish it. For startup, which reopens files and scratchpads in two passes.
 */
export function orderDocuments(paths: readonly string[]): void {
  const place = new Map(paths.map((filePath, i) => [filePath, i]));
  const placeOf = (doc: OpenDoc) => place.get(doc.filePath) ?? paths.length;
  const ordered = [...openDocs.values()].sort((a, b) => placeOf(a) - placeOf(b));
  openDocs.clear();
  for (const doc of ordered) openDocs.set(doc.id, doc);
  broadcastOpenDocs();
}

/**
 * Change a tracked document's entry, publishing after `prepare` resolves.
 *
 * Two properties, each of which a caller got wrong before this existed.
 *
 * **It does not activate.** A rename or a Save-As promotion changes what a tab
 * *is*, not which tab is focused. Routing either through {@link openDocument}
 * would advance the activation epoch, and the client reads an advance as an
 * intentional focus event — so the user's tab would jump under them when a
 * background file was renamed.
 *
 * **It publishes late, but unconditionally.** The registry write cannot always
 * be deferred (Save-As runs `markClean`, which reads this entry's `source`),
 * yet the publish should still wait for the work that finishes the change:
 * Save-As re-wires the annotation store and re-attaches channel observers after
 * the entry flips to `source: "file"`, and rename awaits an `fs.stat` before
 * writing the document's own `fileName`. Publishing at the mutation point shows
 * clients the new identity across those gaps.
 *
 * **A throwing `prepare` skips the broadcast**, exactly as
 * {@link openDocumentWhenReady} does. That is one rule rather than two, and it
 * is deliberately NOT a per-caller flag: the two callers genuinely want opposite
 * failure behaviour, and each says so in ordinary code instead.
 *
 * Save-As wants the skip. Its `prepare` re-attaches channel observers, so a
 * throw partway leaves a document whose entry says `source: "file"` while its
 * observers are still wired for an upload doc — publishing that would enable the
 * rename affordance and clear the upload styling on a document whose annotations
 * are still being suppressed from Claude, with no later broadcast to correct it.
 * Skipping matches what the hand-rolled sequence did before ADR-033.
 *
 * Rename wants the opposite, because `fs.rename` has already committed by then:
 * the registry's new path is the truth and clients showing the old label would
 * be permanently wrong. So rename's `prepare` catches and logs its own failure
 * rather than throwing, which is a local decision at the site that owns it.
 *
 * One honest limit: skipping the broadcast does not un-track the entry. The
 * registry still holds it, and the next broadcast from any unrelated operation
 * publishes it. The skip narrows the window rather than closing it — cleanup is
 * the caller's, as it was before.
 *
 * It also writes unconditionally. A concurrent `POST /api/close` landing during
 * one of the caller's awaits would be followed by this `set` re-adding the
 * entry. Pre-existing in shape, and the caller owns the liveness check.
 */
export async function updateDocumentWhenReady(
  entry: OpenDoc,
  prepare: () => void | Promise<void>,
): Promise<void> {
  openDocs.set(entry.id, entry);
  await prepare();
  broadcastOpenDocs();
}

/**
 * Clear a document's read-only flag and publish it, without activating. Only
 * `make-editable.ts` calls this (#1590). The entry object is kept, because an
 * operation in flight compares it to learn whether the tab was closed.
 */
export function allowEditing(id: string): void {
  const entry = openDocs.get(id);
  if (!entry) return;
  entry.readOnly = false;
  broadcastOpenDocs();
}

/**
 * Untrack a document and publish the result, reassigning the active id to the
 * first surviving document when the closed one held it.
 *
 * The registry's slice of a close and nothing more — the store flush,
 * file-sync context, dirty state and session file are `document-service.ts`'s,
 * and their ordering there is load-bearing.
 *
 * Returns whether the document was tracked.
 */
export function closeDocument(id: string): boolean {
  const wasTracked = openDocs.delete(id);
  if (activeDocId === id) {
    const remaining = Array.from(openDocs.keys());
    setActive(remaining.length > 0 ? remaining[0] : null);
  }
  broadcastOpenDocs();
  return wasTracked;
}

// ---------------------------------------------------------------------------
// Test seam
// ---------------------------------------------------------------------------
//
// Tests legitimately need to arrange registry state without the Y.Doc writes a
// real mutation performs — a broadcast during setup is noise at best and skews
// a write-count assertion at worst. That need is what kept the primitives
// exported, and it is why they are re-exposed here rather than deleted.
//
// They are `unsafe`-prefixed and reachable only through
// `documents/registry-testing.ts`, which nothing in `src/` may import.
// `tests/docs/registry-primitive-containment.test.ts` is what holds that: the
// point is not that the primitives are unreachable, it is that reaching them
// from production code cannot happen quietly.

/** @internal Test seam. Production code must use the composites above. */
export function unsafeAddDoc(id: string, entry: OpenDoc): void {
  openDocs.set(id, entry);
}

/** @internal Test seam. Production code must use the composites above. */
export function unsafeRemoveDoc(id: string): boolean {
  return openDocs.delete(id);
}

/** @internal Test seam. Production code must use the composites above. */
export function unsafeSetActiveDocId(id: string | null): void {
  setActive(id);
}

/**
 * Resolve which document to operate on.
 * If documentId is provided, use that. Otherwise use the active doc.
 */
export function getCurrentDoc(documentId?: string): (OpenDoc & { docName: string }) | null {
  const id = documentId ?? activeDocId;
  if (!id) return null;
  const doc = openDocs.get(id);
  if (!doc) return null;
  return { ...doc, docName: id };
}

/** Returns the shared Y.Doc or null if the target doc isn't open. */
export function requireDocument(
  documentId?: string,
): { doc: Y.Doc; filePath: string; docId: string } | null {
  const current = getCurrentDoc(documentId);
  if (!current) return null;
  return {
    doc: getOrCreateDocument(current.docName),
    filePath: current.filePath,
    docId: current.id,
  };
}
