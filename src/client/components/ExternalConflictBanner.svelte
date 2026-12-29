<script lang="ts">
import type * as Y from "yjs";
import { canCompareWithDisk } from "../../shared/constants";
import { createExternalConflict } from "../hooks/useExternalConflict.svelte";
import { conflictMessage } from "../utils/external-conflict-copy";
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
 * A `.md` or `.txt` is routinely rewritten by git/tooling/other editors while
 * open (#1238); with autosave unconditionally blocked while a conflict is pending, a user
 * scrolled into a long document would otherwise have no persistent signal that
 * saving has silently stopped. Sticky-positions just this banner, not the
 * shared `.tandem-banner--warning` family other banners also use.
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

/** Compare shows text beside the file on disk: a `.md`, `.txt` or `.pmd` file. */
const canCompare = $derived(canCompareWithDisk({ source, format, readOnly }));

const question = createExternalConflict(
  () => ydoc,
  () => documentId,
);
const conflict = $derived(question.conflict);
const pending = $derived(question.pending);
const error = $derived(question.error);

const message = $derived(
  conflict ? conflictMessage(conflict, { fileName, format, source, readOnly }) : "",
);

/**
 * Everything the banner currently says, as one string, for the sr-only
 * announcer (#1431). `role="status"` is implicitly atomic, so this region is
 * presented whole each time it changes — which is what we want: the failure
 * text alone would be meaningless without the conflict it belongs to.
 */
const announcement = $derived([message, error].filter(Boolean).join(" "));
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
      onclick={() => question.resolve("keep")}
      disabled={question.busy}
    >
      {pending === "keep" ? "Keeping…" : "Keep my edits"}
    </button>
    <button
      type="button"
      class="tandem-banner__cta"
      data-testid="external-conflict-reload-btn"
      onclick={() => question.resolve("reload")}
      disabled={question.busy}
    >
      {pending === "reload" ? "Reloading…" : "Reload from file"}
    </button>
    {#if canCompare && onCompare}
      <button
        type="button"
        class="tandem-banner__cta"
        data-testid="external-conflict-compare-btn"
        onclick={() => onCompare(documentId)}
        disabled={question.busy}
      >
        Compare
      </button>
    {/if}
    {#if question.backupFailed}
      <button
        type="button"
        class="tandem-banner__cta"
        data-testid="external-conflict-reload-anyway-btn"
        onclick={() => question.resolve("reload", true)}
        disabled={question.busy}
      >
        {pending === "reload-anyway"
          ? "Reloading…"
          : "Reload anyway (your unsaved edits will be lost)"}
      </button>
    {/if}
  </div>
{/if}
