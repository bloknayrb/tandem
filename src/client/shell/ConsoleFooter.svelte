<script lang="ts">
import type { Editor } from "@tiptap/core";
import type { RemappableShortcutId } from "../actions/keybindings";
import { createReadingProgress } from "./reading-progress.svelte";

let {
  editor,
  pages,
  labels,
  onCommands,
  onHelp,
  onSettings,
}: {
  editor: Editor | null;
  /** A `.pmd`'s pages, while they lie over the text. */
  pages: HTMLElement | null;
  labels: ReadonlyMap<RemappableShortcutId, string>;
  onCommands: () => void;
  onHelp: () => void;
  onSettings: (e: MouseEvent) => void;
} = $props();

const reading = createReadingProgress(
  () => editor,
  () => pages,
);
const progress = $derived(reading.value === null ? null : Math.round(reading.value * 100));
</script>

<section class="console-footer" aria-label="Console controls">
  {#if progress !== null}
    <div class="console-progress" aria-label="Document scroll position" role="meter"
      aria-valuenow={progress} aria-valuemin="0" aria-valuemax="100">
      <span>{progress}% read</span>
      <div class="console-progress-segments" aria-hidden="true">
        {#each Array(10) as _, index (index)}
          <i style:--segment-fill={`${Math.max(0, Math.min(100, (progress - index * 10) * 10))}%`}></i>
        {/each}
      </div>
    </div>
  {/if}
  <button type="button" onclick={onCommands}>Commands <kbd>{labels.get("toggle-palette")}</kbd></button>
  <button type="button" onclick={onHelp}>Shortcuts <kbd>?</kbd></button>
  <button type="button" onclick={onSettings}>Settings <kbd>{labels.get("settings")}</kbd></button>
</section>
