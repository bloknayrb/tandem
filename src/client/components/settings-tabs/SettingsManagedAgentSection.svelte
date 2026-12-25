<script lang="ts">
import { onDestroy, untrack } from "svelte";
import {
  ACP_AGENT_NAMES,
  ACP_ENABLED,
  type AcpAgentKind,
  type AcpStartMode,
  CODEX_AGENT_ENABLED,
  type ManagedAgentKind,
} from "../../../shared/acp/contract";
import { createAcpStatusStore } from "../../hooks/useAcpStatus.svelte";
import { createRadioGroup } from "../../hooks/useRadioGroup.svelte";
import { type SettingsSectionId, sectionHeadingId } from "../../settings/destinations";
import { acpStatusView } from "../../status/acp-status-view";
import SettingsLink from "./SettingsLink.svelte";
import SettingsSection from "./SettingsSection.svelte";

/**
 * Settings → AI Assistant: which assistant Tandem runs itself (Claude Code,
 * OpenCode or Codex), and that agent's status and start mode (ADR-060).
 *
 * Renders nothing while `ACP_ENABLED` is false.
 */

interface Props {
  enabled?: boolean;
}

/** What to know of one agent beside what holds for all. */
const ABOUT: Record<AcpAgentKind, string> = {
  opencode: "",
  codex: "It uses your Codex sign-in. ",
};

let { enabled = ACP_ENABLED }: Props = $props();

const store = createAcpStatusStore({ enabled: untrack(() => enabled) });
let busy = $state(false);
/** Which one it runs, once the server has said. Never assumed. */
const chosen = $derived(store.status?.managedAgent ?? null);
const stateView = $derived(acpStatusView(store.status, 0, enabled));
let destroyed = false;

onDestroy(() => {
  destroyed = true;
  store.destroy();
});

/** Buttons say `aria-disabled` while blocked: a disabled one drops the focus it holds. */
const blocked = $derived(busy || store.unavailable);

/** An error shows in the section whose button was pressed, or beside the choice. */
let pressedStartup = $state(false);
const errorInStartup = $derived(
  pressedStartup && store.actionFailed && chosen !== null && chosen !== "claude",
);

async function runAction(fn: () => Promise<unknown>, startup = true): Promise<void> {
  if (blocked) return;
  pressedStartup = startup;
  busy = true;
  try {
    await fn();
  } finally {
    if (!destroyed) busy = false;
  }
}

const AGENTS: readonly ManagedAgentKind[] = CODEX_AGENT_ENABLED
  ? ["claude", "opencode", "codex"]
  : ["claude", "opencode"];
/** Where the tab stop is while the group has focus. The arrow keys only move
 * it: choosing stops one assistant and starts the other, so it takes a press. */
let focusedAgent = $state<ManagedAgentKind | null>(null);
const agentRadios = createRadioGroup<ManagedAgentKind>(
  () => focusedAgent ?? chosen ?? "claude",
  AGENTS,
  (agent) => {
    focusedAgent = agent;
  },
);

async function selectAgent(agent: ManagedAgentKind): Promise<void> {
  // Already chosen: a switch would restart it, and the status poll reads it anyway.
  if (agent === chosen) return;
  await runAction(() => store.setManagedAgent(agent), false);
}

async function selectStartMode(mode: AcpStartMode): Promise<void> {
  await runAction(() => store.updateSettings({ startMode: mode }));
}
</script>

