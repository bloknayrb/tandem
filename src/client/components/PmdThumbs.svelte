<script lang="ts">
import type { Editor as TiptapEditor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import type * as Y from "yjs";
import type { HeadingEntry } from "../utils/headings";
import { pagesNotices, REFUSAL_TEXT } from "../utils/pmd-pages.js";
import { pmdPagesMode } from "../utils/pmd-pages-mode.svelte.js";
import { attachPmdPages, type PmdPagesSession } from "../utils/pmd-pages-session.svelte.js";
import { caretFor, firstHeadings, pageAt, pageSpans } from "../utils/pmd-thumbs.js";

/**
 * The left rail's Pages tab for an open `.pmd` (pmd-render pages-tab plan,
 * item 4): the laid-out pages as thumbnails, as many across as the rail's
 * width holds. Pressing one goes to that page: in the Pages view it scrolls
 * there, in the text the caret moves to the page's first block. The page at
 * the top of whichever view is showing is marked current. Past
 * `THUMB_LIMIT` pages the thumbnails give way to a list of page numbers and
 * each page's first heading.
 *
 * It shares the Pages view's `PmdPagesSession`, so the two hold one layout
 * and one copy of each page, and it asks for the layout only while `active`
 * (the tab is open and the rail shown).
 */
let {
  documentId,
  ydoc,
  editor,
  headings,
  active,
  inSourceView,
}: {
  documentId: string;
  ydoc: Y.Doc;
  editor: TiptapEditor | null;
  headings: HeadingEntry[];
  active: boolean;
  inSourceView: boolean;
} = $props();

const THUMB_LIMIT = 300;

let attached = $state<{ session: PmdPagesSession; viewer: symbol } | null>(null);
let grid = $state<HTMLDivElement | null>(null);
/** The page button last focused; `tabStop` keeps it inside the page count. */
let focusIndex = $state(0);
/** The text view's current page, measured on scroll. */
let textTop = $state(0);
/** The page last pressed, marked current until the user scrolls. */
let pinned = $state<number | null>(null);
let pinnedUntil = 0;
let observer: IntersectionObserver | null = null;

const session = $derived(attached?.session ?? null);
const pages = $derived(session?.pages ?? null);
const drawn = $derived(session?.drawn ?? {});
const mode = $derived(pmdPagesMode(documentId));
const count = $derived(pages?.pages ?? 0);
const asList = $derived(count > THUMB_LIMIT);
/** The one button Tab reaches, even after the page count shrinks under it. */
const tabStop = $derived(Math.max(0, Math.min(focusIndex, count - 1)));

$effect(() => {
  const a = attachPmdPages(documentId, ydoc);
  attached = a;
  return () => a.session.detach(a.viewer);
});

$effect(() => {
  const a = attached;
  if (!a || !active) return;
  a.session.need(a.viewer, "slow");
  return () => a.session.need(a.viewer, null);
});

/** Each page's span in the text, while the layout matches the editor's blocks. */
function spans() {
  if (!editor || !pages || session?.stale) return null;
  return pageSpans(editor.state.doc, pages);
}

const headingRows = $derived.by(() => {
  if (!asList || !pages || !editor) return [];
  const s = pageSpans(editor.state.doc, pages);
  return s ? firstHeadings(s, headings) : [];
});

const current = $derived(pinned ?? (mode === "pages" ? (session?.viewTop ?? 0) : textTop));

// The text view's current page: the page holding the block at its top.
$effect(() => {
  if (!active || !editor || mode === "pages") return;
  const ed = editor;
  // Measured again whenever a new layout arrives, not only on scroll.
  void pages;
  void session?.stale;
  const scroll = document.querySelector<HTMLElement>('[data-testid="editor-scroll-container"]');
  if (!scroll) return;
  let frame = 0;
  const measure = () => {
    frame = 0;
    if (performance.now() > pinnedUntil) pinned = null;
    const s = spans();
    if (!s) return; // An edit not laid out yet: the last answer holds.
    const box = scroll.getBoundingClientRect();
    const at = ed.view.posAtCoords({ left: box.left + box.width / 2, top: box.top + 8 });
    if (at) textTop = pageAt(s, at.pos);
  };
  const onScroll = () => {
    if (!frame) frame = requestAnimationFrame(measure);
  };
  scroll.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", onScroll);
  onScroll();
  return () => {
    if (frame) cancelAnimationFrame(frame);
    scroll.removeEventListener("scroll", onScroll);
    window.removeEventListener("resize", onScroll);
  };
});

// In the Pages view a scroll there unpins the pressed page.
$effect(() => {
  void session?.viewTop;
  if (mode === "pages" && performance.now() > pinnedUntil) pinned = null;
});

$effect(() => {
  const a = attached;
  if (!grid || !a || asList) return;
  observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        a.session.setVisible(
          a.viewer,
          Number((e.target as HTMLElement).dataset.page),
          e.isIntersecting,
        );
      }
    },
    { root: grid, rootMargin: "100% 0px" },
  );
  for (const el of grid.querySelectorAll<HTMLElement>(".pmd-thumb")) observer.observe(el);
  return () => {
    observer?.disconnect();
    observer = null;
    a.session.clearVisible(a.viewer);
  };
});

