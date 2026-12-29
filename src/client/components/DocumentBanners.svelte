<script lang="ts">
import type { AiReadiness } from "../hooks/useAiReadiness.svelte.js";
import type { createDocumentModals } from "../hooks/useDocumentModals.svelte.js";
import type { OpenTab } from "../types";
import ExternalConflictBanner from "./ExternalConflictBanner.svelte";
import KeptEditsBanner from "./KeptEditsBanner.svelte";
import PmdCommentsBanner from "./PmdCommentsBanner.svelte";
import ReadOnlyFileBanner from "./ReadOnlyFileBanner.svelte";
import WakeStallBanner from "./WakeStallBanner.svelte";

/**
 * The banners at the top of the open document. App mounts them in the editor's
 * scroller or, while a `.pmd`'s pages cover that (which makes it inert), in the
 * pages' own scroller; never in both. A banner added to the editor's scroller
 * directly would be out of reach there, so add it here
 * (`tests/client/document-banners.test.ts`).
 *
 * Moving between the two remounts them, like a tab switch: what the server or
 * the document holds comes back, a half-typed name or an error text does not.
 */
interface Props {
  tab: OpenTab | null | undefined;
  inSourceView: boolean;
  readOnly: boolean;
  docModals: Pick<ReturnType<typeof createDocumentModals>, "openCompare" | "openVersionHistory">;
  aiReadiness: Pick<AiReadiness, "deliveryStalledMs" | "deliveryKeyed">;
}

const { tab, inSourceView, readOnly, docModals, aiReadiness }: Props = $props();
</script>

<!-- Every format (#1238): an external change while the
     document holds unsaved edits raises the same keep-vs-reload choice
     whatever the format, so this banner must be mountable for all of them.
     It renders nothing unless the server has flagged a conflict.

     `{#key tab.id}` for the same reason SourceView has one: this is a
     SINGLE instance whose ydoc prop would otherwise swap on every tab
     switch, and `resolve()` writes `error`/`pending` AFTER an await — so an
     in-flight resolve for tab A would land its failure text on tab B's
     banner and re-enable B's buttons mid-request. Remounting per tab makes
     that structurally impossible. (`resolve()` also pins its own document,
     so the component is correct standalone; this is the outer guard.)

     NOT in source view: the raw-markdown textarea is served from a
     `documentId`-keyed fetch that never re-runs when the server replaces
     the Y.Doc, so "Reload from file" would appear to work and then be
     silently undone by the next commit posting the stale draft. Leaving the
     conflict unsurfaced there is not a dead end — exiting source view shows
     the banner, and the source-view commit route refuses while a conflict
     is pending, surfacing the reason inline. -->
{#if tab && !inSourceView}
  {#key tab.id}
    <ExternalConflictBanner
      ydoc={tab.ydoc}
      documentId={tab.id}
      fileName={tab.fileName}
      format={tab.format}
      source={tab.source}
      {readOnly}
      onCompare={docModals.openCompare}
    />
  {/key}
{/if}
<!-- #2273. Per-tab remount for the same in-flight reason as the conflict
     banner above. Shown in source view too: neither reloads content, and a
     source-view commit is itself a save that can raise them. -->
{#if tab}
  {@const { ydoc, id: documentId, fileName } = tab}
  {#key documentId}
    <ReadOnlyFileBanner {ydoc} {documentId} {fileName} />
    <PmdCommentsBanner {ydoc} {documentId} {fileName} />
  {/key}
{/if}
<!-- ADR-057 PR 2: Claude kept this document's unsaved edits. Per-tab remount
     like the banners above. Shown in source view too: its Version history
     button leads to a restore, which `openVersionHistory` refuses there. -->
{#if tab}
  {#key tab.id}
    <KeptEditsBanner
      documentId={tab.id}
      fileName={tab.fileName}
      onOpenHistory={docModals.openVersionHistory}
    />
  {/key}
{/if}
<!-- D-5: a projection, not an event. Document-independent (`/health`
     reports one aggregate: flag off one process-global round, flag on the
     oldest of the rounds keyed by document and by message), so it sits
     outside the per-tab guards above. -->
<WakeStallBanner
  stalledMs={aiReadiness.deliveryStalledMs}
  keyed={aiReadiness.deliveryKeyed}
/>
