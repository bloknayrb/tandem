<script lang="ts">
import type * as Y from "yjs";
import { API_EXTERNAL_CONFLICT_RESOLVE } from "../../shared/api-paths";
import {
  canCompareWithDisk,
  keepsUnsavedEditsOnDiscard,
  SAVEABLE_FORMATS,
  Y_MAP_DOCUMENT_META,
  Y_MAP_EXTERNAL_CONFLICT,
} from "../../shared/constants";
import type { ExternalConflictState } from "../../shared/types";
import { isBackupFailedResponse } from "../utils/backups";
import { API_BASE } from "../utils/fileUpload";
import LiveRegion from "./LiveRegion.svelte";
import "./tandem-banner.css";

/**
 * Keep-vs-reload prompt for external conflicts (#1069; every format since
 * #1238 — the Y.Doc is the only copy of an unsaved edit whatever the format).
 *
 * Server-authoritative: the banner renders while the document's
 * Y_MAP_DOCUMENT_META carries an `ExternalConflictState` under
 * Y_MAP_EXTERNAL_CONFLICT, and disappears when the server clears it (resolve
 * choice, reload, or explicit save). Non-blocking banner, not a modal — the
 * default (do nothing) keeps the unsaved in-memory edits, matching the
 * server's restore behavior.
 *
 * `tandem-banner--sticky` (review finding): this banner mounts inside
 * `.editor-scroll`, a normal-flow position like the rest of the document body.
 * Widened from `.docx`-only (#1069, rare external rewrites) to `.md`/`.txt`
 * (#1238, routinely rewritten by git/tooling/other editors while open) with
 * autosave now unconditionally blocked while a conflict is pending, a user
 * scrolled into a long document would otherwise have no persistent signal that
 * saving has silently stopped. Sticky-positions just this banner, not the
 * shared `.tandem-banner--warning` family FidelityReportBanner also uses.
 */

interface Props {
  ydoc: Y.Doc;
  documentId: string;
  fileName: string;
  /** Document format, so the copy doesn't promise a save the format can't do. */
  format: string;
  /** With `readOnly`, decides whether Reload keeps the unsaved edits (ADR-057 PR 3). */
  source: string;
  readOnly: boolean;
  /** Open the compare view (ADR-057 PR 4): the file on disk against the document now. */
  onCompare?: (documentId: string) => void;
}

const { ydoc, documentId, fileName, format, source, readOnly, onCompare }: Props = $props();

/** Compare reads plain text on both sides: a `.md`/`.txt` file. */
const canCompare = $derived(canCompareWithDisk({ source, format, readOnly }));

/**
 * Formats with NO path back to disk — the server refuses every save for them.
 * Keeping edits on one of these means keeping them in this session only, which
 * the default copy would otherwise misdescribe as "your next save overwrites
 * the disk changes" (#1238). Reads the shared set the server gates on rather
 * than re-listing formats here, which would be a second source of truth.
 */
const cannotSave = $derived(!SAVEABLE_FORMATS.has(format));

/**
 * Whether Reload keeps the unsaved edits as a backup first: the same shared
 * predicate the server keeps them by, so the copy can never promise a backup
 * the server does not make (a read-only `.md`, `.docx`, an upload).
 */
const reloadKeepsEdits = $derived(keepsUnsavedEditsOnDiscard({ format, source, readOnly }));

/** Whether Keep backs up the version on disk first: a real file Tandem may save over (as the server decides). */
const keepKeepsDisk = $derived(!cannotSave && source === "file" && !readOnly);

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
  // Track the ydoc prop — re-observe when the active tab's doc changes.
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

/**
 * What Keep means for the next save. A .pmd save writes only its body and
 * keeps the file's other sections (comments, metadata) as they are on disk.
 */
const keepClause = $derived(
  format === "pmd"
    ? "your text replaces the file's text the next time you press Save, and the file's other sections stay as they are on disk"
    : "your next save overwrites the disk changes",
);
const keepBackupClause = $derived(
  format === "pmd"
    ? " (the version on disk is kept in Version history first)"
    : ", which are kept in Version history first",
);

const message = $derived.by(() => {
  if (!conflict) return "";
  // A read-only document of a saveable format has no next save either: keeping
  // the edits keeps them in this session, and Keep takes no disk backup.
  if (readOnly && !cannotSave) {
    return conflict.kind === "external-edit"
      ? `${fileName} changed on disk while you have unsaved edits. This document is read-only, so keeping your edits keeps them in this session only; reloading discards them.`
      : `Unsaved edits for ${fileName} were restored from your last session. This document is read-only, so keeping them keeps them in this session only. Reload to start fresh from the file on disk (discards them).`;
  }
  if (conflict.kind === "external-edit") {
    return cannotSave
      ? `${fileName} changed on disk while you have unsaved edits. Tandem can't write this file type back to disk, so keeping your edits keeps them in this session only — the file itself will still hold the disk version. Reloading discards your unsaved edits.`
      : `${fileName} changed on disk while you have unsaved edits. Keeping your edits means ${keepClause}${keepKeepsDisk ? keepBackupClause : ""}; ${
          reloadKeepsEdits
            ? "reloading keeps your unsaved edits in Version history."
            : "reloading discards your unsaved edits."
        }`;
  }
  if (cannotSave) {
    return `Unsaved edits for ${fileName} were restored from your last session. Tandem can't write this file type back to disk, so keeping them keeps them in this session only. Reload to start fresh from the file on disk (discards them).`;
  }
  const reloadClause = reloadKeepsEdits ? "they're kept in Version history" : "discards them";
  return conflict.diskChanged
    ? `Unsaved edits for ${fileName} were restored from your last session, but the file also changed on disk. Keep your restored edits, or reload the file from disk (${reloadClause})?`
    : `Unsaved edits for ${fileName} were restored from your last session. Keep them, or reload fresh from the file on disk (${reloadClause})?`;
});

