import { SvelteSet } from "svelte/reactivity";
import type * as Y from "yjs";
import { API_EXTERNAL_CONFLICT_RESOLVE } from "../../shared/api-paths";
import { Y_MAP_DOCUMENT_META, Y_MAP_EXTERNAL_CONFLICT } from "../../shared/constants";
import type { ExternalConflictState } from "../../shared/types";
import { isBackupFailedResponse } from "../utils/backups";
import { API_BASE } from "../utils/fileUpload";

/**
 * The questions a choice is on its way for, across the banner and the window:
 * closing the window does not call its request back, and a second choice for the
 * same question could land after it (a Keep, then the first one's Reload).
 */
const inFlight = new SvelteSet<string>();

/** Post the choice. Null when the server took it, which includes doing nothing for a stale one. */
async function postChoice(
  body: Record<string, unknown>,
): Promise<{ message: string; backupFailed: boolean } | null> {
  try {
    const res = await fetch(`${API_BASE}${API_EXTERNAL_CONFLICT_RESOLVE}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) return null;
    const answer = await res.json().catch(() => null);
    return {
      message: answer?.message ?? `Request failed (HTTP ${res.status}).`,
      backupFailed: isBackupFailedResponse(res.status, answer),
    };
  } catch {
    return { message: "Could not reach the server.", backupFailed: false };
  }
}

/**
 * One document's pending "changed on disk" question and the request that
 * answers it. The banner and the compare window each hold their own, for the
 * document they show.
 *
 * Pass `getYdoc` something that only changes when the Y.Doc itself does (a
 * prop or a `$derived` of the doc, never a read through a tab object, which is
 * replaced on every metadata change): a re-run drops `pending` and `error`.
 *
 * Call it during component init: it owns an `$effect`.
 */
export function createExternalConflict(
  getYdoc: () => Y.Doc | undefined,
  getDocumentId: () => string | null,
) {
  let conflict = $state<ExternalConflictState | null>(null);
  let pending = $state<"keep" | "reload" | "reload-anyway" | null>(null);
  let error = $state<string | null>(null);
  /**
   * This episode's Reload was refused because the unsaved edits could not be
   * kept: show "Reload anyway". Reset with `error` and `pending` whenever the
   * episode changes, so a newer conflict never inherits it.
   */
  let backupFailed = $state(false);

  $effect(() => {
    // Track the document — re-observe when it changes. No document, no conflict.
    const ydoc = getYdoc();
    if (!ydoc) return;
    const meta = ydoc.getMap(Y_MAP_DOCUMENT_META);
    // Plain closure variable, NOT $state: `read()` runs inside this $effect, so
    // reading the `conflict` $state here (to detect an identity change) would
    // make the effect read AND write the same state in one execution —
    // `effect_update_depth_exceeded`. Tracking the last-seen id in an untracked
    // local sidesteps that; `conflict` itself stays effect-write-only exactly
    // like before this change.
    let lastDetectedAt: number | undefined;
    const read = () => {
      const next = (meta.get(Y_MAP_EXTERNAL_CONFLICT) as ExternalConflictState | undefined) ?? null;
      // Reset on any identity change, not just the "conflict cleared" (→null)
      // case (review finding): `{#key activeTab.id}` in App.svelte and the
      // `forDoc` pin in resolve() only guard CROSS-document leakage. On the SAME
      // document, a slow resolve() for conflict A can still be in flight when
      // the server clears A and raises a fresh conflict B — without this, B's
      // banner would inherit A's stale `pending`/`error` (wrongly-disabled
      // buttons, or A's eventual failure text attached to B). `detectedAt` is a
      // stable per-episode id (a carried flag is re-raised with its ORIGINAL
      // detectedAt, but that path only fires for a document not currently open
      // — see documents/open.ts's openFromDisk — so it can't collide with a live
      // banner's in-flight request).
      if (next?.detectedAt !== lastDetectedAt) {
        error = null;
        pending = null;
        backupFailed = false;
      }
      lastDetectedAt = next?.detectedAt;
      conflict = next;
    };
    read();
    const observer = (event: Y.YMapEvent<unknown>) => {
      if (!event.keysChanged.has(Y_MAP_EXTERNAL_CONFLICT)) return;
      read();
    };
    meta.observe(observer);
    return () => {
      meta.unobserve(observer);
      conflict = null;
      error = null;
      pending = null;
      backupFailed = false;
    };
  });

  const questionKey = () => `${getDocumentId()}:${conflict?.detectedAt}`;

  async function resolve(choice: "keep" | "reload", discardUnsavedEdits = false) {
    const key = questionKey();
    if (inFlight.has(key)) return;
    inFlight.add(key);
    // Pin the document AND the conflict episode this request belongs to. The
    // document pin (`forDoc`) guards cross-document leakage — App.svelte remounts
    // the banner per tab, so today the document can't change mid-flight, but the
    // callers accept a swappable one, and every write below happens AFTER an
    // await, so a resolve for document A that settles after a switch must not
    // print A's failure inside B's banner. The conflict pin (`forConflict`)
    // guards the narrower same-document case (review finding): a slow resolve
    // for conflict A can still be in flight when the server clears A and raises
    // a fresh conflict B on the SAME document — without this, B's banner would
    // inherit A's stale `pending`/`error`.
    const forDoc = getDocumentId();
    const forConflict = conflict?.detectedAt;
    pending = discardUnsavedEdits ? "reload-anyway" : choice;
    error = null;
    const failure = await postChoice({
      documentId: forDoc,
      choice,
      // Pins the request to the conflict episode the user actually saw and
      // clicked on — the server no-ops instead of resolving a different episode
      // that may have replaced it before this request lands (#1238 review
      // finding).
      detectedAt: forConflict,
      ...(discardUnsavedEdits ? { discardUnsavedEdits: true } : {}),
    });
    inFlight.delete(key);
    if (forDoc !== getDocumentId() || forConflict !== conflict?.detectedAt) return;
    pending = null;
    // On success the server clears the meta flag — the observer clears `conflict`.
    if (failure === null) return;
    error = failure.message;
    // ADR-057 PR 3: the edits could not be kept, so nothing was reloaded.
    // Autosave and Ctrl+S are refused while the conflict is pending, so
    // without this way out the user would be stranded.
    if (failure.backupFailed) backupFailed = true;
  }

  return {
    get conflict() {
      return conflict;
    },
    get pending() {
      return pending;
    },
    /** A choice for this question is on its way, from here or from the other view of it. */
    get busy() {
      return inFlight.has(questionKey());
    },
    get error() {
      return error;
    },
    get backupFailed() {
      return backupFailed;
    },
    resolve,
  };
}
