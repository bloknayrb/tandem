<script lang="ts">
import type { Editor } from "@tiptap/core";
import type { RemappableShortcutId } from "../actions/keybindings";

let {
  editor,
  labels,
  onCommands,
  onHelp,
  onSettings,
}: {
  editor: Editor | null;
  labels: ReadonlyMap<RemappableShortcutId, string>;
  onCommands: () => void;
  onHelp: () => void;
  onSettings: (e: MouseEvent) => void;
} = $props();

let progress = $state<number | null>(null);

$effect(() => {
  progress = null;
  if (!editor || editor.isDestroyed) return;
  const content = editor.view.dom;
  const viewport = content.closest<HTMLElement>(".editor-scroll");
  if (!viewport) return;
  const update = () => {
    // The editor reserves trailing scroll space for outline jumps. Reading
    // progress reaches 100% when the content is visible, before that spacer.
    const lastBlock = content.lastElementChild ?? content;
    const range =
      viewport.scrollTop +
      lastBlock.getBoundingClientRect().bottom -
      viewport.getBoundingClientRect().top -
      viewport.clientHeight;
    progress =
      range > 0 ? Math.round(Math.max(0, Math.min(1, viewport.scrollTop / range)) * 100) : 100;
  };
  const observer = new ResizeObserver(update);
  observer.observe(content);
  observer.observe(viewport);
  viewport.addEventListener("scroll", update, { passive: true });
  update();
  return () => {
    observer.disconnect();
    viewport.removeEventListener("scroll", update);
  };
});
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