function watch(node: HTMLElement) {
  observer?.observe(node);
  return { destroy: () => observer?.unobserve(node) };
}

/** Go to page `n`, in whichever view is showing. */
function go(n: number): void {
  if (!session || inSourceView) return;
  if (mode === "pages") {
    mark(n);
    session.requestScroll(n);
    return;
  }
  const s = spans();
  const pos = s ? caretFor(s, n) : null;
  if (!editor || pos === null) return;
  mark(n);
  const { state, view } = editor;
  const at = Math.min(pos, state.doc.content.size);
  view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(at)))); // selection-ok: collapsed caret, user pressed a page
  const block = view.nodeDOM(Math.max(0, at - 1));
  const scroll = document.querySelector<HTMLElement>('[data-testid="editor-scroll-container"]');
  if (block instanceof HTMLElement && scroll) {
    scroll.scrollTop += block.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 16;
  }
  view.focus();
}

function mark(n: number): void {
  pinned = n;
  // The scroll this press causes must not unpin it.
  pinnedUntil = performance.now() + 500;
}

/** Columns the grid lays out now, for Up and Down. */
function columns(): number {
  if (!grid) return 1;
  const cols = getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length;
  return Math.max(1, cols);
}

function onKeydown(e: KeyboardEvent): void {
  const step: Record<string, number> = {
    ArrowLeft: -1,
    ArrowRight: 1,
    ArrowUp: asList ? -1 : -columns(),
    ArrowDown: asList ? 1 : columns(),
  };
  let next: number;
  if (e.key in step) next = tabStop + step[e.key];
  else if (e.key === "Home") next = 0;
  else if (e.key === "End") next = count - 1;
  else return;
  e.preventDefault();
  focusIndex = Math.max(0, Math.min(count - 1, next));
  grid?.querySelector<HTMLElement>(`[data-page="${focusIndex}"]`)?.focus();
}

const label = (n: number) => pages?.labels[n] ?? String(n + 1);
const disabled = $derived(inSourceView);
</script>

