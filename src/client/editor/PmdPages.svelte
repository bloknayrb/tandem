<script lang="ts">
import type { Editor as TiptapEditor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { onDestroy, tick } from "svelte";
import type * as Y from "yjs";
import { Y_MAP_DIRTY, Y_MAP_DOCUMENT_META } from "../../shared/constants.js";
import { commentsExportStem } from "../panels/comments-export.js";
import type { DocListEntry } from "../types.js";
import { windowEngine } from "../utils/pmd-faces.js";
import {
  blockAt,
  blockMap,
  type PmdPages,
  pagesNotices,
  pathPosition,
  REFUSAL_TEXT,
} from "../utils/pmd-pages.js";
import {
  type PmdViewMode,
  pmdPagesCover,
  pmdPagesMode,
  setPmdPagesBeside,
  setPmdPagesMode,
} from "../utils/pmd-pages-mode.svelte.js";
import { problemPlace } from "../utils/pmd-pages-problem.js";
import { attachPmdPages, type PmdPagesSession } from "../utils/pmd-pages-session.svelte.js";
import { exportPmdPdf, type PmdPdfOutcome, pdfOutcomeText } from "../utils/pmd-pdf.js";
import PmdPagesProblem from "./PmdPagesProblem.svelte";
import { MAX_EDIT_PAGES, offeredTo } from "./pmd-page-edit/apply-layout.js";
import {
  cssZoom,
  type EditEnd,
  editWhyNot,
  layoutTimeOffered,
  pageCountOffered,
  startPageEdit,
} from "./pmd-page-edit/mode.js";
import ScrollPill from "./ScrollPill.svelte";
import { DRAGGING_CLASS } from "./scroll-pill-controller.js";

/**
 * The Pages view of an open `.pmd` (pmd-render page-layout plan): the file
 * with the unsaved edits merged in, laid out into real pages by the server's
 * layout engine. In a column at least `BESIDE_WIDTH` wide the pages show
 * beside the text; in a narrower one they cover it, and the editor stays
 * mounted underneath (`inert`, so the keyboard cannot reach it), so switching
 * back to Text keeps the caret, the scroll and the undo history.
 *
 * The layout, its refresh after edits and the drawn pages live in a
 * `PmdPagesSession` shared with the left rail's Pages tab; this view asks for
 * them only while it is showing. Each page is fetched as checked SVG when it
 * nears the view and shown through an `<img>` from a blob URL, which runs no
 * script and loads nothing. A click on a page puts the caret at the start of
 * the block under it.
 */
let {
  documentId,
  ydoc,
  editor,
  tab,
  openPaths,
  overText = $bindable(null),
  scrollPill = false,
  reduceMotion = false,
}: {
  documentId: string;
  ydoc: Y.Doc;
  editor: TiptapEditor | null;
  /** The open tab, for the PDF's name and the file whose mark it takes. */
  tab?: Pick<DocListEntry, "fileName" | "filePath" | "source">;
  /** Every open document's path, read at export time: a PDF is never saved over one. */
  openPaths?: () => readonly string[];
  /** This view's scroller while it covers the text: the document's banners move into it. */
  overText?: HTMLElement | null;
  /** The slim scroll bar stands in for the browser's own (Settings, Scrolling). */
  scrollPill?: boolean;
  reduceMotion?: boolean;
} = $props();

// Export as PDF (pmd-render PDF export plan): only a file on this computer.
let exporting = $state(false);
let exportStatus = $state("");
const canExport = $derived(tab?.source === "file");

async function exportPdf() {
  if (exporting || !tab) return;
  exporting = true;
  exportStatus = "Making the PDF…";
  let outcome: PmdPdfOutcome;
  try {
    outcome = await exportPmdPdf({
      documentId,
      ydoc,
      stem: commentsExportStem(tab.fileName),
      filePath: tab.filePath,
      openPaths: openPaths?.() ?? [],
    });
  } catch {
    outcome = { kind: "failed", message: "Tandem couldn't make the PDF. Try again." };
  } finally {
    exporting = false;
  }
  exportStatus = pdfOutcomeText(outcome);
}

const BESIDE_WIDTH = 1100;

const mode = $derived(pmdPagesMode(documentId));
const covering = $derived(pmdPagesCover(documentId));

let host = $state<HTMLDivElement | null>(null);
let scroller = $state<HTMLDivElement | null>(null);
let beside = $state(false);
let attached = $state<{ session: PmdPagesSession; viewer: symbol } | null>(null);
let observer: IntersectionObserver | null = null;
let topObserver: IntersectionObserver | null = null;

const session = $derived(attached?.session ?? null);
const pages = $derived(session?.pages ?? null);
const drawn = $derived(session?.drawn ?? {});
/** The pages pictured: the last ones that could be laid out, while the text now can't be. Display only. */
const lastGood = $derived(session?.lastGood ?? null);
const shown = $derived(lastGood ?? pages);

// One session per Y.Doc: a reload that swaps the doc under the same id starts
// a new one, and this view moves to it.
// The server's unsaved flag, so a live layout of a saved file does not claim
// unsaved edits. An absent flag (an older server) reads as unsaved, as before.
let unsaved = $state(true);
$effect(() => {
  const meta = ydoc.getMap(Y_MAP_DOCUMENT_META);
  const read = () => {
    unsaved = meta.get(Y_MAP_DIRTY) !== false;
  };
  read();
  meta.observe(read);
  return () => meta.unobserve(read);
});

$effect(() => {
  const a = attachPmdPages(documentId, ydoc);
  attached = a;
  return () => a.session.detach(a.viewer);
});

// Laid out while Pages show; the session lays out again after edits and when
// the window comes back to the front.
$effect(() => {
  const a = attached;
  // "edit" too: a document shown again in that mode needs its pages answer.
  if (!a || (mode !== "pages" && mode !== "edit")) return;
  // Slowly while editing on the page: the mode lays out on its own quiet time.
  a.session.need(a.viewer, mode === "edit" ? "slow" : "fast");
  return () => a.session.need(a.viewer, null);
});

const TOO_LONG_NOTE = `Editing on the page is available for documents of up to ${MAX_EDIT_PAGES} pages.`;
const SLOW_NOTE = "This file takes too long to lay out for editing on the page.";
/** How long a passing note (a deletion refused on a page still loading) stays. */
const PASSING_NOTE_MS = 3000;

function endNote(why: EditEnd): string {
  if (why.kind === "display")
    return "Editing on the page isn't available on this display: it draws letters at whole-pixel widths, so words can't be placed exactly.";
  if (why.kind === "refused" && why.reason === "not-live")
    return "Your edits can't be laid out on the page yet (unsaved changes from elsewhere, or a conflict), so it's back in the Text view.";
  if (why.kind === "refused" && why.reason === "not-offered")
    return "Editing on the page isn't available for this document now.";
  if (why.kind === "refused" && why.reason === "too-long") return TOO_LONG_NOTE;
  if (why.kind === "refused" && why.reason === "too-many-words")
    return "This document has too many words for editing on the page.";
  if (why.kind === "pages-unavailable") return "Pages aren't available right now.";
  return "This page couldn't be drawn exactly for editing, so it's back in the Text view.";
}

function setMode(next: PmdViewMode): void {
  setPmdPagesMode(documentId, next);
}

// "Edit on page" (plan step 4): offered only where the server offers this
// engine and the window's scale is one the fidelity check passed. The text
// stays in the editor; the mode draws it on its pages there. Any refusal goes
// back to Text and says why.
const engine = windowEngine();
let scale = $state(1);
$effect(() => {
  // A resolution query matches one ratio only, so it is armed again for the
  // new one each time it fires; a browser zoom also fires resize.
  let media: MediaQueryList | null = null;
  const read = () => {
    scale = cssZoom() * window.devicePixelRatio;
    media?.removeEventListener("change", read);
    media = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    media.addEventListener("change", read);
  };
  read();
  window.addEventListener("resize", read);
  return () => {
    window.removeEventListener("resize", read);
    media?.removeEventListener("change", read);
  };
});
// While editing on the page, the last answer stands when the session drops
// one (a refusal mid-typing): the mode asks for its own layout and retries
// its own refusals, so it, not this view, decides when to give up.
let keptPages = $state<PmdPages | null>(null);
let keptFor: PmdPagesSession | null = null;
$effect(() => {
  const p = pages;
  const s = session;
  if (p) keptPages = p;
  else if (mode !== "edit" || s !== keptFor) keptPages = null;
  keptFor = s;
});
const known = $derived(pages ?? keptPages);
// Rule 7's layout time is judged on entering the mode (the button, and the start
// below the first time it runs), never while editing. $state, so leaving the mode
// judges it again; the start effect's write changes nothing it reads.
let timeJudgedFor = $state<string | null>(null);
$effect(() => {
  if (mode !== "edit") timeJudgedFor = null;
});
const editWhy = $derived(editWhyNot(known, engine, scale, timeJudgedFor !== documentId));
const canEdit = $derived(editWhy === null);
let editNote = $state("");
$effect(() => {
  if (mode === "edit" && !canEdit && known) {
    editNote = !offeredTo(known, engine)
      ? "Editing on the page isn't available for this document now."
      : known.pages > MAX_EDIT_PAGES
        ? TOO_LONG_NOTE
        : !pageCountOffered(known)
          ? "Editing on the page isn't available for this document now."
          : timeJudgedFor !== documentId && !layoutTimeOffered(known)
            ? SLOW_NOTE
            : "Editing on the page isn't available at this zoom.";
    setMode("text");
  } else if (mode === "edit" && !known && refusal && refusal !== "unavailable") {
    // A document reopened in the mode whose first answer is refused: no
    // mode has run to retry it. ("unavailable" retries on its own.)
    editNote = "This page couldn't be laid out for editing, so it's back in the Text view.";
    setMode("text");
  }
});
/** The user's own pick of a view: an old note about the mode no longer applies. */
function pick(next: PmdViewMode): void {
  editNote = "";
  setMode(next);
}
$effect(() => {
  // canEdit too: a document reopened in "edit" waits for its pages answer.
  if (mode !== "edit" || !canEdit || !editor || editor.isDestroyed) return;
  editNote = "";
  // The end is reported a microtask later: by then this effect may belong to
  // another document, so it answers only for its own, and only while it runs.
  const id = documentId;
  timeJudgedFor = id;
  let alive = true;
  let passing: ReturnType<typeof setTimeout> | null = null;
  const stop = startPageEdit(
    editor,
    id,
    ydoc,
    (why) => {
      if (!alive) return;
      editNote = endNote(why);
      setPmdPagesMode(id, "text");
    },
    // Called a microtask after the refused transaction, never inside it.
    (text) => {
      if (!alive) return;
      editNote = text;
      if (passing) clearTimeout(passing);
      passing = setTimeout(() => {
        if (alive && editNote === text) editNote = "";
      }, PASSING_NOTE_MS);
    },
  );
  return () => {
    alive = false;
    if (passing) clearTimeout(passing);
    stop();
  };
});

// Beside the text in a wide column, over it in a narrow one. Narrowing while
// the pages are beside goes back to Text rather than covering the editor.
$effect(() => {
  const column = host?.parentElement;
  if (!column) return;
  // Already known on the first frame, so nothing covers the text of a wide column.
  beside = column.clientWidth >= BESIDE_WIDTH;
  let first = true;
  const resize = new ResizeObserver(() => {
    const wide = column.clientWidth >= BESIDE_WIDTH;
    // The first call may find a column still settling: not the user narrowing it.
    if (!first && beside && !wide && pmdPagesMode(documentId) === "pages") setMode("text");
    beside = wide;
    first = false;
  });
  resize.observe(column);
  return () => resize.disconnect();
});

$effect(() => {
  setPmdPagesBeside(documentId, beside);
});

$effect(() => {
  const view = covering ? scroller : null;
  if (!view) return;
  overText = view;
  // The next tab's pages may have set their own already.
  return () => {
    if (overText === view) overText = null;
  };
});

// The editor underneath must not take the keyboard while Pages cover it.
$effect(() => {
  const scroll = host?.parentElement?.querySelector<HTMLElement>(
    '[data-testid="editor-scroll-container"]',
  );
  if (!scroll) return;
  scroll.inert = covering;
  return () => {
    scroll.inert = false;
  };
});

$effect(() => {
  const a = attached;
  if (!scroller || !a) return;
  const top = new Set<number>();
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
    { root: scroller, rootMargin: "100% 0px" },
  );
  // The page at the top third of the view is the one the rail marks as current.
  topObserver = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const n = Number((e.target as HTMLElement).dataset.page);
        if (e.isIntersecting) top.add(n);
        else top.delete(n);
      }
      if (top.size > 0) a.session.viewTop = Math.min(...top);
    },
    { root: scroller, rootMargin: "0px 0px -66% 0px" },
  );
  for (const page of scroller.querySelectorAll<HTMLElement>(".pmd-page")) {
    observer.observe(page);
    topObserver.observe(page);
  }
  return () => {
    observer?.disconnect();
    topObserver?.disconnect();
    observer = null;
    topObserver = null;
    a.session.clearVisible(a.viewer);
  };
});

