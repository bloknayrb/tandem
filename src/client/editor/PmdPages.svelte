<script lang="ts">
import { onDestroy } from "svelte";
import {
  fetchPmdPage,
  fetchPmdPages,
  type PmdPages,
  type PmdPagesRefusal,
  pagesNotices,
  REFUSAL_TEXT,
} from "../utils/pmd-pages.js";
import { pmdPagesMode, setPmdPagesMode } from "../utils/pmd-pages-mode.svelte.js";

/**
 * The Pages view of an open `.pmd` (pmd-render page-layout plan, PR 2):
 * the file as last saved, laid out into real pages by the server's layout
 * engine, over the editor column. The editor stays mounted underneath
 * (made `inert` while Pages show, so the keyboard cannot reach it), so
 * switching back to Text keeps the caret, the scroll and the undo history.
 *
 * Pages are drawn on demand: each is fetched as checked SVG when it nears
 * the view and shown through an `<img>` from a blob URL, which runs no
 * script and loads nothing.
 */
let { documentId }: { documentId: string } = $props();

const mode = $derived(pmdPagesMode(documentId));

let host = $state<HTMLDivElement | null>(null);
let scroller = $state<HTMLDivElement | null>(null);
let pages = $state<PmdPages | null>(null);
let refusal = $state<PmdPagesRefusal | null>(null);
let loading = $state(false);
let urls = $state<Record<number, string>>({});
const asked = new Set<number>();
let generation = 0;
let observer: IntersectionObserver | null = null;

function forgetUrls(): void {
  for (const url of Object.values(urls)) URL.revokeObjectURL(url);
  urls = {};
  asked.clear();
}

async function load(): Promise<void> {
  const mine = ++generation;
  loading = pages === null;
  const answer = await fetchPmdPages(documentId);
  if (mine !== generation) return;
  loading = false;
  if (!answer.ok) {
    forgetUrls();
    pages = null;
    refusal = answer.refusal;
    return;
  }
  refusal = null;
  if (pages?.key !== answer.pages.key) forgetUrls();
  pages = answer.pages;
}

async function draw(n: number): Promise<void> {
  if (!pages || asked.has(n)) return;
  asked.add(n);
  const key = pages.key;
  const url = await fetchPmdPage(documentId, key, n);
  if (url === "stale") {
    if (pages?.key === key) void load();
    return;
  }
  if (url === null) {
    asked.delete(n);
    return;
  }
  if (pages?.key !== key) {
    URL.revokeObjectURL(url);
    return;
  }
  urls = { ...urls, [n]: url };
}

function setMode(next: "text" | "pages"): void {
  setPmdPagesMode(documentId, next);
}

// Laid out again each time Pages open, and when the window comes back to
// the front (the file may have been saved meanwhile); an unchanged file
// answers the same key, so drawn pages are kept.
$effect(() => {
  if (mode !== "pages") return;
  void load();
  const again = () => {
    if (document.visibilityState === "visible") void load();
  };
  window.addEventListener("focus", again);
  document.addEventListener("visibilitychange", again);
  return () => {
    window.removeEventListener("focus", again);
    document.removeEventListener("visibilitychange", again);
  };
});

// The editor underneath must not take the keyboard while Pages cover it.
$effect(() => {
  const editor = host?.parentElement?.querySelector<HTMLElement>(
    '[data-testid="editor-scroll-container"]',
  );
  if (!editor) return;
  editor.inert = mode === "pages";
  return () => {
    editor.inert = false;
  };
});

$effect(() => {
  if (!scroller) return;
  observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) void draw(Number((e.target as HTMLElement).dataset.page));
      }
    },
    { root: scroller, rootMargin: "100% 0px" },
  );
  for (const page of scroller.querySelectorAll<HTMLElement>(".pmd-page")) observer.observe(page);
  return () => {
    observer?.disconnect();
    observer = null;
  };
});

function watch(node: HTMLElement) {
  observer?.observe(node);
  return { destroy: () => observer?.unobserve(node) };
}

onDestroy(() => {
  generation++;
  forgetUrls();
});

const notices = $derived(pages ? pagesNotices(pages) : []);
/** Points to CSS px: a page is shown at its printed size, or narrower to fit. */
const pageWidth = $derived(pages ? `min(100%, ${(pages.width * 96) / 72}px)` : "100%");