/**
 * Everything the banner currently says, as one string, for the sr-only
 * announcer (#1431). `role="status"` is implicitly atomic, so this region is
 * presented whole each time it changes — which is what we want: the failure
 * text alone would be meaningless without the conflict it belongs to.
 */
const announcement = $derived([message, error].filter(Boolean).join(" "));

async function resolve(choice: "keep" | "reload", discardUnsavedEdits = false) {
  if (pending) return;
  // Pin the document AND the conflict episode this request belongs to. The
  // document pin (`forDoc`) guards cross-document leakage — App.svelte remounts
  // this component per tab, so today the prop can't change mid-flight, but the
  // component accepts a swappable `ydoc`/`documentId`, and every write below
  // happens AFTER an await, so a resolve for document A that settles after a
  // switch must not print A's failure inside B's banner. The conflict pin
  // (`forConflict`) guards the narrower same-document case (review finding): A
  // slow resolve for conflict A can still be in flight when the server clears
  // A and raises a fresh conflict B on the SAME document — without this, B's
  // banner would inherit A's stale `pending`/`error`.
  const forDoc = documentId;
  const forConflict = conflict?.detectedAt;
  pending = discardUnsavedEdits ? "reload-anyway" : choice;
  error = null;
  try {
    const res = await fetch(`${API_BASE}${API_EXTERNAL_CONFLICT_RESOLVE}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // detectedAt pins the request to the conflict episode the user actually
      // saw and clicked on — the server no-ops instead of resolving a
      // different episode that may have replaced it before this request lands
      // (#1238 review finding).
      body: JSON.stringify({
        documentId: forDoc,
        choice,
        detectedAt: forConflict,
        ...(discardUnsavedEdits ? { discardUnsavedEdits: true } : {}),
      }),
    });
    const stillCurrent = forDoc === documentId && forConflict === conflict?.detectedAt;
    if (!res.ok && stillCurrent) {
      const body = await res.json().catch(() => null);
      error = body?.message ?? `Request failed (HTTP ${res.status}).`;
      // ADR-057 PR 3: the edits could not be kept, so nothing was reloaded.
      // Autosave and Ctrl+S are refused while the conflict is pending, so
      // without this way out the user would be stranded.
      if (isBackupFailedResponse(res.status, body)) backupFailed = true;
    }
    // On success the server clears the meta flag — the observer hides the banner.
  } catch {
    if (forDoc === documentId && forConflict === conflict?.detectedAt) {
      error = "Could not reach the server.";
    }
  } finally {
    if (forDoc === documentId && forConflict === conflict?.detectedAt) pending = null;
  }
}
</script>

<!-- #1431. Announcer rather than a host wrapper, because this banner is
     `position: sticky` and a shrink-wrapped parent would leave it zero scroll
     travel — it would silently stop sticking. An out-of-flow sr-only sibling
     costs no layout at all.

     It carries the resolve failure as well as the conflict sentence. The banner
     div used to be the live region, and while that never announced the conflict
     itself (region and text arrived together), an `error` landing in an
     already-mounted banner DID announce — so dropping the banner's `role`
     without carrying `error` here would trade one silent region for another.
     Both message nodes are `aria-hidden`; the buttons are not, and must never
     be — `aria-hidden` on the banner div would take "Keep my edits" and
     "Reload from file" out of the accessibility tree entirely. -->
<LiveRegion srOnly message={announcement} data-testid="external-conflict-live" />

{#if conflict}
  <div
    class="tandem-banner tandem-banner--warning tandem-banner--sticky"
    data-testid="external-conflict-banner"
  >
    <span class="tandem-banner__message" aria-hidden="true">{message}</span>
    {#if error}
      <span
        aria-hidden="true"
        style="color: var(--tandem-error-fg-strong); font-size: var(--tandem-text-xs); max-width: 200px;"
      >
        {error}
      </span>
    {/if}
    <button
      type="button"
      class="tandem-banner__cta"
      data-testid="external-conflict-keep-btn"
      onclick={() => resolve("keep")}
      disabled={pending !== null}
    >
      {pending === "keep" ? "Keeping…" : "Keep my edits"}
    </button>
    <button
      type="button"
      class="tandem-banner__cta"
      data-testid="external-conflict-reload-btn"
      onclick={() => resolve("reload")}
      disabled={pending !== null}
    >
      {pending === "reload" ? "Reloading…" : "Reload from file"}
    </button>
    {#if canCompare && onCompare}
      <button
        type="button"
        class="tandem-banner__cta"
        data-testid="external-conflict-compare-btn"
        onclick={() => onCompare(documentId)}
        disabled={pending !== null}
      >
        Compare
      </button>
    {/if}
    {#if backupFailed}
      <button
        type="button"
        class="tandem-banner__cta"
        data-testid="external-conflict-reload-anyway-btn"
        onclick={() => resolve("reload", true)}
        disabled={pending !== null}
      >
        {pending === "reload-anyway"
          ? "Reloading…"
          : "Reload anyway (your unsaved edits will be lost)"}
      </button>
    {/if}
  </div>
{/if}
