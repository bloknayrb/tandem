<script lang="ts">
import type { Editor as TiptapEditor } from "@tiptap/core";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import { untrack } from "svelte";
import type * as Y from "yjs";
import type { HeadingEntry } from "../utils/headings";
import { pagesNotices, REFUSAL_TEXT } from "../utils/pmd-pages.js";
import { pmdPagesMode } from "../utils/pmd-pages-mode.svelte.js";
import { pagesProblem } from "../utils/pmd-pages-problem.js";
import { attachPmdPages, type PmdPagesSession } from "../utils/pmd-pages-session.svelte.js";
import {
  blockPage,
  caretFor,
  firstHeadings,
  followBlock,
  type PageSpans,
  pageAt,
  pageSpans,
} from "../utils/pmd-thumbs.js";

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
/** How far under the visible top a pressed page's first block lands, in pixels. */
const TOP_GAP = 16;

let attached = $state<{ session: PmdPagesSession; viewer: symbol } | null>(null);
let grid = $state<HTMLDivElement | null>(null);
/** The page button last focused; `tabStop` keeps it inside the page count. */
let focusIndex = $state(0);
/** The text view's current page, measured on scroll. */
let textTop = $state(0);
/** The page last pressed, marked current until the user scrolls. */
let pinned = $state<number | null>(null);
/**
 * For a press in the text view: where the page's first block is now, and the
 * pages that block and the caret were on. Null for a press in the Pages view.
 */
let pressed: { at: number; page: number; caretPage: number } | null = null;
let pinnedUntil = 0;
let observer: IntersectionObserver | null = null;

const session = $derived(attached?.session ?? null);
const pages = $derived(session?.pages ?? null);
const drawn = $derived(session?.drawn ?? {});
const mode = $derived(pmdPagesMode(documentId));
/**
 * The last pages that could be laid out, while the text now can't be: to look
 * at, never to place anything in the text by. Not while editing on the page,
 * which ends on such an answer.
 */
const lastGood = $derived(mode === "edit" ? null : (session?.lastGood ?? null));
const shown = $derived(lastGood ?? pages);
const problem = $derived(pages ? pagesProblem(pages) : null);
/** Announced here only when the Pages view, which says the same, isn't showing. */
const reasonRole = $derived(mode === "pages" ? undefined : "status");
const count = $derived(shown?.pages ?? 0);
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
  if (!editor || !pages || lastGood || session?.stale || !session?.confirmed) return null;
  return pageSpans(editor.state.doc, pages);
}

const headingRows = $derived.by(() => {
  if (!asList || !pages || lastGood || !editor) return [];
  const s = pageSpans(editor.state.doc, pages);
  return s ? firstHeadings(s, headings) : [];
});

const current = $derived(pinned ?? (mode === "pages" ? (session?.viewTop ?? 0) : textTop));

// Keep the current page's thumbnail in view in the rail as the text scrolls.
$effect(() => {
  const n = current;
  if (!active || !grid) return;
  untrack(() => {
    const button = grid?.querySelector<HTMLElement>(`[data-page="${n}"]`);
    if (button) revealInRail(button);
  });
});

// Opening the tab, or a different view or editor, is a new place to look from.
$effect(() => {
  void active;
  void editor;
  void mode;
  pinned = null;
});

// The text view's current page: the page holding the block at its top.
$effect(() => {
  if (!active || !editor || mode === "pages") return;
  const ed = editor;
  // Measured again whenever a new layout arrives, not only on scroll.
  void pages;
  void session?.stale;
  void session?.confirmed;
  const scroll = document.querySelector<HTMLElement>('[data-testid="editor-scroll-container"]');
  if (!scroll) return;
  let frame = 0;
  const measure = () => {
    frame = 0;
    const s = spans();
    if (!s) {
      // An edit not laid out yet: the last answer holds, unless its page is gone.
      if (pinned !== null && pinned >= count) pinned = null;
      return;
    }
    if (pinned !== null && !stillPressed(s)) pinned = null;
    // At either end of the scroll the answer is the first or last page,
    // whatever margin lies under the measuring point.
    if (scroll.scrollTop <= 1) {
      textTop = pageAt(s, 0);
      return;
    }
    if (scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 1) {
      textTop = s.starts.length - 1;
      return;
    }
    // Just below whatever covers the scroller's top, in the text's column, and
    // inside the first block of a page just pressed, not in the gap over it.
    const text = ed.view.dom.getBoundingClientRect();
    const at = ed.view.posAtCoords({
      left: text.left + text.width / 2,
      top: Math.max(visibleTop(scroll), text.top) + TOP_GAP + 4,
    });
    if (at) textTop = pageAt(s, at.pos);
  };
  const queue = () => {
    if (!frame) frame = requestAnimationFrame(measure);
  };
  const onScroll = () => {
    unpin();
    queue();
  };
  const onTransaction = ({ transaction }: { transaction: Transaction }) => {
    if (pinned === null || !pressed) return;
    if (transaction.docChanged) {
      pressed.at = followBlock(transaction.before, transaction.doc, pressed.at);
    } else if (transaction.selectionSet) {
      queue(); // The caret may have left the pressed page.
    }
  };
  ed.on("transaction", onTransaction);
  scroll.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", onScroll);
  queue();
  return () => {
    if (frame) cancelAnimationFrame(frame);
    ed.off("transaction", onTransaction);
    scroll.removeEventListener("scroll", onScroll);
    window.removeEventListener("resize", onScroll);
  };
});

