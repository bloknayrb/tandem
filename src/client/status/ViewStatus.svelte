<script lang="ts">
import LiveRegion from "../components/LiveRegion.svelte";
import { createTandemSettings } from "../hooks/useTandemSettings.svelte";
import { textPx } from "../settings/text-size";
import ZoomStatus from "../zoom/ZoomStatus.svelte";

/** How the document is shown: the window's zoom, and changes of the text size read out. */
const store = createTandemSettings();
const px = $derived(textPx(store.settings));
// Nothing at launch, as for the zoom.
let first: number | null = null;
let said = $state("");
$effect(() => {
  if (first === null) first = px;
  else said = `Text size ${px} px`;
});
</script>

<ZoomStatus />
<LiveRegion srOnly message={said} data-testid="status-text-size-live" />
