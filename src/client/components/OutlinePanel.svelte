<script lang="ts">
import type { Editor } from "@tiptap/core";
import { TextSelection } from "prosemirror-state";
import { untrack } from "svelte";
import type * as Y from "yjs";
import type { Annotation } from "../../shared/types";
import { scrollFade } from "../actions/scrollFade.svelte.js";
import { expandSectionsAround, headingCollapseKey } from "../editor/extensions/heading-collapse";
import { getDisplayAuthor } from "../panels/annotation-card-helpers";
import type { FilterAuthor, FilterStatus, FilterType } from "../panels/FilterBar.svelte";
import { annotationToPmRange, pmAnchorLookup } from "../positions";
import { type HeadingEntry, isSameHeading } from "../utils/headings";
import { collapsedHeadingPositions, sectionAtThreshold } from "./outline-scroll-spy";

interface Props {
  editor: Editor | null;
  /** Real heading outline, computed once in App.svelte via `createHeadings`
      and threaded down here (#832) — see that hook's doc comment for why
      OutlinePanel must not compute it independently. */
  headings: HeadingEntry[];
  /** Reports the section being read as an index into `headings`, or -1. */
  onSectionChange?: (index: number) => void;
  /** Print each heading's document position (the Console theme's readout). */
  showPositions?: boolean;
  annotations?: Annotation[];
  /** The active tab's Y.Doc, so annotation positions resolve through the
      CRDT-anchored `relRange` rather than a possibly-stale flat offset (#2002).
      Optional with a null default is load-bearing: `annotationToPmRange` falls
      back to the flat offsets when it is null, which is exactly the old
      behaviour, so callers that pass no ydoc keep working. */
  ydoc?: Y.Doc | null;
  focusTrigger?: number;
  activeFilterType?: FilterType;
  activeFilterAuthor?: FilterAuthor;
  activeFilterStatus?: FilterStatus;
  /** The "Outline" heading; off where a rail switch above names the panel (a `.pmd`). */
  showLabel?: boolean;
}

let {
  editor,
  headings,
  onSectionChange,
  showPositions = false,
  annotations = [],
  ydoc = null,
  focusTrigger = 0,
  activeFilterType = "all",
  activeFilterAuthor = "all",
  activeFilterStatus = "all",
  showLabel = true,
}: Props = $props();

let focusedIndex = $state<number>(-1);
let itemEls = $state<(HTMLButtonElement | null)[]>([]);
let searchQuery = $state("");
let searchInput = $state<HTMLInputElement | null>(null);
let scrollSpyIndex = $state<number>(-1);

// `headings` is now an upstream prop (single source of truth, #832). This
// effect keeps only the OutlinePanel-local UI-state clamp: itemEls/
// focusedIndex must shrink when the heading count drops. Still wrapped in
// untrack — `.slice()` always returns a fresh array reference, so tracking
// the write-back would self-trigger and hit effect_update_depth_exceeded.
$effect(() => {
  const len = headings.length;
  untrack(() => {
    itemEls = itemEls.slice(0, len);
    if (focusedIndex >= len) focusedIndex = Math.max(0, len - 1);
  });
});

// Focus search input when focusTrigger changes (Ctrl+F: the shortcut table asks App.svelte, which bumps the trigger).
$effect(() => {
  if (focusTrigger > 0) {
    searchInput?.focus();
    searchInput?.select();
  }
});