// In the Pages view a scroll there unpins the pressed page.
$effect(() => {
  void session?.viewTop;
  if (mode === "pages") unpin();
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

/**
 * Whether the pressed page is still the one to mark in the text: it exists, its
 * first block is still on it, and the caret hasn't left it. A new layout alone
 * changes none of these.
 */
function stillPressed(s: PageSpans): boolean {
  if (!editor || !pressed || pinned === null || pinned >= s.starts.length) return false;
  const { doc, selection } = editor.state;
  return (
    blockPage(s, doc, pressed.at) === pressed.page &&
    blockPage(s, doc, selection.head) === pressed.caretPage
  );
}

/** Go to page `n`, in whichever view is showing. */
function go(n: number): void {
  if (!session || inSourceView || unplaced) return;
  if (mode === "pages") {
    mark(n);
    pressed = null;
    session.requestScroll(n);
    return;
  }
  const s = spans();
  const pos = s ? caretFor(s, n) : null;
  if (!editor || !s || pos === null) return;
  mark(n);
  const { state, view } = editor;
  const at = Math.min(pos, state.doc.content.size);
  view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(at)))); // selection-ok: collapsed caret, user pressed a page
  const { doc, selection } = editor.state;
  pressed = {
    at: pos,
    page: blockPage(s, doc, pos),
    caretPage: blockPage(s, doc, selection.head),
  };
  const block = view.nodeDOM(Math.max(0, at - 1));
  const scroll = document.querySelector<HTMLElement>('[data-testid="editor-scroll-container"]');
  if (block instanceof HTMLElement && scroll) {
    scroll.scrollTop += block.getBoundingClientRect().top - visibleTop(scroll) - TOP_GAP;
  }
  view.focus();
}

/**
 * The top of the scroller's visible part: the formatting bar floats over its
 * top edge, so text scrolled to the scroller's top would sit under the bar.
 */
function visibleTop(scroll: HTMLElement): number {
  const top = scroll.getBoundingClientRect().top;
  const bar = document.querySelector<HTMLElement>('[data-testid="formatting-bar"]');
  const box = bar?.getBoundingClientRect();
  return box && box.height > 0 && box.bottom > top ? box.bottom : top;
}

/**
 * Scroll the rail (the nearest scrolling ancestor) just enough to show
 * `el`. Not `scrollIntoView`, which also moves any clipped ancestor.
 */
function revealInRail(el: HTMLElement): void {
  let box = el.parentElement;
  while (box && !/(auto|scroll)/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
  if (!box) return;
  const outer = box.getBoundingClientRect();
  const inner = el.getBoundingClientRect();
  if (inner.top < outer.top) box.scrollTop -= outer.top - inner.top;
  else if (inner.bottom > outer.bottom) box.scrollTop += inner.bottom - outer.bottom;
}

function mark(n: number): void {
  pinned = n;
  // The scroll this press causes must not unpin it.
  pinnedUntil = performance.now() + 500;
}

function unpin(): void {
  if (performance.now() > pinnedUntil) pinned = null;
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

const label = (n: number) => shown?.labels[n] ?? String(n + 1);
/** "Page 3 of 9", or "Page ii, 2 of 9" when the file numbers its pages otherwise. */
function position(n: number): string {
  const own = label(n);
  return own === String(n + 1) ? `Page ${own} of ${count}` : `Page ${own}, ${n + 1} of ${count}`;
}
const disabled = $derived(inSourceView);
/** In the text, an old page has no place to go to. Not `disabled`, which would drop the keyboard's focus. */
const unplaced = $derived(lastGood !== null && mode !== "pages");
</script>

<div class="pmd-thumbs" data-testid="pmd-thumbs">
  {#if session?.refusal && !pages}
    <p class="pmd-thumbs-note" role="status">{REFUSAL_TEXT[session.refusal]}</p>
  {:else if !pages}
    <p class="pmd-thumbs-note" role="status">Laying out pages…</p>
  {:else if count === 0}
    {#if problem}<p class="pmd-thumbs-note" role={reasonRole}>{problem.sentence}</p>{/if}
    {#each pagesNotices(pages) as notice (notice)}
      <p class="pmd-thumbs-note" role="status">{notice}</p>
    {/each}
  {:else}
    <p class="pmd-thumbs-head">
      {count === 1 ? "1 page" : `${count} pages`}<span class="pmd-thumbs-at"
        >{position(Math.min(current, count - 1))}</span
      >
    </p>
    {#if session?.refusal}
      <!-- Passing: the pages drawn so far stay while it is asked again. -->
      <p class="pmd-thumbs-note" role="status">{REFUSAL_TEXT[session.refusal]}</p>
    {/if}
    {#if lastGood && problem}
      <p class="pmd-thumbs-note" role={reasonRole}>{problem.sentence}</p>
      <p class="pmd-thumbs-note">
        {unplaced
          ? "These pages are from before the problem, so they can't be matched to the text."
          : "These pages are from before the problem."}
      </p>
    {/if}
    {#if disabled}
      <p class="pmd-thumbs-note">Switch back from the source view to go to a page.</p>
    {/if}
    <!-- Arrow keys move between the page buttons inside (roving tabindex). -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="pmd-thumbs-grid"
      class:list={asList}
      class:behind={lastGood !== null}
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
          aria-disabled={unplaced || undefined}
          onfocus={() => (focusIndex = n)}
          onclick={() => go(n)}
          use:watch
        >
          {#if asList}
            <span class="pmd-thumb-num">{label(n)}</span>
            <span class="pmd-thumb-heading">{headingRows[n] ?? ""}</span>
          {:else}
            <span class="pmd-thumb-paper" style:aspect-ratio={`${shown?.width ?? 1} / ${shown?.height ?? 1}`}>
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

  .pmd-thumbs-grid.behind .pmd-thumb-paper {
    opacity: 0.6;
  }

  .pmd-thumb[aria-disabled="true"],
  .pmd-thumb-row[aria-disabled="true"] {
    cursor: default;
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