// The rail asked for a page: bring it to the top of the view, once per ask
// (reopening Pages later must not jump back to an old one).
let scrolledFor: object | null = null;
$effect(() => {
  const request = session?.scrollRequest;
  if (!request || !scroller || request === scrolledFor) return;
  scrolledFor = request;
  const page = scroller.querySelector<HTMLElement>(`.pmd-page[data-page="${request.n}"]`);
  if (page) scroller.scrollTo({ top: Math.max(0, page.offsetTop - 16 - stuckHeight(scroller)) });
});

/** What the banners that stay at the top of the view take of it: they stick below its padding. */
function stuckHeight(view: HTMLElement): number {
  const height = view.querySelector<HTMLElement>(".tandem-sticky-banners")?.offsetHeight ?? 0;
  return height && height + Number.parseFloat(getComputedStyle(view).paddingTop);
}

function watch(node: HTMLElement) {
  observer?.observe(node);
  topObserver?.observe(node);
  return {
    destroy: () => {
      observer?.unobserve(node);
      topObserver?.unobserve(node);
    },
  };
}

onDestroy(() => {
  setPmdPagesBeside(documentId, false);
});

/** Put the caret at the start of the block under a click on page `n`. */
async function onPageClick(e: MouseEvent, n: number): Promise<void> {
  const page = drawn[n];
  if (!editor || !pages?.hits || !page?.hits || page.key !== pages.key) return;
  // An edit not laid out yet may have moved blocks the picture still shows.
  if (!sure) return;
  const map = blockMap(editor.state.doc, pages.kinds);
  if (!map) return;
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
  caretAt(editor, pathPosition(editor.state.doc, path, map));
}