// Scroll-spy: track which heading is currently visible.
$effect(() => {
  const ed = editor;
  if (!ed || ed.isDestroyed) {
    onSectionChange?.(-1);
    return;
  }

  const scrollEl = (ed.view.dom.closest(".editor-scroll") ??
    ed.view.dom.parentElement) as HTMLElement | null;

  function updateScrollSpy() {
    if (!ed || ed.isDestroyed || headings.length === 0) {
      onSectionChange?.(-1);
      scrollSpyIndex = -1;
      return;
    }
    // Threshold is measured from the SCROLL CONTAINER's viewport top, not the
    // ProseMirror element's. The ProseMirror DIV scrolls with content inside
    // .editor-scroll, so its getBoundingClientRect().top goes negative as the
    // user scrolls — using it makes the threshold drift below every heading
    // except the topmost, freezing scrollSpyIndex at 0.
    const referenceTop = scrollEl?.getBoundingClientRect().top ?? 0;
    const threshold = referenceTop + 48;
    // A heading inside a collapsed section is not drawn: it measures as a zero
    // box at the top of the screen, which used to make the LAST hidden heading
    // the current section. The reader is in the collapsed heading above it.
    const hidden = collapsedHeadingPositions(headingCollapseKey.getState(ed.state));
    const view = ed.view;
    const topOf = (i: number): number | null => {
      const pos = headings[i].pos;
      const doc = ed.state.doc;
      // Past the end after a concurrent edit: the one case the search reads as
      // "every later heading is stale too".
      if (pos >= doc.content.size) throw new RangeError("stale heading position");
      // `headings` lags the document by a tick. A position that no longer opens
      // a heading must not be measured: the box there belongs to something else.
      if (doc.nodeAt(pos)?.type.name !== "heading") return null;
      let coords: ReturnType<typeof view.coordsAtPos>;
      try {
        coords = view.coordsAtPos(pos + 1);
      } catch {
        // One heading that cannot be measured (its DOM is mid-update) is skipped
        // like an undrawn one; the headings after it are still candidates.
        return null;
      }
      if (coords.top !== 0 || coords.bottom !== 0 || coords.left !== 0) return coords.top;
      // All zeros: the heading opens with text that is not drawn (a hidden
      // marker or attribute block). The block's own box still says where it is.
      const box = (view.nodeDOM(pos) as Element | null)?.getBoundingClientRect?.();
      return box && (box.width > 0 || box.height > 0) ? box.top : null;
    };
    let activeIdx = sectionAtThreshold(
      headings.length,
      (i) => hidden.has(headings[i].pos),
      topOf,
      threshold,
    );
    // The page's top margin keeps a heading that opens the document below the
    // threshold until you scroll, but there is nothing before it to be reading.
    if (activeIdx === -1 && headings[0].pos === 0) activeIdx = 0;
    scrollSpyIndex = activeIdx;
    onSectionChange?.(activeIdx);
  }

  updateScrollSpy();

  scrollEl?.addEventListener("scroll", updateScrollSpy);
  // Text size and panel width can reflow the current section without scrolling.
  // Typing resizes the document on every line wrap, so wait for it to settle.
  // (This effect also re-runs, and measures once, whenever `headings` is a new
  // array, which is every document-changing transaction.)
  let reflowTimer: ReturnType<typeof setTimeout> | undefined;
  const observer =
    onSectionChange && typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          clearTimeout(reflowTimer);
          reflowTimer = setTimeout(updateScrollSpy, 150);
        })
      : null;
  observer?.observe(ed.view.dom);
  if (scrollEl) observer?.observe(scrollEl);
  return () => {
    clearTimeout(reflowTimer);
    observer?.disconnect();
    scrollEl?.removeEventListener("scroll", updateScrollSpy);
  };
});

// Drive find-replace from search input.
function handleSearchInput() {
  const ed = editor;
  if (!ed || ed.isDestroyed) return;
  if (searchQuery) {
    ed.commands.find({
      query: searchQuery,
      caseSensitive: false,
      wholeWord: false,
      regexMode: false,
    });
  } else {
    ed.commands.findClose();
  }
}

function handleSearchKeydown(e: KeyboardEvent) {
  // An IME candidate-confirm Enter must not submit (#1777 item 3). Safari and
  // some IMEs deliver that keydown with `isComposing` already false, so the
  // legacy `keyCode === 229` sentinel is the second term.
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Enter") {
    e.preventDefault();
    if (e.shiftKey) {
      editor?.commands.findPrev();
    } else {
      editor?.commands.findNext();
    }
  } else if (e.key === "Escape") {
    e.preventDefault();
    searchQuery = "";
    editor?.commands.findClose();
    searchInput?.blur();
  }
}

