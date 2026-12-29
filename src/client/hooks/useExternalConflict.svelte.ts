import { SvelteMap } from "svelte/reactivity";
import type * as Y from "yjs";
import { API_EXTERNAL_CONFLICT_RESOLVE } from "../../shared/api-paths";
import { Y_MAP_DOCUMENT_META, Y_MAP_EXTERNAL_CONFLICT } from "../../shared/constants";
import type { ExternalConflictState } from "../../shared/types";
import { isBackupFailedResponse } from "../utils/backups";
import { API_BASE } from "../utils/fileUpload";

type Choice = "keep" | "reload" | "reload-anyway";

/** What is known about the choice made for one question. */
interface Answer {
  /** The choice on its way to the server. */
  pending: Choice | null;
  /** Why the last choice failed. */
  error: string | null;
  /**
   * A Reload was refused because the unsaved edits could not be kept: show
   * "Reload anyway". Autosave and Ctrl+S are refused while the conflict is
   * pending, so without this way out the user would be stranded (ADR-057 PR 3).
   */
  backupFailed: boolean;
}

/** By episode: `detectedAt` is stable for one, so a newer conflict inherits nothing. */
type Answers = SvelteMap<number, Answer>;

/**
 * Shared by the banner and the window: closing the window does not call its
 * request back, a second choice for the same question could land after it (a
 * Keep, then the first one's Reload), and a failure must show in whichever view
 * is left. Held by the Y.Doc, so it goes when the document's tab does.
 */
const answersOf = new WeakMap<Y.Doc, Answers>();

/**
 * A choice reads and backs up a whole file, maybe on a slow network folder. A
 * request that never ended would block every later choice for that question.
 */
const CHOICE_TIMEOUT_MS = 30_000;

/** Post the choice. No error when the server took it, which includes doing nothing for a stale one. */
async function postChoice(
  body: Record<string, unknown>,
): Promise<{ error: string | null; backupFailed: boolean }> {
  // Not `AbortSignal.timeout`: older Safari, which the npm install still runs in, lacks it.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), CHOICE_TIMEOUT_MS);
  try {
    const res = await fetch(`${API_BASE}${API_EXTERNAL_CONFLICT_RESOLVE}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: abort.signal,
    });
    if (res.ok) return { error: null, backupFailed: false };
    const answer = await res.json().catch(() => null);
    return {
      error: answer?.message ?? `Request failed (HTTP ${res.status}).`,
      backupFailed: isBackupFailedResponse(res.status, answer),
    };
  } catch {
    return {
      // The server may still finish a choice that timed out.
      error: abort.signal.aborted
        ? "Tandem is taking too long to answer. Your choice may still go through; if this message stays, choose again."
        : "Could not reach the server.",
      backupFailed: false,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One document's pending "changed on disk" question and the request that
 * answers it. The banner and the compare window each hold their own, for the
 * document they show.
 *
 * Pass `getYdoc` something that only changes when the Y.Doc itself does (a
 * prop or a `$derived` of the doc, never a read through a tab object, which is
 * replaced on every metadata change): a re-run re-observes.
 *
 * Call it during component init: it owns an `$effect`.
 */
export function createExternalConflict(
  getYdoc: () => Y.Doc | undefined,
  getDocumentId: () => string | null,
) {
  let conflict = $state<ExternalConflictState | null>(null);
  let answers = $state.raw<Answers | undefined>(undefined);
  const answer = () => (conflict === null ? undefined : answers?.get(conflict.detectedAt));

  $effect(() => {
    // Track the document — re-observe when it changes. No document, no conflict.
    const ydoc = getYdoc();
    if (!ydoc) return;
    const meta = ydoc.getMap(Y_MAP_DOCUMENT_META);
    const known: Answers = answersOf.get(ydoc) ?? new SvelteMap();
    answersOf.set(ydoc, known);
    answers = known;
    const read = () => {
      conflict = (meta.get(Y_MAP_EXTERNAL_CONFLICT) as ExternalConflictState | undefined) ?? null;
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
    };
  });

  async function resolve(choice: "keep" | "reload", discardUnsavedEdits = false) {
    // Pinned before the await: the document and the conflict can both change
    // while the request is under way, and its result belongs to this question.
    const known = answers;
    const question = conflict?.detectedAt;
    if (known === undefined || question === undefined) return;
    const before = known.get(question);
    if (before?.pending) return;
    const backupFailed = before?.backupFailed ?? false;
    known.set(question, {
      pending: discardUnsavedEdits ? "reload-anyway" : choice,
      error: null,
      backupFailed,
    });
    const result = await postChoice({
      documentId: getDocumentId(),
      choice,
      // Pins the request to the conflict episode the user actually saw and
      // clicked on — the server no-ops instead of resolving a different episode
      // that may have replaced it before this request lands (#1238 review
      // finding).
      detectedAt: question,
      ...(discardUnsavedEdits ? { discardUnsavedEdits: true } : {}),
    });
    // On success the server clears the meta flag — the observer clears `conflict`.
    // It also says success when it skipped the request, so "Reload anyway" stays.
    known.set(question, {
      pending: null,
      error: result.error,
      backupFailed: backupFailed || result.backupFailed,
    });
  }

  return {
    get conflict() {
      return conflict;
    },
    get pending() {
      return answer()?.pending ?? null;
    },
    /** A choice for this question is on its way, from here or from the other view of it. */
    get busy() {
      return Boolean(answer()?.pending);
    },
    get error() {
      return answer()?.error ?? null;
    },
    get backupFailed() {
      return answer()?.backupFailed ?? false;
    },
    resolve,
  };
}
