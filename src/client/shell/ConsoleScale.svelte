<script lang="ts">
import type { Editor } from "@tiptap/core";
import type * as Y from "yjs";
import type { Annotation } from "../../shared/types";
import { type DrawnBox, drawnBox } from "../editor/drawn-box";
import { contentExtent } from "../editor/scroll-pill";
import { SPACER_SELECTOR } from "../editor/scroll-pill-controller";
import { openPeekComments, peekMark } from "../panels/peek-preview";
import { annotationToPmRange, pmAnchorLookup } from "../positions";
import type { HeadingEntry } from "../utils/headings";
import { alongLane, apart, consoleScale, numbered, whenQuiet } from "./console-scale";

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

/** Where a box is on the lane. */
function onLane(box: DrawnBox, view: HTMLElement): number {
  const spacer = view.querySelector<HTMLElement>(SPACER_SELECTOR)?.offsetHeight ?? 0;
  const { contentHeight } = contentExtent({
    scrollHeight: view.scrollHeight,
    clientHeight: view.clientHeight,
    trailingSpacerPx: spacer,
  });
  const y = box.top - view.getBoundingClientRect().top + view.scrollTop;
  return alongLane(y, contentHeight, lane.clientHeight);
}

function placeMarker(view: HTMLElement): void {
  if (editor.isDestroyed) return;
  const box = drawnBox(editor.view, editor.state.selection.head);
  const middle = { ...box, top: (box.top + box.bottom) / 2 };
  marker.style.translate = `0 ${onLane(middle, view)}px`;
}

function measure(view: HTMLElement): void {
  if (editor.isDestroyed) return;
  const { doc } = editor.state;
  const seen = new Map<Element, DrawnBox>();

  const listed = headings.map((heading, i) => ({ ...heading, index: i }));
  const top = listed.length > MAX_HEADINGS ? listed.filter((h) => h.level <= 2) : listed;
  const places = top.slice(0, MAX_HEADINGS).flatMap(({ pos, level, index }) => {
    const el = pos < doc.content.size ? editor.view.nodeDOM(pos) : null;
    // A heading in a folded section has no box.
    if (!(el instanceof HTMLElement) || el.getClientRects().length === 0) return [];
    return { at: onLane(el.getBoundingClientRect(), view), level, index };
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
        return { at: onLane(box, view), ...peekMark(annotation) };
      }),
    4,
  );
  placeMarker(view);
}

$effect(() => {
  const view = scroller;
  const ed = editor;
  void [annotations, headings, ydoc];
  if (!view || ed.isDestroyed) return;
  const all = whenQuiet(() => measure(view), 150);
  let frame = 0;
  const cursor = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => placeMarker(view));
  };
  const edited = () => {
    cursor();
    all.poke();
  };
  // The text's own height, and the lane's: nothing here runs on a scroll.
  const sizes = new ResizeObserver(all.poke);
  for (const el of [view, lane, ed.view.dom]) sizes.observe(el);
  ed.on("selectionUpdate", cursor);
  ed.on("update", edited);
  all.poke();
  return () => {
    all.cancel();
    cancelAnimationFrame(frame);
    sizes.disconnect();
    ed.off("selectionUpdate", cursor);
    ed.off("update", edited);
  };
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