const headingAnnotationCounts = $derived.by(() => {
  const ed = editor;
  if (!ed || ed.isDestroyed || headings.length === 0) return [] as number[];
  const docEnd = ed.state.doc.content.size;

  // Single pass: resolve all annotation PM positions, then bucket per heading.
  const annPositions: number[] = [];
  const pmDoc = ed.state.doc;
  const lookup = ydoc ? pmAnchorLookup(ydoc, pmDoc) : undefined;
  for (const ann of annotations) {
    // Mirror all three active filters so counts match the side panel.
    if (activeFilterType !== "all") {
      if (activeFilterType === "with-replacement") {
        if (!ann.suggestedText) continue;
      } else if (ann.type !== activeFilterType) continue;
    }
    // Mirrors `SidePanel`'s author filter (#1714) so the two agree if the
    // outline is ever driven by the same chip. Today it is not: App.svelte's
    // outline PanelSlot passes neither `annotations` nor `activeFilter*`, and
    // `onFilterChange` has no supplier, so this branch is inert. Kept in step
    // deliberately — a filter that disagrees with the rail once it IS wired is
    // a bug nobody would think to look for here.
    if (activeFilterAuthor !== "all" && getDisplayAuthor(ann) !== activeFilterAuthor) continue;
    if (activeFilterStatus !== "all" && ann.status !== activeFilterStatus) continue;
    try {
      // The shared resolver, as every other client consumer uses: it prefers
      // the CRDT-anchored `relRange` and falls back to the stored flat range.
      // Resolving by flat `range.from` alone read the SERVER's coordinates,
      // which are only as fresh as the server's last refresh, so an annotation
      // bucketed under the wrong heading after a local edit moved text.
      // Null-guarded rather than `!` (which would throw into this catch) or
      // `?.from` (which would push `undefined` into a number[]).
      const resolved = annotationToPmRange(ann, pmDoc, ydoc, lookup);
      if (!resolved) continue; // same skip the catch performs
      annPositions.push(resolved.from);
    } catch {
      // Skip annotations the resolver cannot place: `flatOffsetToPmPos` clamps,
      // so this covers `resolveWithinNode` / doc-shape failures, not an
      // out-of-range offset.
    }
  }

  return headings.map((h, i) => {
    const sectionEnd = i + 1 < headings.length ? headings[i + 1].pos : docEnd;
    return annPositions.filter((p) => p >= h.pos && p < sectionEnd).length;
  });
});

function jumpTo(entry: HeadingEntry, index: number) {
  const ed = editor;
  if (!ed || ed.isDestroyed) return;
  try {
    // A heading inside a collapsed section has no box to scroll to: open the
    // sections that hide it first. Each one is a dispatch, so read the state after.
    // Only while the entry's own heading is still there: a stale position
    // could sit inside an unrelated collapsed section, and opening that is saved.
    if (isSameHeading(ed.state.doc, entry)) expandSectionsAround(ed.view, entry.pos);
    const { state } = ed;
    const resolved = state.doc.resolve(entry.pos + 1);
    const sel = TextSelection.near(resolved);
    ed.view.dispatch(state.tr.setSelection(sel)); // selection-ok: collapsed caret
    ed.view.focus();
    // Scroll the heading to the top of the editor's scroll container.
    const { node } = ed.view.domAtPos(entry.pos + 1);
    const el = (node instanceof Element ? node : node.parentElement) as HTMLElement | null;
    const scroller = (ed.view.dom.closest(".editor-scroll") ??
      ed.view.dom.parentElement) as HTMLElement | null;
    if (el && scroller) {
      const elTop = el.getBoundingClientRect().top;
      const scrollerTop = scroller.getBoundingClientRect().top;
      scroller.scrollTop += elTop - scrollerTop - scroller.clientHeight * 0.05;
    }
  } catch {
    // pos may have been invalidated by a concurrent edit — ignore
  }
  focusedIndex = index;
}

