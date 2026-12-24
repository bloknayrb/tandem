<script lang="ts">
import type { SettingsSectionId } from "../../settings/destinations";
import {
  normalizeSearch,
  type SettingsSearchFacts,
  type SettingsSearchResult,
  searchSettings,
} from "../../settings/search";
import LiveRegion from "../LiveRegion.svelte";
import { SR_ONLY_STYLE } from "../live-region";

/**
 * "Find a setting". It searches fixed text only: typing asks the server
 * nothing, changes nothing and leaves the page underneath as it is. Escape is
 * left to the dialog, which closes, as from any other field here.
 */
interface Props {
  facts: SettingsSearchFacts;
  canReach: (section: SettingsSectionId) => boolean;
  onPick: (section: SettingsSectionId) => void;
  onType: () => void;
}

let { facts, canReach, onPick, onType }: Props = $props();

/** How long typing has to pause before the results are read out. */
const ANNOUNCE_AFTER_MS = 500;
const NO_MATCH = "No matching settings. Try a shorter word or browse the sections.";

const uid = $props.id();
let inputEl: HTMLInputElement | undefined = $state();
let query = $state("");
let announcement = $state("");

const searching = $derived(normalizeSearch(query) !== "");
const results = $derived(searchSettings(query, facts, canReach));
const summary = $derived.by(() => {
  if (!searching) return "";
  const [first] = results;
  if (!first) return NO_MATCH;
  const count = results.length === 1 ? "1 setting" : `${results.length} settings`;
  return `${count} found. First: ${describe(first)}`;
});

function describe({ label, page, note }: SettingsSearchResult): string {
  return [label, page, note].filter(Boolean).join(", ");
}

$effect(() => {
  const next = summary;
  // Leaving is silent: whatever was gone to speaks for itself.
  const timer = setTimeout(() => (announcement = next), next ? ANNOUNCE_AFTER_MS : 0);
  return () => clearTimeout(timer);
});

export function clear(): void {
  query = "";
}

function onKeydown(e: KeyboardEvent): void {
  // An IME takes Enter to commit; WebKit reports that key as 229 alone.
  if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  if (results[0]) onPick(results[0].section);
}
</script>

<div class="settings-search">
  <label for={`${uid}-field`} style={SR_ONLY_STYLE}>Find a setting</label>
  <input
    bind:this={inputEl}
    bind:value={query}
    id={`${uid}-field`}
    type="text"
    class="settings-search-field"
    data-testid="settings-search-input"
    placeholder="Find a setting"
    autocomplete="off"
    spellcheck="false"
    oninput={onType}
    onkeydown={onKeydown}
  />
  {#if query}
    <button
      type="button"
      class="settings-search-clear"
      data-testid="settings-search-clear"
      onclick={() => {
        clear();
        inputEl?.focus();
      }}>Clear</button
    >
  {/if}
</div>
{#if searching}
  <div class="settings-search-results" data-testid="settings-search-results">
    {#if results.length > 0}
      <!-- role="list": WebKit drops the list from a <ul> styled without bullets. -->
      <ul role="list" aria-label="Matching settings">
        {#each results as result (`${result.section} ${result.label}`)}
          <li>
            <button
              type="button"
              class="settings-search-result"
              data-testid="settings-search-result"
              data-section={result.section}
              onclick={() => onPick(result.section)}
            >
              <span>{result.label} · {result.page}</span>
              {#if result.note}<span class="settings-search-note">{result.note}</span>{/if}
            </button>
          </li>
        {/each}
      </ul>
    {:else}
      <!-- Hidden from a screen reader, which hears it from the region below. -->
      <p class="settings-hint" data-testid="settings-search-none" aria-hidden="true">{NO_MATCH}</p>
    {/if}
  </div>
{/if}
<LiveRegion srOnly message={announcement} data-testid="settings-search-announcer" />

<style>
  .settings-search {
    position: relative;
    flex: 0 1 280px;
    min-width: 0;
  }

  .settings-search-field {
    box-sizing: border-box;
    width: 100%;
    padding: 5px 56px 5px 10px;
    font: inherit;
    font-size: 13px;
    color: var(--tandem-fg);
    background: var(--tandem-surface);
    border: 1px solid var(--tandem-border-strong);
    border-radius: var(--tandem-r-2);
  }

  .settings-search-field::placeholder {
    color: var(--tandem-fg-muted);
    opacity: 1;
  }

  .settings-search-clear {
    position: absolute;
    inset: 3px 3px 3px auto;
    padding: 0 8px;
    font: inherit;
    font-size: 12px;
    color: var(--tandem-fg-muted);
    background: none;
    border: none;
    border-radius: var(--tandem-r-2);
    cursor: pointer;
  }

  .settings-search-results {
    order: 1;
    flex: 1 0 100%;
    box-sizing: border-box;
    /* The dialog stops growing with the window, so this does too. */
    max-height: min(33vh, 224px);
    margin-bottom: var(--tandem-space-2);
    overflow-y: auto;
  }

  .settings-search-results ul {
    margin: 0;
    padding: 2px;
    list-style: none;
  }

  .settings-search-results p {
    margin: 0;
    padding: var(--tandem-space-2) 0;
  }

  .settings-search-result {
    display: flex;
    flex-wrap: wrap;
    gap: 0 var(--tandem-space-3);
    width: 100%;
    padding: 6px 10px;
    font: inherit;
    font-size: 13px;
    text-align: left;
    color: var(--tandem-fg);
    background: none;
    border: none;
    border-radius: var(--tandem-r-2);
    cursor: pointer;
  }

  .settings-search-note {
    color: var(--tandem-fg-muted);
  }

  .settings-search-result:hover,
  .settings-search-clear:hover {
    color: var(--tandem-fg);
    background: var(--tandem-surface-sunk);
  }

  .settings-search-field:focus-visible,
  .settings-search-result:focus-visible,
  .settings-search-clear:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 0;
  }

  @media (max-width: 640px) {
    .settings-search {
      order: 1;
      flex: 1 0 100%;
      margin-bottom: var(--tandem-space-2);
    }
  }

  /* The page keeps most of a short dialog. */
  @media (max-height: 512px) {
    .settings-search-results {
      max-height: calc((100vh - 140px) * 0.4);
    }
  }
</style>
