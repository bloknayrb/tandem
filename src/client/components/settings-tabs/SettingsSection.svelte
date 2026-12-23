<script lang="ts">
import type { Snippet } from "svelte";
import type { HTMLAttributes } from "svelte/elements";
import {
  SETTINGS_SECTIONS,
  type SettingsSectionId,
  sectionHeadingId,
} from "../../settings/destinations";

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
  /** Id of the one field the section is, so clicking its heading reaches it. */
  labelFor?: string;
  /** Shown at the end of the heading's row: a current value, a reset button. */
  aside?: Snippet;
  children?: Snippet;
}

let { id, level = 3, labelFor, aside, children, ...rest }: Props = $props();
</script>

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
      {#if labelFor}
        <label for={labelFor}>{SETTINGS_SECTIONS[id].label}</label>
      {:else}
        {SETTINGS_SECTIONS[id].label}
      {/if}
    </svelte:element>
    {@render aside?.()}
  </div>
  {@render children?.()}
</section>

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