function onKeydown(e: KeyboardEvent): void {
  if (e.key === "Escape") {
    e.preventDefault();
    setMode("text");
  }
}
</script>

<div class="pmd-pages-host" bind:this={host}>
  <div class="pmd-view-switch" role="group" aria-label="View">
    <button
      type="button"
      data-testid="pmd-view-switch-text"
      aria-pressed={mode === "text"}
      onclick={() => setMode("text")}>Text</button
    >
    <button
      type="button"
      data-testid="pmd-view-switch-pages"
      aria-pressed={mode === "pages"}
      title="See the file's pages, as last saved"
      onclick={() => setMode("pages")}>Pages</button
    >
  </div>

  {#if mode === "pages"}
    <!-- A scroll region the keyboard can scroll, where Escape goes back to Text. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      class="pmd-pages"
      data-testid="pmd-pages-view"
      role="region"
      aria-label="Pages"
      tabindex="0"
      bind:this={scroller}
      onkeydown={onKeydown}
    >
      <p class="pmd-pages-note">Pages show the file as last saved.</p>
      {#if refusal}
        <p class="pmd-pages-notice" role="status">{REFUSAL_TEXT[refusal]}</p>
      {:else if loading}
        <p class="pmd-pages-note" role="status">Laying out pages…</p>
      {/if}
      {#each notices as notice (notice)}
        <p class="pmd-pages-notice" role="status">{notice}</p>
      {/each}
      {#if pages}
        {#each { length: pages.pages } as _, n (`${pages.key}:${n}`)}
          <div
            class="pmd-page"
            data-page={n}
            style:width={pageWidth}
            style:aspect-ratio={`${pages.width} / ${pages.height}`}
            use:watch
          >
            {#if urls[n]}
              <img
                data-testid="pmd-page"
                src={urls[n]}
                alt={`Page ${pages.labels[n] ?? n + 1}`}
                draggable="false"
              />
            {/if}
          </div>
        {/each}
      {/if}
    </div>
  {/if}
</div>

<style>
  .pmd-pages-host {
    display: contents;
  }

  .pmd-view-switch {
    /* Bottom centre of the column: the floating format bar holds the top, and
       the status pill the window's bottom-left corner, which a narrow column reaches. */
    position: absolute;
    bottom: 60px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 3;
    display: flex;
    gap: 2px;
    padding: 2px;
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-pill);
    background: var(--tandem-surface);
    box-shadow: var(--tandem-shadow-1);
    font: inherit;
    font-family: var(--tandem-ui-font);
  }

  .pmd-view-switch button {
    min-height: 24px;
    padding: 0 var(--tandem-space-3);
    border: none;
    border-radius: var(--tandem-r-pill);
    background: transparent;
    color: var(--tandem-fg-muted);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }

  .pmd-view-switch button[aria-pressed="true"] {
    background: var(--tandem-surface-sunk);
    box-shadow: var(--tandem-shadow-inset);
    color: var(--tandem-fg);
  }

  .pmd-view-switch button:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }

  .pmd-pages {
    position: absolute;
    inset: 0;
    z-index: 2;
    overflow: auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--tandem-space-5);
    padding: max(var(--tandem-space-7), 52px) var(--tandem-space-5) var(--tandem-space-7);
    background: var(--tandem-surface-sunk);
    font-family: var(--tandem-ui-font);
  }

  .pmd-pages:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: -2px;
  }

  .pmd-pages-note {
    margin: 0;
    color: var(--tandem-fg-muted);
    font-size: 12px;
  }

  .pmd-pages-notice {
    margin: 0;
    max-width: 640px;
    padding: var(--tandem-space-2) var(--tandem-space-3);
    border: 1px solid var(--tandem-warning-border);
    border-radius: var(--tandem-r-3);
    background: var(--tandem-warning-bg);
    color: var(--tandem-warning-fg-strong);
    font-size: 13px;
  }

  .pmd-page {
    flex: none;
    /* Pages are white paper whatever the theme: the file's own colours are drawn on it. */
    background: white;
    box-shadow: var(--tandem-page-shadow);
  }

  .pmd-page img {
    display: block;
    width: 100%;
    height: 100%;
    user-select: none;
  }
</style>
