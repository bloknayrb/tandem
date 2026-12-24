<script lang="ts">
import type { PropertyKind } from "./properties-source";

const { kind }: { kind: PropertyKind } = $props();

const PATHS: Record<PropertyKind, string> = {
  text: "M4 6h16M4 12h16M4 18h10",
  list: "M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01",
  tags: "M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9zM7.5 7.5h.01",
  number: "M5 9h14M5 15h14M10 4 8 20M16 4l-2 16",
  checkbox: "M7 4h10a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3zM8 12l3 3 5-6",
  date: "M6 5h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM4 10h16M8 3v4M16 3v4",
  datetime: "M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zM12 7v5l3 2",
  fixed: "M9 4 4 12l5 8M15 4l5 8-5 8",
};
</script>

<svg
  width="15"
  height="15"
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="1.8"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  <path d={PATHS[kind]} />
</svg>
