<script lang="ts">
import { TANDEM_DOWNLOAD_URL } from "../../shared/constants";
import type { KnownUpdate } from "../hooks/useUpdaterChannel.svelte";
import LiveRegion from "./LiveRegion.svelte";
import "./tandem-banner.css";

interface Props {
  /**
   * #1431: the gate moved in here from App.svelte. While the `{#if}` lived at
   * the call site, the banner div was created together with its text, so the
   * live region it carried was never in the accessibility tree before the
   * change it was meant to announce.
   */
  visible: boolean;
  /** Null while no update is known; the component renders nothing then. */
  update: KnownUpdate | null;
  installing: boolean;
  onInstall: () => void;
  onDismiss: () => void;
}

let { visible, update, installing, onInstall, onDismiss }: Props = $props();

const ctaLabel = $derived.by(() => {
  if (update?.kind === "replaced") return installing ? "Restarting…" : "Restart now";
  return installing ? "Installing…" : "Restart to install";
});
</script>

<!-- No role/aria-live on the banner itself: one owner per message (§#1431). -->
<LiveRegion data-testid="updater-banner-live">
  {#if visible && update}
    <div
      class="tandem-banner tandem-banner--info"
      data-testid="updater-banner"
    >
      <span class="tandem-banner__icon" aria-hidden="true">
        <!-- Down-arrow-in-cloud glyph; inherits currentColor -->
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M20 16.58A5 5 0 0018 7h-1.26A8 8 0 104 15.25" />
          <path d="M12 12v8" />
          <path d="M8 16l4 4 4-4" />
        </svg>
      </span>
      <span class="tandem-banner__message">
        {#if update.kind === "replaced"}
          Tandem was updated. Restart it to finish.
        {:else}
          Tandem v{update.version} is available.
        {/if}
        {#if update.kind === "byHand" && update.command}
          Update it in your system's software updates, or in a terminal:
          <code
            class="updater-banner__command"
            data-testid="updater-banner-command"
            data-allow-context-menu
          >{update.command}</code>
        {:else if update.kind === "byHand"}
          Your package manager looks after this copy. Update it there.
        {/if}
      </span>
      {#if update.kind === "byHand"}
        <a
          class="tandem-banner__cta"
          data-testid="updater-banner-download"
          href={TANDEM_DOWNLOAD_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          Download it instead
        </a>
      {:else}
        <button
          type="button"
          class="tandem-banner__cta"
          data-testid="updater-banner-install"
          onclick={onInstall}
          disabled={installing}
        >
          {ctaLabel}
        </button>
      {/if}
      <button
        type="button"
        class="tandem-banner__dismiss"
        data-testid="updater-banner-dismiss"
        onclick={onDismiss}
        aria-label="Dismiss update notification"
      >
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M6 6l12 12M6 18L18 6" />
        </svg>
      </button>
    </div>
  {/if}
</LiveRegion>

<!-- Banner styles live in src/client/components/tandem-banner.css and are
     imported globally from <script> above — shared with ConnectionBanner. -->

<style>
  .updater-banner__command {
    font-family: var(--tandem-font-mono);
    user-select: all;
  }
  a.tandem-banner__cta {
    text-decoration: none;
  }
</style>
