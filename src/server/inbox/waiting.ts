/**
 * Whether a document has something waiting for Claude, and since when.
 */
import * as Y from "yjs";
import type { Annotation } from "../../shared/types.js";
import { finiteOrNull } from "../annotations/thread-handled.js";
import { channelVisibleReplies } from "../mcp/annotations.js";
import { getCurrentDoc } from "../mcp/document.js";
import { YDocStore } from "../mcp/document-store.js";
import { deliveryRegistry } from "../mcp/inbox-cursor.js";
import {
  type DocumentWaitingInput,
  isDocumentWaiting,
  oldestDocumentWaitingAt,
} from "../mcp/inbox-selection.js";
import { readModeState } from "../mode.js";
import { isLocalModelRecord } from "../models/local-period.js";
import { inboxOwnership } from "../ownership/gates.js";
import { logLimited } from "../ownership/seams.js";
import { getDocument } from "../yjs/provider.js";
import { type HandledThreadKeys, handledThreadKeysAmong } from "./ledgers.js";
import { ledgerKey, waitingWrittenSince } from "./state.js";

/** Fixed text: nothing from the error, no record and no document. */
const DOCUMENT_WAITING_FAILED =
  "[Tandem] waiting could not be computed for a document; it is read as holding nothing waiting.";

/**
 * Waiting on a document (ownership design §8.5; #2358 PR 3b-2b1b): whether
 * `documentId` holds a user comment or user thread reply that a fresh cursor
 * reader for Tandem's Claude, polling it now, would be handed. The rule is
 * `inbox-selection.ts`'s `isDocumentWaiting`; this gathers its inputs.
 *
 * **Reached only through the ownership module's waiting seam**, which
 * `index.ts` wires at boot and which only a flag-on change of owner asks, as
 * with `handOverDocumentInbox`; this file reads no flag. Synchronous.
 *
 * **It makes no Y.Doc write.** (It does not write nothing at all: like every
 * caller of `store.listAnnotations()`, it can log a legacy migration and add
 * to the migration log's in-memory dedup set, `migration-log.ts`, and log a
 * malformed key.) The Y.Doc comes from the non-creating getter, the store is
 * built as `currentNoticeKeys` (`inbox/state.ts`) builds one, and the rule receives
 * copies: `sanitizeAnnotation` copies shallowly (its `range`, `relRange` and
 * `textSnapshotBreaks` are the stored objects) and the reply map returns its
 * stored objects, so both are `structuredClone`d. The registry is read
 * through a closure that builds the item's key itself, so the rule never
 * restates the key format. Nothing is refreshed, registered, stamped or
 * pushed. (Reading the mode goes through `readModeState`, which
 * resolves the control room with the creating getter; it exists from boot in
 * a running server, and an empty Y.Doc emits no update.)
 *
 * **Total**: anything that throws answers false, with one fixed log line.
 * Not rate-limited: it is asked once per change of owner that reaches step 5,
 * never in a loop, and a limiter's clock would be state outside this
 * function (Ruling J: nothing existing changes, `resetInbox` included).
 * *Corrected by #2358 PR 3b-2b1b-chat:* `tandemWorkWaiting` (ownership) now
 * asks it once per document Tandem's Claude holds, and since 3b-2b1c-a the
 * supervisor's start-or-wake pass consumes that decision, so a document whose
 * read keeps failing logs this line at every pass, unlimited; the flip-blocker row on the decision's cost names it.
 */
export function documentWaiting(documentId: string): boolean {
  try {
    const input = documentWaitingInput(documentId);
    return input !== null && isDocumentWaiting(input);
  } catch {
    console.error(DOCUMENT_WAITING_FAILED);
    return false;
  }
}

/** The waiting rule's inputs for an open document, or null when it is not open. May throw. */
export function documentWaitingInput(documentId: string): DocumentWaitingInput | null {
  const doc = getCurrentDoc(documentId);
  const ydoc = getDocument(documentId);
  if (!doc || !ydoc) return null;
  const store = new YDocStore(ydoc, doc.filePath, doc.id);
  const reconciled = store.reconciled();
  const annotations = store.listAnnotations();
  return {
    documentId,
    annotations: structuredClone(annotations),
    repliesOf: (annotation) => structuredClone(channelVisibleReplies(reconciled, annotation)),
    mode: readModeState(),
    handedAtOrAbove: (kind, id, editedAt) =>
      deliveryRegistry
        .versionsOf(kind, ledgerKey(documentId, id))
        .some((entry) => entry.acked && entry.editedAt >= editedAt),
    // #2360 PR B, the handled filter: ownership on only, read through the
    // same flag a poll's `scoped` comes from, so the two cannot disagree and a
    // dark build counts exactly what it did.
    ...(inboxOwnership.threadHandledFilter()
      ? { isHandled: handledReader(documentId, annotations, ydoc) }
      : {}),
    isLocalModelRecord,
    writtenSince: waitingWrittenSince,
  };
}

/**
 * The waiting rule's `isHandled` for one document (#2360 PR B): the collectors'
 * answer ({@link handledThreadKeysAmong}), computed once on first ask, so the
 * rule and a scoped poll agree on what is handled. (The poll applies it on
 * `scope.scoped`, this on `inboxOwnership.threadHandledFilter()`: one flag
 * read, the ownership module's.)
 */
function handledReader(
  documentId: string,
  annotations: readonly Annotation[],
  ydoc: Y.Doc,
): NonNullable<DocumentWaitingInput["isHandled"]> {
  let handled: HandledThreadKeys | undefined;
  return (kind, id, version) => {
    handled ??= handledThreadKeysAmong(documentId, annotations, ydoc);
    const key = ledgerKey(documentId, id);
    return kind === "r"
      ? handled.replies.has(key)
      : handled.comments.get(key) === (finiteOrNull(version) ?? 0);
  };
}

/** Fixed text: nothing from the error, no record and no document. */
const OLDEST_WAITING_FAILED =
  "[Tandem] a document's oldest waiting item could not be computed; it is read as nothing waiting.";

/**
 * When the oldest item {@link documentWaiting} counts on `documentId` was last
 * written, or null when it counts none (#2358 PR 5a-3; ownership design
 * §10.2's stale flag and hints). The same inputs and rule
 * (`oldestDocumentWaitingAt`) and the same reads. Not quite write-free:
 * `store.reconciled()` runs the key-identity repair (`reconcileAnnotationKeys`,
 * a `withInternal` write) when the document holds an aliased key, as every
 * Claude-facing read of the document does; idempotent, so it writes at most
 * once per alias however often a publish or the tick asks. Reached
 * only through the ownership module's seam (`setOldestWaitingProbe`), which
 * only a flag-on publish asks. Total: a throw answers null with one fixed
 * line, rate-limited here (`logLimited`), since every publish and every tick
 * asks it once per published document.
 */
export function oldestDocumentWaiting(documentId: string): number | null {
  try {
    const input = documentWaitingInput(documentId);
    return input === null ? null : oldestDocumentWaitingAt(input);
  } catch {
    logLimited("oldest-waiting-computed", OLDEST_WAITING_FAILED);
    return null;
  }
}
