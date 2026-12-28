<script lang="ts">
import { formatChord } from "../actions/keybindings";
import LiveRegion from "../components/LiveRegion.svelte";
import { changeWebViewZoom, webViewZoom } from "./webview-zoom.svelte";
import { zoomLabel } from "./zoom-steps";

/**
 * The window's zoom in the status bar whenever it isn't 100%, and the way back
 * with the mouse. Ctrl+scroll changes the zoom by accident as easily as on
 * purpose, and the Display menu goes with a hidden formatting bar.
 */
const zoom = $derived(webViewZoom());
const resetKeys = formatChord({ ctrlOrMeta: true, alt: false, shift: false, code: "Digit0" });
const zoomed = $derived(zoom !== null && zoom !== 1);
// Nothing at launch: the zoom is read out only once it has changed.
let first: number | null = null;
let said = $state("");
$effect(() => {
  if (zoom === null) return;
  if (first === null) first = zoom;
  else said = `Zoom ${zoomLabel(zoom)}`;
});

function reset(e: MouseEvent) {
  // The button goes at 100%. Pressed from the keyboard, it would take the focus with it.
  const focused = document.activeElement === e.currentTarget;
  changeWebViewZoom("reset");
  if (focused) document.querySelector<HTMLElement>(".tandem-editor")?.focus();
}
</script>

{#if zoomed && zoom !== null}
  <button
    type="button"
    class="status-zoom"
    data-testid="status-zoom-reset"
    title={`Reset zoom to 100% (${resetKeys})`}
    aria-label={`Zoom ${zoomLabel(zoom)}. Reset to 100%`}
    onmousedown={(e) => e.preventDefault()}
    onclick={reset}
  >
    Zoom {zoomLabel(zoom)}
  </button>
{/if}
<LiveRegion srOnly message={said} data-testid="status-zoom-live" />

<style>
  .status-zoom {
    flex-shrink: 0;
    min-height: 24px;
    padding: 0 4px;
    border: none;
    background: none;
    color: var(--tandem-fg-muted);
    font: inherit;
    white-space: nowrap;
    cursor: pointer;
  }
  .status-zoom:hover {
    color: var(--tandem-fg);
    text-decoration: underline;
  }
  .status-zoom:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 2px;
    border-radius: var(--tandem-r-1);
  }
</style>
