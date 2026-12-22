<script lang="ts">
import type { Editor as TiptapEditor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { onDestroy, tick, untrack } from "svelte";
import * as Y from "yjs";
import {
  blockAt,
  fetchPmdPage,
  fetchPmdPages,
  kindsMatch,
  type PmdPageHits,
  type PmdPages,
  type PmdPagesRefusal,
  pagesNotices,
  pathPosition,
  REFUSAL_TEXT,
} from "../utils/pmd-pages.js";
import {
  pmdPagesMode,
  setPmdPagesBeside,
  setPmdPagesMode,
} from "../utils/pmd-pages-mode.svelte.js";

/**
 * The Pages view of an open `.pmd` (pmd-render page-layout plan): the file
 * with the unsaved edits merged in, laid out into real pages by the server's
 * layout engine. In a column at least `BESIDE_WIDTH` wide the pages show
 * beside the text; in a narrower one they cover it, and the editor stays
 * mounted underneath (`inert`, so the keyboard cannot reach it), so switching
 * back to Text keeps the caret, the scroll and the undo history.
 *
 * Pages follow edits: a change to the document lays it out again after a
 * pause (`DEBOUNCE_MS`, or `SLOW_DEBOUNCE_MS` once a layout takes longer than
 * `SLOW_MS`), and until it arrives the pages drawn so far stay up, dimmed.
 * Each page is fetched as checked SVG when it nears the view and shown through
 * an `<img>` from a blob URL, which runs no script and loads nothing. A click
 * on a page puts the caret at the start of the block under it.
 */
let { documentId, ydoc, editor }: { documentId: string; ydoc: Y.Doc; editor: TiptapEditor | null } =
  $props();

const BESIDE_WIDTH = 1100;
const DEBOUNCE_MS = 400;
const SLOW_DEBOUNCE_MS = 2000;
const SLOW_MS = 1000;
/** Tries while the server has not yet received the editor's latest changes. */
const MAX_BEHIND = 20;

const mode = $derived(pmdPagesMode(documentId));

let host = $state<HTMLDivElement | null>(null);
let scroller = $state<HTMLDivElement | null>(null);
let pages = $state<PmdPages | null>(null);
let refusal = $state<PmdPagesRefusal | null>(null);
let loading = $state(false);
let beside = $state(false);
let slow = $state(false);
/** Edits made since the pages shown were laid out. */
let stale = $state(false);
/** Each page drawn so far, and the layout it was drawn from (an older one stays up until replaced). */
let drawn = $state<Record<number, { url: string; key: string; hits: PmdPageHits | null }>>({});
const asked = new Set<number>();
const visible = new Set<number>();
let generation = 0;
let changes = 0;
let behindTries = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
let observer: IntersectionObserver | null = null;

function forgetDrawn(from = 0): void {
  const keep: typeof drawn = {};
  for (const [n, d] of Object.entries(drawn)) {
    if (Number(n) < from) keep[Number(n)] = d;
    else URL.revokeObjectURL(d.url);
  }
  drawn = keep;
}

async function load(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  const mine = ++generation;
  const since = changes;
  const started = performance.now();
  loading = pages === null;
  const answer = await fetchPmdPages(documentId, Y.encodeStateVector(ydoc));
  if (mine !== generation) return;
  if (answer.ok && "behind" in answer) {
    if (++behindTries <= MAX_BEHIND) timer = setTimeout(() => void load(), 250);
    return;
  }
  behindTries = 0;
  loading = false;
  slow = performance.now() - started > SLOW_MS;
  if (!answer.ok) {
    forgetDrawn();
    asked.clear();
    pages = null;
    refusal = answer.refusal;
    return;
  }
  refusal = null;
  const changed = pages?.key !== answer.pages.key;
  pages = answer.pages;
  stale = changes !== since;
  if (changed) {
    forgetDrawn(answer.pages.pages);
    asked.clear();
    for (const n of visible) void draw(n);
  }
  if (stale) schedule();
}

function schedule(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void load(), slow ? SLOW_DEBOUNCE_MS : DEBOUNCE_MS);
}

