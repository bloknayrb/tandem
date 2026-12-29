<script lang="ts">
import { type CompareResult, comparisonLabel } from "../utils/backups.js";
import { buildDiffRows, buildSideRows } from "../utils/compare.js";
import DiffTable from "./DiffTable.svelte";
import LiveRegion from "./LiveRegion.svelte";
import { SR_ONLY_STYLE } from "./live-region";

/**
 * A read-only diff of another version of a document against the
 * document as it is now (ADR-057, PR 4), with the fetch's loading and error
 * states, so both compare views (Version history, and the conflict banner's
 * Compare) show them alike. The caller fetches (`compareDocument`); `result`
 * is null while it runs. One column, or two with `sideBySide`.
 */

interface Props {
  result: CompareResult | null;
  sideBySide?: boolean;
}

const { result, sideBySide = false }: Props = $props();

function once<T>(make: () => T): () => T {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

const comparison = $derived(result?.ok ? result.comparison : null);
/** Of a `.pmd` only the text is compared, so "no differences" must never read as "the same file". */
const pmdNotes = $derived(
  comparison?.format === "pmd"
    ? [
        "Only the text is compared, written as Markdown. The pictures themselves and the file's " +
          "title, styles, comments, form answers and settings aren't, and may have changed too. " +
          "Keep and Reload both leave you with the ones in the file now.",
        ...(comparison.diskUnsafe
          ? [
              "Tandem can't save into the file as it is now on disk (Windows line endings, a " +
                "byte-order mark, or a missing end marker). If you keep your edits, use Save As " +
                "to write them to a Markdown copy.",
            ]
          : []),
      ]
    : [],
);
const noneText = $derived(
  comparison?.format === "pmd"
    ? comparison.truncated
      ? "The text is the same in the part compared."
      : "The text is the same."
    : comparison?.truncated
      ? "No differences in the part compared."
      : "No differences.",
);
const otherLabel = $derived(comparison ? comparisonLabel(comparison.otherLabel) : "");
/** Each layout is worked out once per comparison: a resize across the two must not diff again. */
const oneColumn = $derived(
  comparison && once(() => buildDiffRows(comparison.other, comparison.current)),
);
const twoColumns = $derived(
  comparison && once(() => buildSideRows(comparison.other, comparison.current)),
);
const rows = $derived(sideBySide ? null : (oneColumn?.() ?? null));
const sideRows = $derived(sideBySide ? (twoColumns?.() ?? null) : null);
/** How many rows the layout in use has; null when the diff gave up. */
const rowCount = $derived((sideBySide ? sideRows : rows)?.length ?? null);

/**
 * What the screen reader hears. Announced here, where the outcome is known: an
 * ok fetch can still be "too different to compare" once the diff gives up.
 */
const outcome = $derived(
  result === null
    ? "Comparing…"
    : !result.ok
      ? result.message
      : rowCount === null
        ? "These versions are too different to compare here."
        : rowCount === 0
          ? noneText
          : "Comparison shown.",
);
const status = $derived([outcome, ...pmdNotes].join(" "));
</script>

<LiveRegion srOnly message={status} data-testid="compare-live" />

{#if result === null}
  <p class="note">Comparing…</p>
{:else if !result.ok}
  <p class="note note--error" data-testid="compare-error">{result.message}</p>
{:else}
<div class="diff-view" data-testid="diff-view">
  {#if sideBySide && pmdNotes.length === 0}
    <p class="note">Your document is shown as saving would write it.</p>
  {:else if !sideBySide}
    <p class="legend">
      <span class="legend-remove">− {otherLabel}</span>
      <span class="legend-add"
        >+ {pmdNotes.length > 0
          ? "Your document now"
          : "The document now, as saving would write it"}</span
      >
    </p>
  {/if}
  {#if result.comparison.format === "md"}
    <p class="note" data-testid="diff-md-note">
      Some differences can be formatting only (such as <code>*</code> or <code>-</code> bullets):
      Tandem writes Markdown in its own style when it saves.
    </p>
  {/if}
  {#if pmdNotes.length > 0}
    <div class="pmd-notes" data-testid="diff-pmd-note">
      {#each pmdNotes as note (note)}
        <p class="note">{note}</p>
      {/each}
    </div>
  {/if}
  {#if result.comparison.truncated}
    <p class="note" data-testid="diff-truncated">
      These versions are large, so only their beginnings are compared, and a change near the
      end of the compared part may only be where the cut fell.
    </p>
  {/if}
  {#if rowCount === null}
    <p class="note" data-testid="diff-too-large">These versions are too different to compare here.</p>
  {:else if rowCount === 0}
    <p class="note" data-testid="diff-none">{noneText}</p>
  {:else if sideRows}
    <DiffTable rows={sideRows} {otherLabel} />
  {:else if rows}
    <div class="lines" role="list">
      {#each rows as row, i (i)}
        {#if row.kind === "gap"}
          <div class="line line--gap" role="listitem" data-testid="diff-line" data-kind="gap">
            {row.count} unchanged {row.count === 1 ? "line" : "lines"}
          </div>
        {:else if row.kind === "more"}
          <div class="line line--gap" role="listitem" data-testid="diff-more">
            {row.count} more {row.count === 1 ? "line" : "lines"} not shown
          </div>
        {:else}
          <div
            class="line line--{row.kind}"
            role="listitem"
            data-testid="diff-line"
            data-kind={row.kind}
          >
            <span class="marker" aria-hidden="true"
              >{row.kind === "add" ? "+" : row.kind === "remove" ? "−" : " "}</span
            >
            <span style={SR_ONLY_STYLE}
              >{row.kind === "add"
                ? "Only in the document now: "
                : row.kind === "remove"
                  ? `Only in ${otherLabel.toLowerCase()}: `
                  : ""}</span
            >
            {#if row.kind !== "same" && row.segments}
              <span class="text"
                >{#each row.segments as seg, k (k)}<span class:word-changed={seg.changed}
                    >{seg.text}</span
                  >{/each}</span
              >
            {:else}
              <span class="text">{row.text === "" ? " " : row.text}</span>
            {/if}
          </div>
        {/if}
      {/each}
    </div>
  {/if}
</div>
{/if}

<style>
  .diff-view {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
    min-height: 0;
  }

  .legend {
    display: flex;
    gap: var(--tandem-space-4);
    margin: 0;
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg-muted);
  }
  .legend-remove {
    color: var(--tandem-error-fg-strong);
  }
  .legend-add {
    color: var(--tandem-success-fg-strong);
  }

  .note {
    margin: 0;
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg-muted);
  }
  .pmd-notes {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
  }
  .note--error {
    color: var(--tandem-error-fg-strong);
  }

  .lines {
    font-family: var(--tandem-font-mono, monospace);
    font-size: var(--tandem-text-xs);
    line-height: 1.5;
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-2);
    overflow: auto;
    max-height: 55vh;
  }

  .line {
    position: relative;
    display: flex;
    gap: var(--tandem-space-2);
    padding: 0 var(--tandem-space-2);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .line--add {
    background: var(--tandem-success-bg);
    color: var(--tandem-success-fg-strong);
  }
  .line--remove {
    background: var(--tandem-error-bg);
    color: var(--tandem-error-fg-strong);
  }
  .line--gap {
    justify-content: center;
    color: var(--tandem-fg-subtle);
    background: var(--tandem-surface-sunk);
    font-style: italic;
  }

  .marker {
    flex: 0 0 auto;
    user-select: none;
  }
  .text {
    flex: 1 1 auto;
    min-width: 0;
  }

  .word-changed {
    border-radius: 2px;
    background: color-mix(in srgb, currentColor 18%, transparent);
    font-weight: 600;
  }

</style>
