<script lang="ts">
import {
  SETTINGS_SECTIONS,
  type SettingsSectionId,
  settingsSection,
} from "../../settings/destinations";
import { settingsNav } from "../../settings/nav";

/**
 * A text button that goes to another section of Settings. It renders nothing
 * where that section does not exist, so a sentence around it must read well
 * without it, or be left out along with it.
 */
interface Props {
  to: SettingsSectionId;
  /** Its text, when the section's own name does not fit where it stands. */
  label?: string;
}

let { to, label }: Props = $props();

const nav = settingsNav();
</script>

{#if nav?.canReach(to)}
  <button
    type="button"
    class="settings-link"
    data-testid={`settings-link-${to}`}
    onclick={() => nav.goTo(settingsSection(to))}>{label ?? SETTINGS_SECTIONS[to].label}</button
  >
{/if}

<style>
  .settings-link {
    padding: 0;
    border: none;
    border-radius: var(--tandem-r-1);
    background: none;
    color: var(--tandem-accent-fg-strong);
    font: inherit;
    text-align: left;
    text-decoration: underline;
    text-underline-offset: 2px;
    cursor: pointer;
  }

  .settings-link:hover {
    color: var(--tandem-fg);
  }

  .settings-link:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 2px;
  }

  /* The accent text color becomes HighlightText here, which is not made to be
     read on the page's own background. */
  @media (forced-colors: active) {
    .settings-link,
    .settings-link:hover {
      color: LinkText;
    }
  }
</style>
