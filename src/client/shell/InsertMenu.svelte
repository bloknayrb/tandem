<script lang="ts">
import type { Editor as TiptapEditor } from "@tiptap/core";
import type * as Y from "yjs";
import "../editor/toolbar/toolbar-chrome.css";
import { clickOutside } from "../actions/clickOutside.svelte";
import { annotatedIn } from "../editor/annotated-in";
import { pmdViewKey } from "../editor/extensions/pmd-view";
import { highlightTr, noHighlightReason } from "../editor/pmd-insert";
import { startUndoStep } from "../editor/properties/properties-commands";
import { PMD_COMMANDS } from "../editor/slash-menu/pmd-commands";
import { ESCAPE_OWNER_ATTR } from "../utils/escape-owner";
import { focusMenuEntryPoint, handleMenuArrowKeys } from "../utils/menuKeys";

/**
 * Insert menu of a `.pmd`: what only that format holds, for a user who does not
 * know the slash menu, and the page highlight, which needs a selection. A row
 * that can't be used where the caret is stays, with its reason.
 *
 * Mechanics as in DisplayMenu, except that a pick sends the focus to the
 * document, where what was put in is. Its `dm-` names are what the Console
 * theme's sheets draw both menus by.
 */
interface Props {
  editor: TiptapEditor;
  ydoc: Y.Doc | null;
}

const { editor, ydoc }: Props = $props();

interface Row {
  id: string;
  label: string;
  /** Why it can't be used now. */
  off: string | null;
  /** What to know before using it. */
  note?: string;
  run: () => void;
}

/** The rows as they stand when the menu opens; it holds the focus until it closes. */
function readRows(): Row[] {
  const { state } = editor;
  const annotated = (from: number, to: number) => annotatedIn(ydoc, editor.state.doc, from, to);
  const plain = pmdViewKey.getState(state)?.data.plainNote === true;
  return [
    ...PMD_COMMANDS.map(
      (c): Row => ({
        id: c.id,
        label: c.label,
        off: c.whyNot?.(state) ?? null,
        note: plain && c.id === "pmd-box" ? "No outline in this file's style" : undefined,
        run: () => c.run(editor),
      }),
    ),
    {
      id: "pmd-highlight",
      label: "Page highlight",
      off: noHighlightReason(state, annotated),
      // Asked again: someone else may have edited while the menu was open.
      run: () => {
        const tr = highlightTr(editor.state, annotated);
        if (tr) editor.view.dispatch(tr);
      },
    },
  ];
}

const uid = $props.id();
let rows = $state<Row[] | null>(null);
let triggerBtn = $state<HTMLButtonElement | null>(null);
let menuEl = $state<HTMLDivElement | null>(null);

$effect(() => {
  if (rows) focusMenuEntryPoint(menuEl);
});

// Claude may have opened the document read-only since the bar was last drawn.
const usable = () => !editor.isDestroyed && editor.isEditable;

function toggle() {
  rows = rows || !usable() ? null : readRows();
}

// As DisplayMenu's: only a focus that is still the menu's goes back to the trigger.
function closeMenu() {
  const ours =
    (!!menuEl && menuEl.contains(document.activeElement)) ||
    document.activeElement === document.body ||
    document.activeElement === null;
  rows = null;
  if (ours) triggerBtn?.focus();
}

function handleKey(e: KeyboardEvent) {
  if (handleMenuArrowKeys(e)) return;
  if (e.key === "Escape" && rows) {
    e.stopPropagation();
    closeMenu();
  }
}

function pick(row: Row) {
  if (row.off) return;
  rows = null;
  if (!usable()) return;
  startUndoStep(editor);
  row.run();
  editor.commands.focus();
}
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="dm-wrap im-wrap"
  data-tauri-drag-region="false"
  {...(rows ? { [ESCAPE_OWNER_ATTR]: "" } : {})}
  use:clickOutside={closeMenu}
  onkeydown={handleKey}
>
  <button
    bind:this={triggerBtn}
    type="button"
    class="dm-trigger im-trigger tandem-toolbar-ctl"
    data-console-word="INSERT"
    data-testid="insert-menu-trigger"
    aria-haspopup="menu"
    aria-expanded={rows !== null}
    aria-label="Insert"
    title="Insert a page break, a box, or a form field"
    onclick={toggle}
  >
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>
  </button>

  {#if rows}
    <div class="dm-menu" data-testid="insert-menu">
      <div bind:this={menuEl} role="menu" aria-label="Insert">
        {#each rows as row (row.id)}
          {@const why = row.off ?? row.note}
          <button
            type="button"
            class="dm-item"
            role="menuitem"
            aria-disabled={row.off ? "true" : undefined}
            aria-labelledby={`${uid}-${row.id}`}
            aria-describedby={why ? `${uid}-${row.id}-why` : undefined}
            data-testid={`insert-menu-${row.id}`}
            onclick={() => pick(row)}
          >
            <span id={`${uid}-${row.id}`}>{row.label}</span>
            {#if why}<span class="im-why" id={`${uid}-${row.id}-why`}>{why}</span>{/if}
          </button>
        {/each}
      </div>
    </div>
  {/if}
</div>

<style>
  .dm-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }
  .dm-trigger {
    flex-shrink: 0;
    transition: background 120ms, color 120ms, box-shadow 120ms;
  }
  :global(body.tandem-reduce-motion) .dm-trigger {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .dm-trigger {
      transition: none;
    }
  }
  .dm-trigger svg {
    width: 14px;
    height: 14px;
    display: block;
  }
  .dm-trigger:hover {
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg);
  }
  .dm-trigger:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }
  .dm-trigger[aria-expanded="true"],
  .dm-trigger[aria-expanded="true"]:hover {
    background: var(--tandem-surface-sunk);
    color: var(--tandem-fg);
    box-shadow: var(--tandem-shadow-inset);
  }
  .dm-menu {
    position: absolute;
    top: calc(100% + 8px);
    right: 0;
    width: 230px;
    max-height: calc(100vh - 120px);
    overflow-y: auto;
    background: var(--tandem-surface);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-3);
    box-shadow: var(--tandem-shadow-2);
    padding: var(--tandem-space-1);
    z-index: var(--tandem-z-dropdown);
  }
  /* The trigger is too far left here for a menu that ends at it. */
  @media (max-width: 560px) {
    .dm-menu {
      right: auto;
      left: 50%;
      transform: translateX(-50%);
    }
  }
  .dm-item {
    display: flex;
    flex-direction: column;
    gap: 1px;
    width: 100%;
    padding: 7px 10px;
    border: none;
    background: transparent;
    color: var(--tandem-fg);
    font: inherit;
    font-size: 13px;
    text-align: left;
    cursor: pointer;
    border-radius: var(--tandem-r-2);
    box-sizing: border-box;
  }
  .dm-item[aria-disabled="true"] {
    color: var(--tandem-fg-muted);
    cursor: default;
  }
  .dm-item:hover,
  .dm-item:focus-visible {
    background: var(--tandem-surface-sunk);
    outline: none;
  }
  .im-why {
    color: var(--tandem-fg-muted);
    font-size: var(--tandem-text-2xs);
  }
</style>
