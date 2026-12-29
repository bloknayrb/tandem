<script lang="ts">
import { createRadioGroup } from "../../hooks/useRadioGroup.svelte";
import { reviewDirectEdits } from "../../hooks/useReviewDirectEdits.svelte";
import type { MarginLineReach, PrimaryTab } from "../../hooks/useTandemSettings.svelte";
import type { SettingsTabContext } from "../SettingsModal.svelte";
import "../settings-card.css";
import SettingsLinks from "./SettingsLinks.svelte";
import SettingsSection from "./SettingsSection.svelte";
import SettingsToggle from "./SettingsToggle.svelte";

/**
 * Settings → Panels & annotations. The file and the page id (`collaboration`)
 * keep their first name, which selectors rely on.
 */
let { settings, onUpdate, readOnly, connected }: SettingsTabContext = $props();

// Mirrors the Decorations menu: changing any row also unmutes the master
// overlay, in the same update.
const DECORATION_ROWS = [
  ["showAuthorship", "appearance-show-authorship", "Authorship colors"],
  ["showComments", "appearance-show-comments", "Comments"],
  ["showHighlights", "appearance-show-highlights", "Highlights"],
  ["showNotes", "appearance-show-notes", "Notes (private)"],
] as const;

const primaryTabRg = createRadioGroup<PrimaryTab>(
  () => settings.primaryTab,
  ["chat", "annotations"] as const,
  (p) => onUpdate({ primaryTab: p }),
  () => readOnly,
);

// Like the row above it, off limits while there are no cards.
const lineReachDisabled = $derived(readOnly || !settings.marginView);
const lineReachRg = createRadioGroup<MarginLineReach>(
  () => settings.marginLineReach,
  ["hover", "always"] as const,
  (marginLineReach) => onUpdate({ marginLineReach }),
  () => lineReachDisabled,
);
</script>

