<script lang="ts">
import type { Editor } from "@tiptap/core";
import type * as Y from "yjs";
import type { Annotation } from "../../shared/types";
import { type DrawnBox, drawnBox } from "../editor/drawn-box";
import { contentExtent } from "../editor/scroll-pill";
import { SPACER_SELECTOR } from "../editor/scroll-pill-controller";
import { createScheduler } from "../hooks/useMarginPositions.svelte";
import { openPeekComments, peekMark } from "../panels/peek-preview";
import { annotationToPmRange, pmAnchorLookup } from "../positions";
import { debounce } from "../utils/debounce";
import type { HeadingEntry } from "../utils/headings";
import { alongLane, apart, consoleScale, consoleScaleForm, numbered } from "./console-scale";

let {
  editor,
  ydoc,
  scroller,
  annotations,
  headings,
  index,
}: {
  editor: Editor;
  ydoc: Y.Doc | null;
  scroller: HTMLElement | null;
  annotations: Annotation[];
  headings: HeadingEntry[];
  /** The section being read, or -1. */
  index: number;
} = $props();

/** Each costs a layout read in a pass, and more than this can't be told apart. */
const MAX_COMMENTS = 300;
const MAX_HEADINGS = 200;

let lane: HTMLElement;
let marker: HTMLElement;
let ticks = $state.raw<{ at: number; level: number; index: number; label: boolean }[]>([]);
let marks = $state.raw<{ at: number; kind: string; tint: string | undefined }[]>([]);

/** Turns a height in the window into a place on the lane. */
function laneOf(view: HTMLElement): (y: number) => number {
  // A child, so that looking for it doesn't walk the whole document.
  const spacer = view.querySelector<HTMLElement>(`:scope > ${SPACER_SELECTOR}`);
  const { contentHeight } = contentExtent({
    scrollHeight: view.scrollHeight,
    clientHeight: view.clientHeight,
    trailingSpacerPx: spacer?.offsetHeight ?? 0,
  });
  const top = view.getBoundingClientRect().top - view.scrollTop;
  const height = lane.clientHeight;
  return (y) => alongLane(y - top, contentHeight, height);
}

function placeMarker(view: HTMLElement): void {
  if (editor.isDestroyed) return;
  const box = drawnBox(editor.view, editor.state.selection.head);
  marker.style.translate = `0 ${laneOf(view)((box.top + box.bottom) / 2)}px`;
}

function measure(view: HTMLElement): void {
  if (editor.isDestroyed) return;
  const { doc } = editor.state;
  const seen = new Map<Element, DrawnBox>();
  const at = laneOf(view);

  // The slim form shows no ticks.
  const shown = consoleScaleForm() === "full" ? headings : [];
  const listed = shown.map((heading, i) => ({ ...heading, index: i }));
  const top = listed.length > MAX_HEADINGS ? listed.filter((h) => h.level <= 2) : listed;
  const places = top.slice(0, MAX_HEADINGS).flatMap(({ pos, level, index }) => {
    const el = pos < doc.content.size ? editor.view.nodeDOM(pos) : null;
    // A heading in a folded section has no box.
    if (!(el instanceof HTMLElement) || el.getClientRects().length === 0) return [];
    return { at: at(el.getBoundingClientRect().top), level, index };
  });
  const labels = numbered(places, 16);
  ticks = places.map((place, i) => ({ ...place, label: labels[i] }));

  const lookup = ydoc ? pmAnchorLookup(ydoc, doc) : undefined;
  marks = apart(
    openPeekComments(annotations)
      .slice(0, MAX_COMMENTS)
      .flatMap((annotation) => {
        const range = annotationToPmRange(annotation, doc, ydoc, lookup);
        if (!range) return [];
        const box = drawnBox(editor.view, range.from, range.to, seen);
        return { at: at(box.top), ...peekMark(annotation) };
      }),
    4,
  );
  placeMarker(view);
}

let again: (() => void) | undefined;

$effect(() => {
  const view = scroller;
  const ed = editor;
  if (!view || ed.isDestroyed || !consoleScaleForm()) return;
  const all = debounce(() => measure(view), 150);
  const cursor = createScheduler(() => placeMarker(view));
  const edited = () => {
    cursor.schedule();
    all();
  };
  // The text's own height, and the lane's: nothing here runs on a scroll.
  const sizes = new ResizeObserver(() => all());
  for (const el of [view, lane, ed.view.dom]) sizes.observe(el);
  ed.on("selectionUpdate", cursor.schedule);
  ed.on("update", edited);
  again = all;
  all();
  return () => {
    again = undefined;
    all.cancel();
    cursor.cancel();
    sizes.disconnect();
    ed.off("selectionUpdate", cursor.schedule);
    ed.off("update", edited);
  };
});
// Apart from the listeners: `headings` is a new list on every key.
$effect(() => {
  void [annotations, headings, ydoc];
  again?.();
});
</script>

<div class="console-scale" data-testid="console-scale" aria-hidden="true" use:consoleScale>
  <i class="end"></i>
  <i class="end foot"></i>
  <div class="lane" bind:this={lane}>
    {#each marks as mark (mark.at)}
      <span
        class="mark"
        data-kind={mark.kind}
        style:top="{mark.at}px"
        style:background={mark.tint}
      ></span>
    {/each}
    {#each ticks as tick (tick.index)}
      <span class="tick" class:current={tick.index === index} style:top="{tick.at}px">
        {#if tick.label}{String(tick.index + 1).padStart(2, "0")}{/if}
      </span>
    {/each}
    <span class="marker" bind:this={marker}></span>
  </div>
</div>
