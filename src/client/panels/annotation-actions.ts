import type * as Y from "yjs";
import { API_ANNOTATION_REPLY, API_REMOVE_ANNOTATION } from "../../shared/api-paths";
import { Y_MAP_ANNOTATIONS } from "../../shared/constants";
import { withBrowser } from "../../shared/origins";
import { sanitizeAnnotation } from "../../shared/sanitize";
import type { Annotation, AnnotationType, HighlightColor, TandemMode } from "../../shared/types";
import { API_BASE } from "../utils/fileUpload";
import { raiseCardSend } from "./card-send-raise";

const warn = (event: unknown): void => {
  console.warn("[sanitize]", event);
};

/**
 * WS-A2: whether a user-created annotation of `type` should be stamped
 * `heldInSolo: true`. Only AI-visible comments qualify — notes and highlights
 * are never sent to Claude (ADR-027), so they are not "held from the AI" and
 * carry no held marker or badge. Hiding itself is server-authoritative
 * (mode-based); this persisted marker is only the UI-badge / fail-closed-restart
 * substrate. Shared by the toolbar create path and the note→comment promotion
 * transform so the two can't drift on which writes count as held.
 */
export function heldInSoloOnCreate(type: AnnotationType, mode: TandemMode): boolean {
  return type === "comment" && mode === "solo";
}

export function editAnnotation(ydoc: Y.Doc | null, id: string, newContent: string): void {
  if (!ydoc) return;
  const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
  const raw = map.get(id) as Annotation | undefined;
  if (!raw) return;
  const ann = sanitizeAnnotation(raw, warn);

  withBrowser(ydoc, () => {
    if (ann.suggestedText !== undefined) {
      try {
        const parsed = JSON.parse(newContent) as { suggestedText: string; content: string };
        map.set(id, {
          ...ann,
          suggestedText: parsed.suggestedText,
          content: parsed.content,
          editedAt: Date.now(),
          rev: (ann.rev ?? 0) + 1,
        });
      } catch {
        console.warn(`[annotation-actions] Failed to parse edit payload for annotation ${id}`);
      }
      return;
    }
    map.set(id, { ...ann, content: newContent, editedAt: Date.now(), rev: (ann.rev ?? 0) + 1 });
  });
}

/**
 * Build the promotion payload — shared between the single-card
 * `sendNoteToClaude` path and the batch `promoteNotesToComments` helper so
 * the two can't drift on the channel-event gate's invariants (note→comment,
 * author "import" → "user", audience → "outbound", `promotedFrom: "note"`).
 */
function promotedAnnotation(ann: Annotation, tandemMode: TandemMode): Annotation {
  // Strip note/highlight-specific fields when collapsing to the comment
  // variant — the discriminated union rejects a `color` on a comment. Also drop
  // any inherited `heldInSolo` so the marker below is re-derived from the CURRENT
  // mode (a clean strip when promoting in Tandem, without writing an explicit
  // `undefined` key into CRDT state).
  const {
    color: _color,
    suggestedText: _suggestedText,
    heldInSolo: _staleHeld,
    ...rest
  } = ann as Annotation & {
    color?: unknown;
    suggestedText?: unknown;
  };
  return {
    ...rest,
    type: "comment" as const,
    author: ann.author === "import" ? ("user" as const) : ann.author,
    audience: "outbound" as const,
    promotedFrom: "note" as const,
    rev: (ann.rev ?? 0) + 1,
    // WS-A2 (A-F2): a note promoted to a comment while in Solo is a held comment
    // — mark it so the badge + fail-closed restart match a directly-created
    // Solo comment. The result is always a comment, so pass "comment" to the
    // shared predicate (keeps this and the toolbar create path from drifting).
    ...(heldInSoloOnCreate("comment", tandemMode) ? { heldInSolo: true } : {}),
  };
}

export function sendNoteToClaude(
  ydoc: Y.Doc | null,
  annotationId: string,
  tandemMode: TandemMode = "tandem",
): void {
  if (!ydoc) return;
  const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
  const raw = map.get(annotationId) as Annotation | undefined;
  if (!raw) return;
  const ann = sanitizeAnnotation(raw, warn);
  if (ann.type !== "note") return;
  // withBrowser tags the transact as user-originated, per Critical Rule 2.
  //
  // NOT because the tag is what makes the channel emit the note→comment
  // promotion event — it is not. Client origins are local to this process;
  // Hocuspocus re-tags every incoming update with the `Connection`
  // (hocuspocus-server.esm.js:1408 -> :1151), so the server's skip set never
  // sees this value. The reason to tag is auditability and one mental model:
  // a bare map.set is invisible to `audit:origins` and to any future reader
  // trying to establish who wrote what. See docs/gotchas.md.
  withBrowser(ydoc, () => {
    map.set(annotationId, promotedAnnotation(ann, tandemMode));
  });
  // The send notice (#1123): once, after the transact has returned, never
  // inside it. The raise carries nothing about the annotation.
  raiseCardSend();
}

/**
 * Batch variant of `sendNoteToClaude`. Single Y.Doc transact so the durable
 * sync observer sees one batched write per submission rather than N inflight
 * mutations. The observer fans out to per-annotation channel events on its
 * own — batching here is purely a write-coalescing optimization.
 */
