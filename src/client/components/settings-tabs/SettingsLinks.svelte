<script lang="ts">
import type { SettingsSectionId } from "../../settings/destinations";
import { settingsNav } from "../../settings/nav";
import SettingsLink from "./SettingsLink.svelte";

/** One line of links after a lead-in, such as "On this page:". */
interface Props {
  lead: string;
  to: readonly (SettingsSectionId | { section: SettingsSectionId; label: string })[];
}

let { lead, to }: Props = $props();

const nav = settingsNav();
const links = $derived(
  to
    .map((item) => (typeof item === "string" ? { section: item, label: undefined } : item))
    .filter(({ section }) => nav?.canReach(section)),
);
</script>

{#if links.length > 0}
  <p class="settings-hint settings-links">
    <span>{lead}</span>
    {#each links as { section, label } (section)}
      <SettingsLink to={section} {label} />
    {/each}
  </p>
{/if}

<style>
  .settings-links {
    display: flex;
    flex-wrap: wrap;
    gap: var(--tandem-space-1) var(--tandem-space-3);
    margin: var(--tandem-space-2) 0 0;
  }
</style>