<SettingsSection id="side-panels">
  <div id="side-panels-default-tab" class="settings-section-label">Default side-panel tab</div>
  <div
    role="radiogroup"
    aria-labelledby="side-panels-default-tab"
    aria-describedby="side-panels-default-tab-hint"
    tabindex="-1"
    onkeydown={primaryTabRg.handleKeyDown}
    style="display: flex; gap: var(--tandem-space-2);"
  >
    <button
      data-testid="default-tab-chat-btn"
      role="radio"
      aria-checked={settings.primaryTab === "chat"}
      tabindex={primaryTabRg.tabIndexFor("chat")}
      aria-disabled={readOnly}
      onclick={() => primaryTabRg.activate("chat")}
      class="settings-card"
    >
      Chat
    </button>
    <button
      data-testid="default-tab-annotations-btn"
      role="radio"
      aria-checked={settings.primaryTab === "annotations"}
      tabindex={primaryTabRg.tabIndexFor("annotations")}
      aria-disabled={readOnly}
      onclick={() => primaryTabRg.activate("annotations")}
      class="settings-card"
    >
      Annotations
    </button>
  </div>
  <div
    id="side-panels-default-tab-hint"
    class="settings-hint"
    style="margin: var(--tandem-space-1) 0 var(--tandem-space-3);"
  >
    Chooses which tab is selected next time Tandem starts. To switch now, use Focus Chat or Toggle
    right panel in the command palette.
  </div>
  <SettingsToggle
    data-testid="appearance-rail-hover-reveal"
    label="Reveal closed panels on hover"
    checked={settings.railHoverReveal}
    disabled={readOnly}
    onToggle={(railHoverReveal) => onUpdate({ railHoverReveal })}
  >
    {#snippet hint()}
      Point at the edge of the closed outline or side panel to float it over the document, and
      click the edge to pin it open. When off, closed panels open only on a click.
    {/snippet}
  </SettingsToggle>
  <SettingsToggle
    data-testid="settings-modal-solo-rail-hidden-toggle"
    label="Hide side panel in Solo mode"
    checked={settings.soloRailHidden}
    disabled={readOnly}
    onToggle={(soloRailHidden) => onUpdate({ soloRailHidden })}
  >
    {#snippet hint()}It comes back when you return to Tandem mode.{/snippet}
  </SettingsToggle>
</SettingsSection>

<SettingsSection id="margin-cards" data-testid="settings-margin-annotations">
  <SettingsToggle
    data-testid="settings-modal-margin-view-toggle"
    label="Show annotations in the margins"
    checked={settings.marginView}
    disabled={readOnly}
    onToggle={(marginView) => onUpdate({ marginView })}
  >
    {#snippet hint()}
      <span data-testid="settings-modal-margin-view-hint">
        Cards sit beside the text they are about. They shrink when space is tight: click one, or
        its chevron, to expand it.
      </span>
    {/snippet}
  </SettingsToggle>
  <!-- It only means something while the cards are on, so it is off limits, with
       its value kept, while they are not. -->
  <SettingsToggle
    data-testid="settings-modal-margin-hide-with-panel-toggle"
    label="Hide margin cards when the side panel is pinned open"
    indented
    checked={settings.hideMarginWithRightPanel}
    disabled={readOnly || !settings.marginView}
    onToggle={(hideMarginWithRightPanel) => onUpdate({ hideMarginWithRightPanel })}
  >
    {#snippet hint()}
      <span data-testid="settings-modal-margin-hide-with-panel-hint">
        Your annotations stay in the panel's Annotations tab, and the cards return when you close
        it. A panel that only floats over the document, and the outline, leave them in place.
        {#if !settings.marginView}Turn on "Show annotations in the margins" to change this.{/if}
      </span>
    {/snippet}
  </SettingsToggle>
  <div class="line-reach">
    <div id="margin-line-reach" class="settings-section-label">
      Full line from a card to its words
    </div>
    <div
      role="radiogroup"
      aria-labelledby="margin-line-reach"
      aria-describedby="margin-line-reach-hint"
      tabindex="-1"
      onkeydown={lineReachRg.handleKeyDown}
      style="display: flex; gap: var(--tandem-space-2);"
    >
      <button
        data-testid="margin-line-reach-hover-btn"
        role="radio"
        aria-checked={settings.marginLineReach === "hover"}
        tabindex={lineReachRg.tabIndexFor("hover")}
        aria-disabled={lineReachDisabled}
        onclick={() => lineReachRg.activate("hover")}
        class="settings-card"
      >
        On mouse over
      </button>
      <button
        data-testid="margin-line-reach-always-btn"
        role="radio"
        aria-checked={settings.marginLineReach === "always"}
        tabindex={lineReachRg.tabIndexFor("always")}
        aria-disabled={lineReachDisabled}
        onclick={() => lineReachRg.activate("always")}
        class="settings-card"
      >
        All the time
      </button>
    </div>
    <div
      id="margin-line-reach-hint"
      class="settings-hint"
      style="margin-top: var(--tandem-space-1);"
    >
      On mouse over, each line stops at the edge of the text until you point at the card or its
      words, or select the card.
      {#if !settings.marginView}Turn on "Show annotations in the margins" to change this.{/if}
    </div>
  </div>
</SettingsSection>

<SettingsSection id="text-marks">
  {#if settings.decorationsMuted}
    <div
      class="settings-hint"
      data-testid="settings-marks-muted"
      style="margin-bottom: var(--tandem-space-2);"
    >
      All marks are hidden right now. To show them, press Restore decorations (the crossed-out eye
      beside the Decorations menu), or change a type here.
    </div>
  {/if}
  {#each DECORATION_ROWS as [field, testid, label] (field)}
    <SettingsToggle
      data-testid={testid}
      {label}
      checked={settings[field]}
      disabled={readOnly}
      onToggle={(on) =>
        onUpdate({ [field]: on, ...(settings.decorationsMuted ? { decorationsMuted: false } : {}) })}
    />
  {/each}
  <div class="settings-hint" style="margin-top: var(--tandem-space-1);">
    Hiding a type removes only its marks from the text. Cards, what is saved and what AI can see
    stay the same.
  </div>
</SettingsSection>

<SettingsSection id="direct-edits">
  <!-- Kept with your documents, not in this window's preferences, so a newer
       Tandem's settings don't lock it. -->
  <SettingsToggle
    data-testid="settings-review-direct-edits"
    label="Review the AI's direct edits"
    checked={reviewDirectEdits.on}
    disabled={!connected || !reviewDirectEdits.ready}
    onToggle={(on) => reviewDirectEdits.set(on)}
  >
    {#snippet hint()}
      Marks each change the AI makes in the text by itself, and lets you step through them to keep
      each one or put the earlier text back. The changes still appear at once, and ones made while
      this is off are not listed. Suggestions are not affected: they always wait for you.
      {#if !connected || !reviewDirectEdits.ready}Tandem has to be connected to change this.{/if}
    {/snippet}
  </SettingsToggle>
</SettingsSection>

<SettingsLinks
  lead="Elsewhere:"
  to={[
    "annotation-patterns",
    { section: "replies", label: "Reply notifications" },
    { section: "display-name", label: "Your display name" },
  ]}
/>

<style>
  /* In line with the indented toggle above it. */
  .line-reach {
    margin-top: var(--tandem-space-3);
    margin-left: var(--tandem-space-5);
  }
</style>
