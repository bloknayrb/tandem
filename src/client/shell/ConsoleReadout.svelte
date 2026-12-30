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
  <div class="row">
    <span>{section ? `Section ${String(index + 1).padStart(2, "0")}` : "Document"}</span>
    {#if section?.text}
      <b title={section.text}>{section.text}</b>
    {/if}
    <i aria-hidden="true"></i>
    <span>{words.toLocaleString()} {words === 1 ? "word" : "words"}</span>
  </div>
</div>

<style>
  /* The size container is this box, never the editor column: in some engines a
     container captures fixed descendants, and the link editor is one. */
  .console-readout {
    position: absolute;
    inset: var(--tandem-rail-top-clearance) calc(var(--tandem-space-5) + 2px) auto;
    height: 30px;
    container: console-readout / inline-size;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 10px;
    height: 100%;
    color: var(--tandem-lcars-orange);
    font: 400 24px / 1.2 var(--tandem-font-sans);
    letter-spacing: 0.055em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  b {
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--tandem-lcars-tan);
    font-size: 17px;
    /* The row's own height: a shorter line clips the letters at the bottom. */
    line-height: 30px;
    font-weight: 500;
    letter-spacing: 0.02em;
    text-transform: none;
  }
  i {
    flex: 1 0 18px;
    border-top: 3px solid var(--tandem-lcars-periwinkle);
  }
  span:last-child {
    font-size: 16px;
    font-weight: 500;
    color: var(--tandem-lcars-periwinkle);
  }
  @container console-readout (width < 288px) {
    b { display: none; }
    .row { font-size: 18px; gap: 5px; }
    span:last-child { font-size: 13px; }
    i { flex-basis: 0; }
  }
  @container console-readout (width < 143px) {
    .row { display: none; }
  }
</style>
