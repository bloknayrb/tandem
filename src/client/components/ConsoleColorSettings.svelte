<script lang="ts">
import { createRadioGroup } from "../hooks/useRadioGroup.svelte";
import { sectionHeadingId } from "../settings/destinations";
import { CONSOLE_COLORS, type ConsoleColors, consoleColors } from "../shell/console-colors.svelte";
import "./settings-card.css";

const LABEL: Record<ConsoleColors, string> = { classic: "Classic", slate: "Slate" };

const rg = createRadioGroup<ConsoleColors>(
  () => consoleColors.current,
  CONSOLE_COLORS,
  (colors) => consoleColors.set(colors),
);
</script>

<div
  role="radiogroup"
  aria-labelledby={sectionHeadingId("console-colors")}
  tabindex="-1"
  onkeydown={rg.handleKeyDown}
  style="display: flex; gap: var(--tandem-space-2);"
>
  {#each CONSOLE_COLORS as colors (colors)}
    <button
      type="button"
      data-testid={`console-colors-${colors}-btn`}
      role="radio"
      aria-checked={consoleColors.current === colors}
      tabindex={rg.tabIndexFor(colors)}
      onclick={() => rg.activate(colors)}
      class="settings-card"
    >
      {LABEL[colors]}
    </button>
  {/each}
</div>
<div class="settings-hint" style="margin-top: var(--tandem-space-1);">
  Classic is orange and lilac. Slate is grey and blue.
</div>
<!-- Always there: screen readers announce a change inside a status, not a new one. -->
<span role="status">
  {#if !consoleColors.remembered}
    This window can't save that choice. It lasts until you close the window.
  {/if}
</span>
