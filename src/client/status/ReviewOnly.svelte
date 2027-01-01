<script lang="ts">
import { API_DOCUMENT_MAKE_EDITABLE } from "../../shared/api-paths";
import { handFocusToEditor } from "../editor/focus-handover";
import type { DocListEntry } from "../types";
import { API_BASE } from "../utils/fileUpload";

/** The "Review Only" pill and, where the server says there is a way, the button that lifts it (#1590). */
let { doc }: { doc: Pick<DocListEntry, "id" | "editable"> } = $props();

let busy = $state(false);
let failure = $state<{ id: string; message: string } | null>(null);

async function run() {
  if (busy) return;
  const id = doc.id;
  busy = true;
  failure = null;
  if (doc.editable === "in-place") handFocusToEditor(id); // This button goes.
  try {
    const res = await fetch(`${API_BASE}${API_DOCUMENT_MAKE_EDITABLE}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentId: id }),
    });
    if (res.ok) return; // The document list brings the change; a toast says what happened.
    const body = (await res.json().catch(() => null)) as { message?: string } | null;
    handFocusToEditor(null);
    failure = { id, message: body?.message ?? `Request failed (HTTP ${res.status}).` };
  } catch {
    handFocusToEditor(null);
    failure = { id, message: "Could not reach the server." };
  } finally {
    busy = false;
  }
}
</script>

<span class="status-warning-pill console-cell console-cell--warning">Review Only</span>
{#if doc.editable}
  <button
    type="button"
    class="console-cell console-cell--key"
    data-testid="make-editable-btn"
    aria-disabled={busy}
    title={doc.editable === "copy"
      ? "Opens an editable copy in a new scratchpad. This document stays as it is."
      : "Lets you and your AI change this file."}
    onclick={run}
  >
    {doc.editable === "copy" ? "Edit a copy" : "Make editable"}
  </button>
{/if}
<span role="alert" class="failure">{failure?.id === doc.id ? failure.message : ""}</span>

<style>
  /* Restated from StatusBar, whose scoped rule can't reach this markup. Keep the two in step. */
  .status-warning-pill {
    padding: 1px 8px;
    font-size: var(--tandem-text-2xs);
    font-weight: 600;
    color: var(--tandem-warning-fg-strong);
    background: var(--tandem-warning-bg);
    border-radius: var(--tandem-r-pill);
    border: 1px solid var(--tandem-warning-border);
    white-space: nowrap;
  }
  button {
    /* WCAG 2.2 SC 2.5.8 */
    min-height: 24px;
    padding: 1px 8px;
    font: inherit;
    font-size: var(--tandem-text-2xs);
    font-weight: 600;
    color: var(--tandem-fg);
    background: var(--tandem-surface);
    border: 1px solid var(--tandem-border-strong);
    border-radius: var(--tandem-r-pill);
    cursor: pointer;
    white-space: nowrap;
  }
  button:hover {
    border-color: var(--tandem-accent);
  }
  button:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }
  .failure {
    color: var(--tandem-error-fg-strong);
  }
  @media (forced-colors: active) {
    .status-warning-pill {
      border: 1px solid CanvasText;
    }
  }
</style>
