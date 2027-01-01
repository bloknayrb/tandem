<script lang="ts">
import type { CardTab } from "./console-card-tabs";

/** The Console theme's tabs on a card's side; no other theme shows them. */
let { tabs }: { tabs: CardTab[] } = $props();
</script>

<span class="console-card-tabs" hidden>
  {#each tabs as tab (tab.text)}
    <span
      class="console-card-tab"
      data-kind={tab.kind}
      title={tab.title}
      aria-hidden={tab.echo ? "true" : undefined}>{tab.text}</span
    >
  {/each}
</span>