async function draw(n: number): Promise<void> {
  if (!pages || n >= pages.pages || asked.has(n)) return;
  asked.add(n);
  const key = pages.key;
  const page = await fetchPmdPage(documentId, key, n);
  if (page === "stale") {
    if (pages?.key === key) void load();
    return;
  }
  if (page === null) {
    asked.delete(n);
    return;
  }
  if (pages?.key !== key) {
    URL.revokeObjectURL(page.url);
    return;
  }
  const was = drawn[n];
  if (was) URL.revokeObjectURL(was.url);
  drawn = { ...drawn, [n]: { url: page.url, key, hits: page.hits } };
}

function setMode(next: "text" | "pages"): void {
  setPmdPagesMode(documentId, next);
}

// Laid out again each time Pages open, and when the window comes back to
// the front (the file may have been saved meanwhile); an unchanged document
// answers the same key, so drawn pages are kept.
$effect(() => {
  if (mode !== "pages") return;
  // Untracked: load() reads `pages` before its first await, and each answer
  // sets it, so a tracked call would ask again forever.
  untrack(() => void load());
  const again = () => {
    if (document.visibilityState === "visible") void load();
  };
  window.addEventListener("focus", again);
  document.addEventListener("visibilitychange", again);
  return () => {
    window.removeEventListener("focus", again);
    document.removeEventListener("visibilitychange", again);
    if (timer) clearTimeout(timer);
    timer = null;
  };
});

// Edits lay the pages out again after a pause.
$effect(() => {
  if (mode !== "pages") return;
  const fragment = ydoc.getXmlFragment("default");
  const onChange = () => {
    changes++;
    stale = true;
    schedule();
  };
  fragment.observeDeep(onChange);
  return () => fragment.unobserveDeep(onChange);
});

// Beside the text in a wide column, over it in a narrow one. Narrowing while
// the pages are beside goes back to Text rather than covering the editor.
$effect(() => {
  const column = host?.parentElement;
  if (!column) return;
  const resize = new ResizeObserver(() => {
    const wide = column.clientWidth >= BESIDE_WIDTH;
    if (beside && !wide && pmdPagesMode(documentId) === "pages") setMode("text");
    beside = wide;
  });
  resize.observe(column);
  return () => resize.disconnect();
});

$effect(() => {
  setPmdPagesBeside(documentId, beside);
});

// The editor underneath must not take the keyboard while Pages cover it.
$effect(() => {
  const scroll = host?.parentElement?.querySelector<HTMLElement>(
    '[data-testid="editor-scroll-container"]',
  );
  if (!scroll) return;
  scroll.inert = mode === "pages" && !beside;
  return () => {
    scroll.inert = false;
  };
});

$effect(() => {
  if (!scroller) return;
  observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const n = Number((e.target as HTMLElement).dataset.page);
        if (e.isIntersecting) {
          visible.add(n);
          void draw(n);
        } else visible.delete(n);
      }
    },
    { root: scroller, rootMargin: "100% 0px" },
  );
  for (const page of scroller.querySelectorAll<HTMLElement>(".pmd-page")) observer.observe(page);
  return () => {
    observer?.disconnect();
    observer = null;
    visible.clear();
  };
});

function watch(node: HTMLElement) {
  observer?.observe(node);
  return { destroy: () => observer?.unobserve(node) };
}

onDestroy(() => {
  generation++;
  if (timer) clearTimeout(timer);
  forgetDrawn();
  setPmdPagesBeside(documentId, false);
});