{#snippet failure(message: string)}
  <div class="acp-error" role="alert" data-testid="settings-managed-agent-error">
    {message}
  </div>
{/snippet}

<!-- The ids keep the first agent's name: they are a contract, and only one is drawn. -->
{#snippet startup(agent: AcpAgentKind, section: SettingsSectionId)}
  <SettingsSection id={section} ready={chosen === agent}>
    {#snippet unready()}
      {#if chosen !== null}
        Choose {ACP_AGENT_NAMES[agent]} under <SettingsLink to="managed-agent" /> to use these settings.
      {:else if store.error}
        Tandem doesn't know which assistant it runs. The reason is shown above.
      {:else if store.unavailable}
        These settings aren't available on the Tandem server you're connected to.
      {:else}
        Checking which assistant Tandem runs…
      {/if}
    {/snippet}
    <div class="acp-settings" data-testid="settings-opencode-acp-controls" data-agent={agent}>
      <div class="acp-row">
        <span class="acp-label">Status</span>
        <span class="acp-value" data-testid="settings-opencode-acp-state">
          {stateView?.label}
        </span>
        <div class="acp-inline-actions">
          <button
            type="button"
            class="acp-small-btn"
            data-testid="settings-opencode-start"
            aria-disabled={blocked}
            onclick={() => runAction(() => store.start())}
          >
            Start
          </button>
          <button
            type="button"
            class="acp-small-btn"
            data-testid="settings-opencode-stop"
            aria-disabled={blocked}
            onclick={() => runAction(() => store.stop())}
          >
            Stop
          </button>
          <button
            type="button"
            class="acp-small-btn"
            data-testid="settings-opencode-relaunch"
            aria-disabled={blocked}
            onclick={() => runAction(() => store.relaunch())}
          >
            Relaunch
          </button>
        </div>
      </div>
      {#if store.error && errorInStartup}
        {@render failure(store.error)}
      {/if}
      {#if stateView?.tone === "error"}
        <div class="acp-error" data-testid="settings-opencode-stopped">
          {stateView.detail}
          {#if store.status?.lastErrorDetail}
            <pre class="acp-error-detail">{store.status?.lastErrorDetail}</pre>
          {/if}
        </div>
      {/if}
      <p class="settings-hint acp-settings-hint">
        {ACP_AGENT_NAMES[agent]} works on the documents that are open in Tandem. {ABOUT[agent]}It cannot
        run commands or read other files, and it asks you before it changes text, opens or saves a
        file, or removes a comment.
      </p>

      <div class="acp-row">
        <span class="acp-label" id="opencode-start-mode">Start mode</span>
        <div class="acp-inline-actions" role="group" aria-labelledby="opencode-start-mode">
          {#each ["auto", "on-click", "off"] as const as mode (mode)}
            <button
              type="button"
              class="acp-small-btn"
              class:selected={store.status?.startMode === mode}
              aria-pressed={store.status?.startMode === mode}
              data-testid={`settings-opencode-mode-${mode}`}
              aria-disabled={blocked}
              onclick={() => selectStartMode(mode)}
            >
              {mode === "auto" ? "Automatic" : mode === "on-click" ? "On click" : "Off"}
            </button>
          {/each}
        </div>
      </div>
    </div>
  </SettingsSection>
{/snippet}

{#if enabled}
  <SettingsSection id="managed-agent" data-testid="settings-managed-agent-section">
  <div class="acp-settings">
    <p class="settings-hint acp-settings-hint">
      Choose which assistant Tandem starts and looks after for you. It runs one at a time, so another
      one's settings wait until you choose it.
    </p>
    <div
      class="acp-agent-toggle"
      role="radiogroup"
      tabindex="-1"
      aria-labelledby={sectionHeadingId("managed-agent")}
      onkeydown={agentRadios.handleKeyDown}
      onfocusout={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) focusedAgent = null;
      }}
    >
      <button
        type="button"
        role="radio"
        aria-checked={chosen === "claude"}
        class="acp-agent-option"
        class:selected={chosen === "claude"}
        data-testid="managed-agent-option-claude"
        tabindex={agentRadios.tabIndexFor("claude")}
        aria-disabled={blocked}
        onfocus={() => (focusedAgent = "claude")}
        onclick={() => selectAgent("claude")}
      >
        Claude Code
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={chosen === "opencode"}
        class="acp-agent-option"
        class:selected={chosen === "opencode"}
        data-testid="managed-agent-option-opencode"
        tabindex={agentRadios.tabIndexFor("opencode")}
        aria-disabled={blocked}
        onfocus={() => (focusedAgent = "opencode")}
        onclick={() => selectAgent("opencode")}
      >
        OpenCode
      </button>
      {#if CODEX_AGENT_ENABLED}
        <button
          type="button"
          role="radio"
          aria-checked={chosen === "codex"}
          class="acp-agent-option"
          class:selected={chosen === "codex"}
          data-testid="managed-agent-option-codex"
          tabindex={agentRadios.tabIndexFor("codex")}
          aria-disabled={blocked}
          onfocus={() => (focusedAgent = "codex")}
          onclick={() => selectAgent("codex")}
        >
          Codex
        </button>
      {/if}
    </div>

    {#if store.error && !errorInStartup}
      {@render failure(store.error)}
    {:else if store.unavailable}
      <p class="settings-hint acp-settings-hint" data-testid="settings-managed-agent-unavailable">
        This choice isn't available on the Tandem server you're connected to.
      </p>
    {:else if chosen === null}
      <p class="settings-hint acp-settings-hint" data-testid="settings-managed-agent-checking">
        Checking which assistant Tandem runs…
      </p>
    {/if}
  </div>
  </SettingsSection>
  {@render startup("opencode", "opencode-startup")}
  {#if CODEX_AGENT_ENABLED}
    {@render startup("codex", "codex-startup")}
  {/if}
{/if}

<style>
  .acp-settings {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
    padding: var(--tandem-space-3);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-3);
    background: var(--tandem-surface);
  }
  .acp-settings-hint {
    margin: 0;
  }
  .acp-agent-toggle {
    display: flex;
    gap: var(--tandem-space-2);
  }
  .acp-agent-option {
    padding: var(--tandem-space-1) var(--tandem-space-3);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-2);
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg);
    font-size: var(--tandem-text-xs);
    cursor: pointer;
  }
  .acp-agent-option.selected {
    border-color: var(--tandem-accent-border);
    background: var(--tandem-accent-bg);
    color: var(--tandem-accent-fg-strong);
    font-weight: 600;
  }
  .acp-agent-option:focus-visible,
  .acp-small-btn:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }
  .acp-agent-option[aria-disabled="true"],
  .acp-small-btn[aria-disabled="true"] {
    opacity: 0.6;
    cursor: not-allowed;
  }
  .acp-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--tandem-space-2);
    flex-wrap: wrap;
  }
  .acp-label {
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg-muted);
  }
  .acp-value {
    font-size: var(--tandem-text-xs);
    font-family: var(--tandem-font-mono);
    color: var(--tandem-fg);
  }
  .acp-inline-actions {
    display: flex;
    gap: var(--tandem-space-1);
    flex-wrap: wrap;
  }
  .acp-small-btn {
    padding: 3px var(--tandem-space-2);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-2);
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg);
    font-size: var(--tandem-text-xs);
    cursor: pointer;
  }
  .acp-small-btn.selected {
    border-color: var(--tandem-accent-border);
    background: var(--tandem-accent-bg);
    color: var(--tandem-accent-fg-strong);
  }
  .acp-error {
    font-size: var(--tandem-text-xs);
    color: var(--tandem-error-fg-strong);
  }
  .acp-error-detail {
    margin: var(--tandem-space-1) 0 0;
    font-family: var(--tandem-font-mono);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
</style>
