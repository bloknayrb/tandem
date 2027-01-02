<script lang="ts">
import { createUpdateAvailable } from "../hooks/useUpdateAvailable.svelte";
import { getKnownUpdate } from "../hooks/useUpdaterChannel.svelte";

const updater = createUpdateAvailable();
</script>

{#if updater.showDot}
  <span data-testid="titlebar-update-available-dot"></span>
{/if}
<button type="button" data-testid="harness-acknowledge" onclick={() => updater.acknowledge()}>
  acknowledge
</button>
<output data-testid="harness-version">{JSON.stringify(getKnownUpdate())}</output>
