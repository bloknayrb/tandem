<script lang="ts">
import type { Snippet } from "svelte";
import type { HTMLLabelAttributes } from "svelte/elements";
import { disabledControlStyle } from "../../utils/colors";

/**
 * One checkbox row: the box, its label and what it does.
 *
 * `data-testid` and any other attribute go on the `<label>`. Write the test id
 * as a literal at each call, where the selector snapshot can read it.
 */
interface Props extends Omit<HTMLLabelAttributes, "onchange"> {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: (checked: boolean) => void;
  /** The explanation under the row. */
  hint?: Snippet;
  /** Set in from the edge: it depends on the row above. */
  indented?: boolean;
}

let {
  label,
  checked,
  disabled = false,
  onToggle,
  hint,
  indented = false,
  ...rest
}: Props = $props();

const hintId = $props.id();
</script>

<div class="settings-toggle" class:indented>
  <label {...rest} class="settings-toggle-row" class:disabled>
    <input
      type="checkbox"
      {checked}
      {disabled}
      aria-describedby={hint ? hintId : undefined}
      onchange={(e) => onToggle(e.currentTarget.checked)}
      style="accent-color: var(--tandem-accent); {disabledControlStyle(disabled)}"
    />
    <span>{label}</span>
  </label>
  {#if hint}
    <div id={hintId} class="settings-hint settings-toggle-hint">{@render hint()}</div>
  {/if}
</div>

<style>
  .settings-toggle-row {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
    min-height: 24px;
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg);
    cursor: pointer;
  }

  .settings-toggle-row.disabled {
    cursor: default;
  }

  /* Fades with its box; a color change alone read as nearly normal text. */
  .settings-toggle-row.disabled span {
    opacity: 0.5;
  }

  .settings-toggle-hint {
    margin-top: var(--tandem-space-1);
  }

  .indented {
    padding-left: var(--tandem-space-5);
  }

  .settings-toggle + :global(.settings-toggle) {
    margin-top: var(--tandem-space-2);
  }
</style>