function caretAt(ed: TiptapEditor, at: number): void {
  const { state, view } = ed;
  const pos = Math.min(at, state.doc.content.size);
  const caret = TextSelection.near(state.doc.resolve(pos));
  view.dispatch(state.tr.setSelection(caret).scrollIntoView()); // selection-ok: collapsed caret, user click
  view.focus();
}

/** Put the caret where the problem that left no pages is, as the text stands now. */
async function goToProblem(): Promise<void> {
  const answer = pages;
  if (!editor || !answer || !sure) return;
  if (!beside) {
    setMode("text");
    await tick();
  }
  if (editor.isDestroyed) return;
  const place = problemPlace(editor.state.doc, answer);
  if (place) caretAt(editor, place.pos);
}

const notices = $derived(pages ? pagesNotices(pages) : []);
const refusal = $derived(session?.refusal ?? null);
const loading = $derived(session?.loading ?? false);
const stale = $derived(session?.stale ?? false);
/** The answer is of the text as it stands. */
const sure = $derived(!stale && (session?.confirmed ?? false));
/** Points to CSS px: a page is shown at its printed size, or narrower to fit. */
const pageWidth = $derived(shown ? `min(100%, ${(shown.width * 96) / 72}px)` : "100%");
const note = $derived(
  lastGood
    ? "These pages are from before the problem, so they don't show the file as it is now."
    : pages?.unmerged
      ? "Pages show the file as last saved: your edits can't be laid out until they can be saved."
      : !pages || !pages.live
        ? "Pages show the file as last saved."
        : !unsaved
          ? "Pages show the file as saved."
          : session?.slow
            ? "Pages include your unsaved edits, and catch up when you pause."
            : "Pages include your unsaved edits.",
);

