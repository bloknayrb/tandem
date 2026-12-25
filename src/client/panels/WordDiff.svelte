<script lang="ts">
import type { DiffSegment } from "../utils/word-diff";

interface Props {
  /** From `diffWords`; the caller handles its `null`. */
  segments: DiffSegment[];
}

let { segments }: Props = $props();
</script>

<!-- No whitespace between the parts: both callers render `pre-wrap`.
     Struck and underlined as well as coloured, so the difference does not rest
     on colour alone. -->
{#each segments as segment, i (i)}{#if segment.type === "equal"}<span>{segment.text}</span
    >{:else if segment.type === "del"}<del>{segment.text}</del>{:else}<ins>{segment.text}</ins
    >{/if}{/each}

<style>
  del {
    text-decoration: line-through;
    color: var(--tandem-error-fg-strong);
    background-color: var(--tandem-error-bg);
    border-radius: var(--tandem-r-1);
  }
  ins {
    text-decoration: underline;
    color: var(--tandem-success-fg-strong);
    background-color: var(--tandem-success-bg);
    border-radius: var(--tandem-r-1);
  }
</style>
