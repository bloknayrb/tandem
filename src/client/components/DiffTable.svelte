<script lang="ts">
import type { SideCell, SideRow } from "../utils/compare.js";
import { SR_ONLY_STYLE } from "./live-region";

/**
 * Two versions beside each other, one row per line: the other version left,
 * the document now right. A real table, so a screen reader reads each cell
 * with its column's name; "Changed" and "Only here" are said as text because
 * the colour alone does not reach everyone. "Changed" only for a pair known to be
 * one line edited (it has word marks): others sit level by position alone.
 */

interface Props {
  rows: SideRow[];
  otherLabel: string;
}

const { rows, otherLabel }: Props = $props();

const lines = (n: number) => (n === 1 ? "line" : "lines");
</script>

{#snippet line(cell: SideCell)}
  {#if cell.segments}
    <span class="text"
      >{#each cell.segments as seg, k (k)}<span class:word-changed={seg.changed}>{seg.text}</span
        >{/each}</span
    >
  {:else}
    <span class="text">{cell.text === "" ? " " : cell.text}</span>
  {/if}
{/snippet}

{#snippet side(cell: SideCell | undefined, kind: "remove" | "add")}
  {#if cell}
    <td class="cell cell--{kind}" data-testid="diff-cell" data-kind={kind}>
      <span style={SR_ONLY_STYLE}>{cell.segments ? "Changed:" : "Only here:"}</span>
      {@render line(cell)}
    </td>
  {:else}
    <td class="cell cell--none" data-testid="diff-cell" data-kind="none"></td>
  {/if}
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_tabindex -- focusable so the keyboard can scroll it -->
<div class="scroll" tabindex="0" role="region" aria-label="Comparison">
  <table data-testid="diff-table">
    <caption style={SR_ONLY_STYLE}>{otherLabel} beside your document, line by line</caption>
    <thead>
      <tr>
        <th scope="col">{otherLabel}</th>
        <th scope="col">Your document now</th>
      </tr>
    </thead>
    <tbody>
      {#each rows as row, i (i)}
        <tr data-testid="diff-row" data-kind={row.kind}>
          {#if row.kind === "gap"}
            <td class="gap" colspan="2">{row.count} unchanged {lines(row.count)}</td>
          {:else if row.kind === "more"}
            <td class="gap" colspan="2" data-testid="diff-more"
              >{row.count} more {lines(row.count)} not shown</td
            >
          {:else if row.kind === "same"}
            <td class="cell">{@render line(row)}</td>
            <td class="cell">{@render line(row)}</td>
          {:else}
            {@render side(row.other, "remove")}
            {@render side(row.current, "add")}
          {/if}
        </tr>
      {/each}
    </tbody>
  </table>
</div>

<style>
  .scroll {
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-2);
    overflow: auto;
    max-height: 55vh;
  }

  table {
    width: 100%;
    table-layout: fixed;
    border-collapse: separate;
    border-spacing: 0;
    font-size: var(--tandem-text-xs);
    line-height: 1.5;
    color: var(--tandem-fg);
  }

  th {
    position: sticky;
    top: 0;
    padding: var(--tandem-space-1) var(--tandem-space-2);
    background: var(--tandem-surface-sunk);
    border-bottom: 1px solid var(--tandem-border);
    color: var(--tandem-fg-muted);
    font-weight: 600;
    text-align: start;
  }
  th + th,
  td + td {
    border-inline-start: 1px solid var(--tandem-border);
  }

  .cell {
    position: relative; /* keeps the hidden "Changed:" inside the scroll box */
    padding: 0 var(--tandem-space-2);
    vertical-align: top;
    font-family: var(--tandem-font-mono, monospace);
    overflow-wrap: anywhere;
  }
  /* On the text alone: the cell's own markup has line breaks that would show. */
  .text {
    white-space: pre-wrap;
  }
  .cell--remove {
    background: var(--tandem-error-bg);
    color: var(--tandem-error-fg-strong);
  }
  .cell--add {
    background: var(--tandem-success-bg);
    color: var(--tandem-success-fg-strong);
  }
  .cell--none {
    background: var(--tandem-surface-sunk);
  }

  .gap {
    padding: 0 var(--tandem-space-2);
    color: var(--tandem-fg-subtle);
    background: var(--tandem-surface-sunk);
    font-style: italic;
    text-align: center;
  }

  .word-changed {
    border-radius: 2px;
    background: color-mix(in srgb, currentColor 18%, transparent);
    font-weight: 600;
  }
</style>