/** Put the caret at the start of the block under a click on page `n`. */
async function onPageClick(e: MouseEvent, n: number): Promise<void> {
  const page = drawn[n];
  if (!editor || !pages?.hits || !page?.hits || page.key !== pages.key) return;
  if (!kindsMatch(editor.state.doc, pages.kinds)) return;
  const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return;
  const x = ((e.clientX - box.left) * pages.width * 1000) / box.width;
  const y = ((e.clientY - box.top) * pages.height * 1000) / box.height;
  const path = blockAt(page.hits, x, y);
  if (!path) return;
  if (!beside) {
    setMode("text");
    await tick();
  }
  const { state, view } = editor;
  const pos = Math.min(pathPosition(state.doc, path), state.doc.content.size);
  const caret = TextSelection.near(state.doc.resolve(pos));
  view.dispatch(state.tr.setSelection(caret).scrollIntoView()); // selection-ok: collapsed caret, user click
  view.focus();
}

const notices = $derived(pages ? pagesNotices(pages) : []);
/** Points to CSS px: a page is shown at its printed size, or narrower to fit. */
const pageWidth = $derived(pages ? `min(100%, ${(pages.width * 96) / 72}px)` : "100%");
const note = $derived(
  !pages || !pages.live
    ? "Pages show the file as last saved."
    : pages.unmerged
      ? "Pages show the file as last saved: your edits can't be laid out until they can be saved."
      : slow
        ? "Pages include your unsaved edits, and catch up when you pause."
        : "Pages include your unsaved edits.",
);

async function onKeydown(e: KeyboardEvent): Promise<void> {
  if (e.key !== "Escape") return;
  e.preventDefault();
  const covering = !beside;
  setMode("text");
  // Back in the text, where the keyboard was before Pages covered it.
  if (covering) {
    await tick();
    editor?.view.focus();
  }
}
</script>

<div class="pmd-pages-host" bind:this={host}>
  <div class="pmd-view-switch" class:beside role="group" aria-label="View">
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
      title={beside ? "See the pages beside the text" : "See the pages"}
      onclick={() => setMode("pages")}>Pages</button
    >
  </div>

  {#if mode === "pages"}
    <!-- A scroll region the keyboard can scroll, where Escape goes back to Text. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      class="pmd-pages"
      class:beside
      data-testid="pmd-pages-view"
      role="region"
      aria-label="Pages"
      tabindex="0"
      bind:this={scroller}
      onkeydown={(e) => void onKeydown(e)}
    >
      <p class="pmd-pages-note">{note}</p>
      {#if refusal}
        <p class="pmd-pages-notice" role="status">{REFUSAL_TEXT[refusal]}</p>
      {:else if loading}
        <p class="pmd-pages-note" role="status">Laying out pages…</p>
      {/if}
      {#each notices as notice (notice)}
        <p class="pmd-pages-notice" role="status">{notice}</p>
      {/each}
      {#if pages}
        {#each { length: pages.pages } as _, n (n)}
          <!-- A pointer shortcut only: the keyboard reaches the same text through the Text view. -->
          <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
          <div
            class="pmd-page"
            class:behind={stale || (drawn[n] && drawn[n].key !== pages.key)}
            class:clickable={pages.hits}
            data-page={n}
            style:width={pageWidth}
            style:aspect-ratio={`${pages.width} / ${pages.height}`}
            onclick={(e) => void onPageClick(e, n)}
            use:watch
          >
            {#if drawn[n]}
              <img
                data-testid="pmd-page"
                src={drawn[n].url}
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

  .pmd-view-switch.beside {
    /* Under the text half, clear of the pages. */
    left: 25%;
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

  .pmd-pages.beside {
    /* A flex sibling after the editor in the column's row, sharing its width. */
    position: relative;
    inset: auto;
    z-index: auto;
    order: 1;
    flex: 1 1 0;
    min-width: 0;
    border-left: 1px solid var(--tandem-border);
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

  .pmd-page.behind {
    opacity: 0.6;
  }

  .pmd-page.clickable {
    cursor: text;
  }

  .pmd-page img {
    display: block;
    width: 100%;
    height: 100%;
    user-select: none;
  }
</style>
