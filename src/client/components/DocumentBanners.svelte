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
 * The banners at the top of the open document. They live in the editor's
 * scroller and, while a `.pmd`'s pages cover that (which makes it inert), in the
 * pages' own. A banner added to the editor's scroller directly would be out of
 * reach there, so add it here (`tests/client/document-banners.test.ts`).
 *
 * One mounted copy, whose box moves between the two, so an answer in flight, a
 * half-typed name or an error text goes with it. Both wrappers are `display:
 * contents`: a box of their own would leave the sticky banners no way to travel.
 */
interface Props {
  tab: OpenTab | null | undefined;
  /** The pages' scroller while it lies over the text. */
  over: HTMLElement | null;
  inSourceView: boolean;
  readOnly: boolean;
  docModals: Pick<ReturnType<typeof createDocumentModals>, "openCompare" | "openVersionHistory">;
  aiReadiness: Pick<AiReadiness, "deliveryStalledMs" | "deliveryKeyed">;
}

const { tab, over, inSourceView, readOnly, docModals, aiReadiness }: Props = $props();

let home = $state<HTMLElement>();
let box = $state<HTMLElement>();

/** A move takes the focus away and starts the slide-in again, as if the banners were new. */
function move(moved: HTMLElement, place: (moved: HTMLElement) => void): void {
  const focused = moved.contains(document.activeElement)
    ? (document.activeElement as HTMLElement)
    : null;
  for (const banner of moved.querySelectorAll<HTMLElement>(".tandem-banner")) {
    banner.style.animation = "none";
  }
  place(moved);
  focused?.focus({ preventScroll: true });
}

$effect(() => {
  if (!over || !home || !box) return;
  const [to, from, moved] = [over, home, box];
  move(moved, (box) => to.prepend(box));
  // An answered banner goes, and takes the focus with it: keep it in the pages,
  // where Escape and the arrow keys still work.
  let last: Node | null = null;
  const remember = (e: FocusEvent) => {
    last = e.target as Node;
  };
  // Gone to something else: a removal has nowhere it goes to.
  const forget = (e: FocusEvent) => {
    if (e.relatedTarget && !moved.contains(e.relatedTarget as Node)) last = null;
  };
  const gone = new MutationObserver(() => {
    if (!last || last.isConnected) return;
    last = null;
    if (document.activeElement === document.body) to.focus({ preventScroll: true });
  });
  moved.addEventListener("focusin", remember);
  moved.addEventListener("focusout", forget);
  gone.observe(moved, { childList: true, subtree: true });
  return () => {
    moved.removeEventListener("focusin", remember);
    moved.removeEventListener("focusout", forget);
    gone.disconnect();
    move(moved, (box) => from.append(box));
  };
});
</script>

<div class="contents" bind:this={home}>
  <div class="contents" bind:this={box}>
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
         the banner (with an unapplied draft kept for later, `"keep-draft"`), and
         the source-view commit route refuses while a conflict is pending. -->
    <!-- One sticky box for the banners that stay in view: stuck one by one they
         would lie over each other's buttons. -->
    <div class="tandem-sticky-banners">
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
        {/key}
      {/if}
    </div>
    <!-- ADR-057 PR 2: Claude kept this document's unsaved edits. Per-tab remount
         like the banners above. Shown in source view too: its Version history
         button leads to a restore, which `openVersionHistory` refuses there. -->
    {#if tab}
      {#key tab.id}
        <PmdCommentsBanner ydoc={tab.ydoc} documentId={tab.id} fileName={tab.fileName} />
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
  </div>
</div>

<style>
  .contents {
    display: contents;
  }

  .tandem-sticky-banners {
    position: sticky;
    top: 0;
    z-index: var(--tandem-z-sticky);
  }
</style>
