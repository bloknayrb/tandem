<script lang="ts">
import type { Editor as TiptapEditor } from "@tiptap/core";
import type { PmdPages } from "../utils/pmd-pages.js";
import { pagesProblem, problemPlace } from "../utils/pmd-pages-problem.js";

/**
 * Why an open `.pmd` has no pages, where the cause is in the text, and a
 * button that goes there. The place is worked out once per layout answer, and
 * only while it is `sure` (no edit since, and an answer since the pages were
 * last opened) is it shown: the space stays, so typing beside it moves nothing.
 */
let {
  pages,
  editor,
  sure,
  onGo,
}: {
  pages: PmdPages;
  editor: TiptapEditor | null;
  sure: boolean;
  onGo: () => void;
} = $props();

const problem = $derived(pagesProblem(pages));
const place = $derived(
  editor && !editor.isDestroyed ? problemPlace(editor.state.doc, pages) : null,
);
</script>

{#if problem}
  <div class="pmd-problem" data-testid="pmd-pages-problem">
    <!-- Only the reason is announced: the quoted text changes as the user types around it. -->
    <p role="status">{problem.sentence}</p>
    {#if place}
      <div class="where" class:unsure={!sure}>
        <span>{place.words}</span>
        <button type="button" data-testid="pmd-pages-problem-go" onclick={onGo}>Show me</button>
      </div>
    {/if}
  </div>
{/if}

<style>
  .pmd-problem {
    max-width: 640px;
    padding: var(--tandem-space-2) var(--tandem-space-3);
    border: 1px solid var(--tandem-warning-border);
    border-radius: var(--tandem-r-3);
    background: var(--tandem-warning-bg);
    color: var(--tandem-warning-fg-strong);
    font-size: 13px;
  }

  p {
    margin: 0;
  }

  .where {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--tandem-space-2);
    margin-top: var(--tandem-space-2);
  }

  .where.unsure {
    visibility: hidden;
  }

  button {
    min-height: 24px;
    padding: 0 var(--tandem-space-3);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-3);
    background: var(--tandem-surface);
    color: var(--tandem-fg);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }

  button:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }
</style>