function handleKeyDown(e: KeyboardEvent) {
  if (headings.length === 0) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    const next = (focusedIndex + 1) % headings.length;
    focusedIndex = next;
    itemEls[next]?.focus();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    const prev = (focusedIndex - 1 + headings.length) % headings.length;
    focusedIndex = prev;
    itemEls[prev]?.focus();
  } else if (e.key === "Home") {
    e.preventDefault();
    focusedIndex = 0;
    itemEls[0]?.focus();
  } else if (e.key === "End") {
    e.preventDefault();
    focusedIndex = headings.length - 1;
    itemEls[headings.length - 1]?.focus();
  }
}
</script>

<!--
  APG roving tabindex pattern: keydown on the composite widget's outer container
  so arrow keys navigate between heading buttons. The `<nav>` landmark is the
  correct container (not a `<div>`) but Svelte's rule fires anyway.
-->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<nav
  data-testid="outline-panel"
  aria-label="Document outline"
  onkeydown={handleKeyDown}
  style="display: flex; flex-direction: column; flex: 1; overflow-y: auto;"
>
  <!-- Sub-PR 1.3: static section label above the search pill. Strictly
       non-interactive (no tabindex, no click handler) so the nav-level
       keydown handler does not route through it. -->
  {#if showLabel}<div class="outline-header-label tandem-ui">Outline</div>{/if}
  <!-- Search pill — no container border; surface-sunk background carries the
       shape per calm-v7 outline rail pattern. Inline magnifying-glass icon
       sits inside the input padding. -->
  <div style="padding: var(--tandem-space-3) var(--tandem-space-3) var(--tandem-space-2);">
    <div class="outline-search-pill">
      <span class="console-search-label" aria-hidden="true" hidden>Search</span>
      <svg
        class="outline-search-icon"
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <circle cx="7" cy="7" r="4.3" stroke="currentColor" stroke-width="1.4" fill="none" />
        <line
          x1="10.2"
          y1="10.2"
          x2="13.5"
          y2="13.5"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
        />
      </svg>
      <input
        bind:this={searchInput}
        bind:value={searchQuery}
        oninput={handleSearchInput}
        onkeydown={handleSearchKeydown}
        type="search"
        placeholder="Search in document…"
        data-testid="outline-search-input"
        aria-label="Search document"
        class="outline-search-input"
      />
    </div>
  </div>

  <!-- Headings list -->
  <div
    class="tandem-scroll-fade-y"
    use:scrollFade={"y"}
    style="flex: 1; overflow-y: auto; padding: var(--tandem-space-3) var(--tandem-space-3);"
  >
    {#if headings.length === 0}
      <div
        style="padding: var(--tandem-space-3) var(--tandem-space-4); font-size: var(--tandem-text-xs); color: var(--tandem-fg-faint); font-style: italic;"
      >
        No headings
      </div>
    {:else}
      <!-- ul + li + button: correct semantics for a roving-tabindex list of actions -->
      <ul style="list-style: none; margin: 0; padding: 0;">
        {#each headings as entry, i (i)}
          {@const isActive = scrollSpyIndex === i}
          {@const count = headingAnnotationCounts[i] ?? 0}
          <li>
            <button
              bind:this={itemEls[i]}
              class="outline-item"
              aria-current={isActive ? "location" : undefined}
              data-testid={`outline-heading-${entry.level}-${i}`}
              tabindex={focusedIndex === i || (focusedIndex === -1 && i === 0) ? 0 : -1}
              onclick={() => jumpTo(entry, i)}
              onfocus={() => (focusedIndex = i)}
              style={`
                display: flex; align-items: center; width: 100%; text-align: left;
                padding: var(--tandem-space-1) var(--tandem-space-3);
                padding-left: calc(var(--tandem-space-1) + ${(entry.level - 1) * 12}px);
                font-size: ${entry.level === 1 ? "var(--tandem-text-sm)" : "var(--tandem-text-xs)"};
                font-weight: ${entry.level === 1 ? 600 : entry.level === 2 ? 500 : 400};
                color: ${isActive ? "var(--tandem-accent)" : entry.level === 1 ? "var(--tandem-fg)" : entry.level === 2 ? "var(--tandem-fg-subtle)" : "var(--tandem-fg-muted)"};
                background: ${isActive ? "var(--tandem-accent-bg)" : "none"};
                border: none; cursor: pointer; line-height: 1.5;
                gap: var(--tandem-space-2);
              `}
              title={entry.text}
              onmouseenter={(e) => {
                if (!isActive)
                  (e.currentTarget as HTMLButtonElement).style.background =
                    "var(--tandem-surface-hover, var(--tandem-surface-muted))";
              }}
              onmouseleave={(e) => {
                if (!isActive) (e.currentTarget as HTMLButtonElement).style.background = "none";
              }}
            >
              <span
                class="outline-tick"
                aria-hidden="true"
                style={isActive
                  ? "background-color: var(--tandem-accent); opacity: 1;"
                  : ""}
              ></span>
              <span style="flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                <span class="outline-number" aria-hidden="true">{String(i + 1).padStart(2, "0")}{#if showPositions}<span title="Document position">–{String(entry.pos).padStart(4, "0")}</span>{/if} </span>{entry.text || "(untitled)"}
              </span>
              {#if count > 0}
                <span
                  style="
                    flex-shrink: 0;
                    font-family: var(--tandem-font-mono);
                    font-size: var(--tandem-text-2xs, 10px);
                    font-weight: 500;
                    color: var(--tandem-fg-subtle);
                    background: var(--tandem-surface-muted);
                    border-radius: var(--tandem-r-pill);
                    padding: 0 var(--tandem-space-1);
                    min-width: 16px;
                    text-align: center;
                    line-height: 16px;
                  "
                  title="{count} annotation{count !== 1 ? 's' : ''}"
                >
                  {count}
                </span>
              {/if}
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</nav>

<style>
  .outline-number { display: none; }
  .outline-search-pill {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-1);
    padding: 0 var(--tandem-space-2);
    background: var(--tandem-surface-sunk);
    border-radius: var(--tandem-r-pill);
    height: 28px;
  }
  .outline-search-icon {
    color: var(--tandem-fg-subtle);
    flex-shrink: 0;
  }
  .outline-search-input {
    flex: 1;
    min-width: 0;
    border: none;
    outline: none;
    background: transparent;
    color: var(--tandem-fg);
    font-size: var(--tandem-text-xs);
    padding: 0;
  }
  .outline-search-input::placeholder {
    color: var(--tandem-fg-subtle);
  }
  .outline-search-pill:focus-within {
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--tandem-accent) 30%, transparent);
  }
  .outline-header-label {
    color: var(--tandem-fg-muted);
    padding: var(--tandem-space-3) var(--tandem-space-3) 0;
    font-weight: 500;
    flex-shrink: 0;
  }
  /* Only the hover/active cross-fade moved out of the button's inline `style`;
     everything else there is per-entry data (indent depth, level-derived type,
     active colours) and has to stay computed. Scroll-spy and hover are state
     feedback, so under reduced motion the highlight lands instead of easing. */
  .outline-item {
    transition: color 0.1s, background 0.1s;
  }
  :global(body.tandem-reduce-motion) .outline-item {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .outline-item {
      transition: none;
    }
  }

  .outline-tick {
    display: block;
    flex-shrink: 0;
    width: 2px;
    height: 12px;
    background-color: var(--tandem-border-strong);
    border-radius: 1px;
    opacity: 0.55;
    /* No transition. A scoped-CSS descendant override
       (.outline-item-active .outline-tick) failed to settle on first paint
       — discovered via live smoke in claude-in-chrome during sub-PR 1.3.
       Active state is now driven via reactive style= on the span itself
       (matches how the parent button already conditionally applies
       background/color). Snapping looks fine at 2x12px. */
  }
</style>