export function promoteNotesToComments(
  ydoc: Y.Doc | null,
  annotationIds: string[],
  tandemMode: TandemMode = "tandem",
): number {
  if (!ydoc || annotationIds.length === 0) return 0;
  const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
  let promoted = 0;
  withBrowser(ydoc, () => {
    for (const id of annotationIds) {
      const raw = map.get(id) as Annotation | undefined;
      if (!raw) continue;
      const ann = sanitizeAnnotation(raw, warn);
      if (ann.type !== "note") continue;
      map.set(id, promotedAnnotation(ann, tandemMode));
      promoted++;
    }
  });
  // The send notice (#1123): once per call that promoted at least one note,
  // after the transact has returned.
  if (promoted > 0) raiseCardSend();
  return promoted;
}

export async function removeAnnotation(
  annotationId: string,
  documentId: string | undefined,
): Promise<boolean> {
  try {
    const resp = await fetch(`${API_BASE}${API_REMOVE_ANNOTATION}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ annotationId, documentId }),
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({ message: "Unknown error" }));
      console.error("[Tandem] Remove annotation failed:", err);
      return false;
    }
    return true;
  } catch (e) {
    console.error("[Tandem] Remove annotation failed:", e);
    return false;
  }
}

/** The slice of a Hocuspocus provider that reports its unacknowledged updates. */
export interface SyncState {
  unsyncedChanges: number;
  on(event: "unsyncedChanges", fn: (data: { number: number }) => void): unknown;
  off(event: "unsyncedChanges", fn: (data: { number: number }) => void): unknown;
}

/** How long a highlight removal waits for this window's updates before asking anyway. */
const SYNC_WAIT_MS = 5000;

/**
 * Resolves once the server has acknowledged every update this window has sent
 * (or after `timeoutMs`). A removal request travels over HTTP and the record it
 * names over the WebSocket, and nothing orders the two, so a toggle-off sent
 * before its highlight's add has landed would find nothing to remove.
 */
export function waitForSync(provider: SyncState, timeoutMs = SYNC_WAIT_MS): Promise<void> {
  if (provider.unsyncedChanges === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      provider.off("unsyncedChanges", onChange);
      resolve();
    };
    const onChange = ({ number }: { number: number }) => {
      if (number === 0) done();
    };
    const timer = setTimeout(done, timeoutMs);
    provider.on("unsyncedChanges", onChange);
  });
}

export interface HighlightRemovalTarget {
  documentId: string;
  ydoc: Y.Doc;
  waitForSync: () => Promise<void>;
}

type HighlightRemoval = "removed" | "absent" | "changed" | "no-document" | "failed";

async function postHighlightRemoval(
  annotationId: string,
  documentId: string,
  expectColor: HighlightColor | undefined,
): Promise<HighlightRemoval> {
  try {
    const resp = await fetch(`${API_BASE}${API_REMOVE_ANNOTATION}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ annotationId, documentId, highlightToggle: true, expectColor }),
    });
    const body = (await resp.json().catch(() => ({}))) as {
      data?: { removed?: boolean; reason?: HighlightRemoval };
    };
    if (!resp.ok) {
      console.error("[Tandem] Highlight removal failed:", body);
      return "failed";
    }
    return body.data?.removed ? "removed" : (body.data?.reason ?? "failed");
  } catch (e) {
    console.error("[Tandem] Highlight removal failed:", e);
    return "failed";
  }
}

/**
 * One id: wait for this window's updates to land, ask, and on `absent` while
 * this window still holds the record, wait and ask once more. `absent` with the
 * record gone here too is a delete that already happened.
 */
async function removeOneHighlight(
  target: HighlightRemovalTarget,
  id: string,
  expectColor: HighlightColor | undefined,
): Promise<boolean> {
  const heldHere = () => target.ydoc.getMap(Y_MAP_ANNOTATIONS).has(id);
  for (let attempt = 0; attempt < 2; attempt++) {
    await target.waitForSync();
    const outcome = await postHighlightRemoval(id, target.documentId, expectColor);
    if (outcome === "removed") return true;
    if (outcome !== "absent") return false;
    if (!heldHere()) return true;
  }
  console.error(`[Tandem] Highlight ${id} is in this window but not on the server; not removed`);
  return false;
}

/**
 * The highlight toggle-off and eraser's remover (#2553), bound to one tab: the
 * same document id, Y.Doc and provider, so a tab switch mid-click cannot aim a
 * removal at another document. Typed structurally as `highlight-toggle.ts`'s
 * `RemoveHighlights` rather than importing it: this module's import list is
 * source-pinned (`annotation-actions-card-send.test.ts`).
 */
export function highlightRemover(
  target: HighlightRemovalTarget,
): (ids: string[], expectColor?: HighlightColor) => Promise<string[]> {
  return async (ids, expectColor) => {
    const kept: string[] = [];
    for (const id of ids) {
      if (!(await removeOneHighlight(target, id, expectColor))) kept.push(id);
    }
    return kept;
  };
}

export async function replyToAnnotation(
  annotationId: string,
  text: string,
  documentId: string | undefined,
): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}${API_ANNOTATION_REPLY}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ annotationId, text, documentId }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      console.warn(
        `[annotation-actions] Reply failed (${res.status}): ${data.message ?? "unknown error"}`,
      );
      return false;
    }
    return true;
  } catch (err) {
    console.error("[annotation-actions] Reply request failed:", err);
    return false;
  }
}
