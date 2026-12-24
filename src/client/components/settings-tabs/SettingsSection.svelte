<script lang="ts">
import type { Snippet } from "svelte";
import type { HTMLAttributes } from "svelte/elements";
import {
  SETTINGS_SECTIONS,
  type SettingsSectionId,
  sectionHeadingId,
} from "../../settings/destinations";
import { settingsNav } from "../../settings/nav";

/**
 * One section of a settings page: a heading a jump can land on, and what it
 * covers. The label comes from the destinations table, so a link's text and the
 * heading it leads to cannot drift apart.
 *
 * The `<section>` stays unnamed on purpose: naming it would make every section
 * a landmark.
 */
interface Props extends Omit<HTMLAttributes<HTMLElement>, "id"> {
  id: SettingsSectionId;
  /** 4 for a section inside another one. */
  level?: 3 | 4;
  /** Shown at the end of the heading's row: a current value, a reset button. */
  aside?: Snippet;
  /** False while its controls can't be shown. An ordinary visit then leaves the
   * whole section out. */
  ready?: boolean;
  /**
   * Why it isn't ready, for a visit that asked for this section. The heading is
   * the same element before and after, so focus on it survives the answer.
   */
  unready?: Snippet;
  children?: Snippet;
}

let { id, level = 3, aside, ready = true, unready, children, ...rest }: Props = $props();

const nav = settingsNav();
const explaining = $derived(!ready && unready !== undefined && nav?.requested === id);
</script>

{#if ready || explaining}
<section data-settings-section={id} {...rest}>
  <div class="settings-section-head">
    <svelte:element
      this={`h${level}`}
      id={sectionHeadingId(id)}
      class="settings-section-heading"
      class:nested={level === 4}
      tabindex="-1"
      data-settings-heading
    >
      {SETTINGS_SECTIONS[id].label}
    </svelte:element>
    {#if ready}{@render aside?.()}{/if}
  </div>
  {#if ready}
    {@render children?.()}
  {:else}
    <div class="settings-hint" role="status">{@render unready?.()}</div>
  {/if}
</section>
{/if}

<style>
  .settings-section-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--tandem-space-2);
    margin-bottom: var(--tandem-space-2);
  }

  .settings-section-heading {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
    line-height: 1.4;
    color: var(--tandem-fg);
    border-radius: var(--tandem-r-1);
    /* Clear of the pane's faded top edge (24px) when a jump scrolls it there. */
    scroll-margin-top: 36px;
  }

  .settings-section-heading.nested {
    font-size: 13px;
  }

  /* A click also focuses a heading; only a jump marks one. */
  .settings-section-heading:focus {
    outline: none;
  }

  /* Set by the jump, for mouse users too. An outline, so it is a shape and not
     only a color, and forced colors keep it. */
  .settings-section-heading:global([data-reached]) {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 4px;
  }
</style>