<div class="pmd-thumbs" data-testid="pmd-thumbs">
  {#if session?.refusal}
    <p class="pmd-thumbs-note" role="status">{REFUSAL_TEXT[session.refusal]}</p>
  {:else if !pages}
    <p class="pmd-thumbs-note" role="status">Laying out pages…</p>
  {:else if count === 0}
    {#each pagesNotices(pages) as notice (notice)}
      <p class="pmd-thumbs-note" role="status">{notice}</p>
    {/each}
  {:else}
    <p class="pmd-thumbs-head">
      {count === 1 ? "1 page" : `${count} pages`}<span class="pmd-thumbs-at"
        >Page {label(Math.min(current, count - 1))} of {count}</span
      >
    </p>
    {#if disabled}
      <p class="pmd-thumbs-note">Switch back from the source view to go to a page.</p>
    {/if}
    <!-- Arrow keys move between the page buttons inside (roving tabindex). -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="pmd-thumbs-grid"
      class:list={asList}
      role="group"
      aria-label="Pages"
      bind:this={grid}
      onkeydown={onKeydown}
    >
      {#each { length: count } as _, n (n)}
        <button
          type="button"
          class={asList ? "pmd-thumb-row" : "pmd-thumb"}
          data-testid="pmd-thumb"
          data-page={n}
          tabindex={n === tabStop ? 0 : -1}
          aria-current={n === current ? "page" : undefined}
          aria-label={asList ? undefined : `Page ${label(n)}`}
          {disabled}
          onfocus={() => (focusIndex = n)}
          onclick={() => go(n)}
          use:watch
        >
          {#if asList}
            <span class="pmd-thumb-num">{label(n)}</span>
            <span class="pmd-thumb-heading">{headingRows[n] ?? ""}</span>
          {:else}
            <span class="pmd-thumb-paper" style:aspect-ratio={`${pages.width} / ${pages.height}`}>
              {#if drawn[n]}
                <img src={drawn[n].url} alt="" draggable="false" />
              {/if}
            </span>
            <span class="pmd-thumb-num">{label(n)}</span>
          {/if}
        </button>
      {/each}
    </div>
  {/if}
</div>

<style>
  .pmd-thumbs {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    padding-bottom: var(--tandem-status-clearance-total, 60px);
    font-family: var(--tandem-ui-font);
  }

  .pmd-thumbs-head {
    display: flex;
    justify-content: space-between;
    gap: var(--tandem-space-2);
    margin: 0;
    padding: 0 var(--tandem-space-3) var(--tandem-space-2);
    color: var(--tandem-fg-muted);
    font-size: 12px;
  }

  .pmd-thumbs-at {
    color: var(--tandem-fg-subtle);
  }

  .pmd-thumbs-note {
    margin: 0;
    padding: 0 var(--tandem-space-3) var(--tandem-space-2);
    color: var(--tandem-fg-muted);
    font-size: 12px;
  }

  .pmd-thumbs-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
    align-content: start;
    gap: var(--tandem-space-3);
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: var(--tandem-space-1) var(--tandem-space-3) var(--tandem-space-3);
  }

  .pmd-thumbs-grid.list {
    grid-template-columns: 1fr;
    gap: 0;
  }

  .pmd-thumb,
  .pmd-thumb-row {
    border: none;
    background: transparent;
    color: var(--tandem-fg-muted);
    font: inherit;
    cursor: pointer;
  }

  .pmd-thumb {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--tandem-space-1);
    padding: var(--tandem-space-1);
    border-radius: var(--tandem-r-3);
    font-size: 11px;
  }

  .pmd-thumb-paper {
    display: block;
    width: 100%;
    /* Paper is white whatever the theme: the file's own colours are drawn on it. */
    background: white;
    box-shadow: var(--tandem-page-shadow);
    outline: 2px solid transparent;
    outline-offset: 2px;
  }

  .pmd-thumb-paper img {
    display: block;
    width: 100%;
    height: 100%;
    user-select: none;
  }

  .pmd-thumb[aria-current="page"] .pmd-thumb-paper {
    outline-color: var(--tandem-accent);
  }

  .pmd-thumb[aria-current="page"],
  .pmd-thumb-row[aria-current="page"] {
    color: var(--tandem-fg);
    font-weight: 600;
  }

  .pmd-thumb-row {
    display: flex;
    gap: var(--tandem-space-3);
    padding: var(--tandem-space-1) var(--tandem-space-2);
    border-radius: var(--tandem-r-2);
    text-align: left;
    font-size: 12.5px;
  }

  .pmd-thumb-row[aria-current="page"] {
    background: var(--tandem-surface-sunk);
  }

  .pmd-thumb-num {
    flex: none;
    min-width: 2.5em;
  }

  .pmd-thumb-heading {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .pmd-thumb:focus-visible,
  .pmd-thumb-row:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }

  .pmd-thumb:disabled,
  .pmd-thumb-row:disabled {
    cursor: default;
    opacity: 0.6;
  }
</style>
