<script lang="ts">
import type { Editor } from "@tiptap/core";
import { getCount } from "../status/word-count-cycle";
import { createCoalescingTick } from "../utils/coalescing-tick";
import type { HeadingEntry } from "../utils/headings";

let {
  editor,
  headings,
  index,
}: {
  editor: Editor;
  headings: HeadingEntry[];
  index: number;
} = $props();

const section = $derived(headings[index]);
let revision = $state(0);
$effect(() => {
  const ed = editor;
  if (ed.isDestroyed) return;
  const changed = createCoalescingTick(() => {
    if (!ed.isDestroyed) revision++;
  });
  ed.on("update", changed);
  return () => {
    ed.off("update", changed);
  };
});
const words = $derived.by(() => {
  void revision;
  return getCount(editor, "words");
});
</script>

<div class="console-readout">
  <span>{section ? `Section ${String(index + 1).padStart(2, "0")}` : "Document"}</span>
  {#if section?.text}
    <b title={section.text}>{section.text}</b>
  {/if}
  <i aria-hidden="true"></i>
  <span>{words.toLocaleString()} {words === 1 ? "word" : "words"}</span>
</div>

<style>
  .console-readout {
    position: absolute;
    inset: var(--tandem-rail-top-clearance) calc(var(--tandem-space-5) + 2px) auto;
    display: flex;
    align-items: center;
    gap: 10px;
    height: 30px;
    color: var(--tandem-lcars-orange);
    font: 600 15px / 1.3 var(--tandem-font-sans);
    letter-spacing: 0.055em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  b {
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--tandem-lcars-tan);
    font-weight: 500;
    letter-spacing: 0.02em;
    text-transform: none;
  }
  i {
    flex: 1 0 18px;
    border-top: 3px solid var(--tandem-lcars-periwinkle);
  }
  span:last-child {
    color: var(--tandem-lcars-periwinkle);
  }
  @container editor-pane (width < 340px) {
    b { display: none; }
    .console-readout { font-size: 12px; gap: 5px; }
    i { flex-basis: 0; }
  }
  @container editor-pane (width < 195px) {
    .console-readout { display: none; }
  }
</style>
