<script lang="ts">
import { isTauriRuntime } from "@client/tauri/runtime.js";
import type { TandemMode } from "../../shared/types";
import ModeToggle from "../editor/toolbar/ModeToggle.svelte";
import { consoleBarHeight } from "./console-bar-height";

let {
  tandemMode,
  onModeChange,
  defaultModelLabel,
  onOpenModelsSettings,
  footer = false,
}: {
  tandemMode?: TandemMode;
  onModeChange?: (mode: TandemMode) => void;
  defaultModelLabel?: string | null;
  onOpenModelsSettings?: (e: MouseEvent) => void;
  footer?: boolean;
} = $props();
</script>

{#if footer}
  <!-- Keep the painted elbow out of the controls' contrast background. -->
  <span class="console-elbow" aria-hidden="true" use:consoleBarHeight></span>
{/if}
<div class="title-bar-actions">
  {#if defaultModelLabel && onOpenModelsSettings}
    <button
      type="button"
      class={["model-chip", footer && "console-cell console-cell--ai"]}
      data-testid="titlebar-default-model"
      aria-label={`Chat is set to your local model: ${defaultModelLabel}. Open Settings → Models & chat.`}
      title={`Chat is set to your local model: ${defaultModelLabel}`}
      onclick={onOpenModelsSettings}
    >
      <span class="model-chip-dot" aria-hidden="true"></span>
      <span class="model-chip-label console-as-written">{defaultModelLabel}</span>
    </button>
  {/if}
</div>

{#if tandemMode && onModeChange}
  <div
    class="title-bar-mode"
    class:native-window-row={!footer && isTauriRuntime()}
    data-tauri-drag-region="false"
  >
    <ModeToggle {tandemMode} {onModeChange} />
  </div>
{/if}

<style>
  .title-bar-actions {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
    padding: 0 var(--tandem-space-2);
    flex-shrink: 0;
    /* Same z-index lift reason as .title-bar-center — buttons need to sit
       above decorum's overlay drag-region to receive clicks. */
    position: relative;
    z-index: var(--tandem-z-titlebar);
  }

  .title-bar-mode {
    display: inline-flex;
    align-items: center;
    flex: 0 0 auto;
    position: relative;
    z-index: var(--tandem-z-titlebar);
  }
  .title-bar-mode.native-window-row {
    height: 30px;
    margin-top: -14px;
    align-self: flex-start;
  }

  /* #659 default-model chip. Also used in the Console footer. Clicking
     opens Settings → Models & chat. Compact so it doesn't crowd the toolbar; the
     accent-tinted dot signals "active model" without occupying the same
     visual slot as the Claude-active status dot on the brand side. */
  .model-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 22px;
    padding: 0 8px;
    margin: 0 4px;
    background: var(--tandem-surface);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-pill);
    color: var(--tandem-fg-muted);
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    max-width: 160px;
  }
  .model-chip:hover {
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg);
  }
  .model-chip-dot {
    width: 6px;
    height: 6px;
    border-radius: var(--tandem-r-circle);
    background: var(--tandem-accent);
    flex-shrink: 0;
  }
  .model-chip-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

</style>