async function onKeydown(e: KeyboardEvent): Promise<void> {
  if (e.key !== "Escape") return;
  // In a banner's field Escape is the field's (an input method uses it too).
  if (e.target instanceof HTMLInputElement) return;
  // While a slim scroll bar is dragged Escape takes the drag back (scroll-pill-controller.ts).
  if (document.body.classList.contains(DRAGGING_CLASS)) return;
  e.preventDefault();
  const wasCovering = covering;
  setMode("text");
  // Back in the text, where the keyboard was before Pages covered it.
  if (wasCovering) {
    await tick();
    editor?.view.focus();
  }
}
</script>

<div class="pmd-pages-host" bind:this={host}>
  <div class="pmd-view-switch" class:beside role="group" aria-label="View" data-edit-why={import.meta.env.DEV ? (editWhy ?? "") : undefined}>
    <button
      type="button"
      data-testid="pmd-view-switch-text"
      aria-pressed={mode === "text"}
      onclick={() => pick("text")}>Text</button
    >
    <button
      type="button"
      data-testid="pmd-view-switch-pages"
      aria-pressed={mode === "pages"}
      title={beside ? "See the pages beside the text" : "See the pages"}
      onclick={() => pick("pages")}>Pages</button
    >
    {#if canEdit || mode === "edit"}
      <button
        type="button"
        data-testid="pmd-view-switch-edit"
        aria-pressed={mode === "edit"}
        title="Edit the text where it sits on its pages"
        disabled={!editor || editor.isDestroyed}
        onclick={() => pick("edit")}>Edit on page</button
      >
    {/if}
  </div>
  {#if editNote}
    <p class="pmd-edit-note" class:beside role="status" data-testid="pmd-edit-note">{editNote}</p>
  {/if}

  {#if mode === "pages"}
    <!-- A scroll region the keyboard can scroll, where Escape goes back to Text. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      class="pmd-pages tandem-scroll-pill-surface"
      class:tandem-scroll-pill-host={scrollPill}
      class:beside
      data-testid="pmd-pages-view"
      role="region"
      aria-label="Pages"
      tabindex="0"
      bind:this={scroller}
      onkeydown={(e) => void onKeydown(e)}
    >
      <div class="pmd-pages-body">
        <p class="pmd-pages-note">{note}</p>
        {#if canExport}
          <div class="pmd-pages-actions">
            <button
              type="button"
              data-testid="pmd-pdf-export"
              disabled={exporting}
              title="Save these pages as a PDF. The file's comments are left out."
              onclick={() => void exportPdf()}>Export as PDF</button
            >
            <span class="pmd-pdf-status" role="status" data-testid="pmd-pdf-status">{exportStatus}</span>
          </div>
        {/if}
        {#if refusal}
          <p class="pmd-pages-notice" role="status">{REFUSAL_TEXT[refusal]}</p>
        {:else if loading}
          <p class="pmd-pages-note" role="status">Laying out pages…</p>
        {/if}
        {#each notices as notice (notice)}
          <p class="pmd-pages-notice" role="status">{notice}</p>
        {/each}
        {#if pages}
          <PmdPagesProblem {pages} {editor} {sure} onGo={() => void goToProblem()} />
        {/if}
        {#if pages && shown}
          {#each { length: shown.pages } as _, n (n)}
            <!-- A pointer shortcut only: the keyboard reaches the same text through the Text view. -->
            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
            <div
              class="pmd-page"
              class:behind={stale || lastGood || (drawn[n] && drawn[n].key !== pages.key)}
              class:clickable={pages.hits && !lastGood && sure}
              data-page={n}
              style:width={pageWidth}
              style:aspect-ratio={`${shown.width} / ${shown.height}`}
              onclick={(e) => void onPageClick(e, n)}
              use:watch
            >
              {#if drawn[n]}
                <img
                  data-testid="pmd-page"
                  src={drawn[n].url}
                  alt={`Page ${shown.labels[n] ?? n + 1}`}
                  draggable="false"
                />
              {:else if lastGood}
                <p class="pmd-page-missing">This page wasn't drawn before the problem.</p>
              {/if}
            </div>
          {/each}
        {/if}
      </div>
    </div>
    <!-- After the pages, not in them, for ScrollPill's reasons. The host has no
         box, so it is placed in the editor's column like the text's own. -->
    <ScrollPill
      scrollEl={scroller}
      enabled={scrollPill}
      {reduceMotion}
      data-testid="pmd-pages-scroll-pill"
    />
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
    padding: max(var(--tandem-space-7), 52px) var(--tandem-space-5) var(--tandem-space-7);
    background: var(--tandem-surface-sunk);
    font-family: var(--tandem-ui-font);
  }

  .pmd-pages :global(.tandem-banner) {
    margin-bottom: var(--tandem-space-3);
  }

  .pmd-pages + :global(.scroll-pill-track) {
    /* The text's scroller has a 2px border that this one lacks. */
    right: calc(var(--tandem-space-2) - 2px);
    /* Beside the text the pages have an `order`, which paints them after it. */
    z-index: 1;
  }

  .pmd-pages:not(.beside) + :global(.scroll-pill-track) {
    /* Over the pages, which cover the text at the same level. */
    z-index: 2;
  }

  .pmd-pages-body {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--tandem-space-5);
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

  .pmd-edit-note {
    /* Out of the column's flex row (the host is display: contents), just
       above the view switch, like everything else this view places. */
    position: absolute;
    bottom: 100px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 3;
    width: max-content;
    max-width: min(480px, calc(100% - 32px));
    margin: 0;
    padding: 4px 10px;
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-pill);
    background: var(--tandem-surface);
    color: var(--tandem-fg-muted);
    font-size: 12px;
    text-align: center;
  }

  .pmd-edit-note.beside {
    left: 25%;
  }

  .pmd-pages-actions {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
  }

  .pmd-pages-actions button {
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

  .pmd-pages-actions button:disabled {
    cursor: progress;
    opacity: 0.6;
  }

  .pmd-pages-actions button:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }

  .pmd-pdf-status {
    max-width: 560px;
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

  .pmd-page-missing {
    margin: 0;
    padding: var(--tandem-space-7);
    /* On white paper in every theme, so not a theme colour. */
    color: black;
    font-size: 13px;
    text-align: center;
  }

  .pmd-page img {
    display: block;
    width: 100%;
    height: 100%;
    user-select: none;
  }
</style>
