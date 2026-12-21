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
  onSettings: () => void;
} = $props();

let progress = $state<number | null>(null);

$effect(() => {
  progress = null;
  if (!editor || editor.isDestroyed) return;
  const content = editor.view.dom;
  const viewport = content.closest<HTMLElement>(".editor-scroll");
  if (!viewport) return;
  const update = () => {
    const range = viewport.scrollHeight - viewport.clientHeight;
    progress =
      range > 0 ? Math.round(Math.max(0, Math.min(1, viewport.scrollTop / range)) * 100) : null;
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

<div class="console-footer">
  {#if progress !== null}
    <span aria-label="Document scroll position" role="meter" aria-valuenow={progress}
      aria-valuemin="0" aria-valuemax="100">{progress}% read</span>
  {/if}
  <button type="button" onclick={onCommands}>Commands <kbd>{labels.get("toggle-palette")}</kbd></button>
  <button type="button" onclick={onHelp}>Shortcuts <kbd>?</kbd></button>
  <button type="button" onclick={onSettings}>Settings <kbd>{labels.get("settings")}</kbd></button>
</div>
