<script lang="ts">
import { onDestroy, untrack } from "svelte";
import {
  ACP_ENABLED,
  type AcpStartMode,
  type ManagedAgentKind,
} from "../../../shared/acp/contract";
import { createAcpStatusStore } from "../../hooks/useAcpStatus.svelte";

/**
 * Settings > Integrations section for choosing Tandem's managed CLI agent
 * (Claude Code vs OpenCode via ACP) and configuring OpenCode's start mode,
 * idle timeout, and working directory (ADR-060).
 *
 * Renders nothing while `ACP_ENABLED` is false.
 */

interface Props {
  enabled?: boolean;
}

let { enabled = ACP_ENABLED }: Props = $props();

const store = createAcpStatusStore({ enabled: untrack(() => enabled), pollMs: 0 });
let busy = $state(false);
let cwdDraft = $state("");
let cwdNotice = $state<string | null>(null);
let loaded = $state(false);
let destroyed = false;

onDestroy(() => {
  destroyed = true;
  store.destroy();
});

$effect(() => {
  if (!enabled) return;
  void store.refresh().then((st) => {
    if (destroyed) return;
    cwdDraft = st?.workingDirectory ?? "";
    loaded = true;
  });
});

async function runAction(fn: () => Promise<unknown>): Promise<void> {
  busy = true;
  try {
    await fn();
  } finally {
    if (!destroyed) busy = false;
  }
}

async function selectAgent(agent: ManagedAgentKind): Promise<void> {
  cwdNotice = null;
  await runAction(() => store.setManagedAgent(agent));
}

async function selectStartMode(mode: AcpStartMode): Promise<void> {
  await runAction(() => store.updateSettings({ startMode: mode }));
}

async function saveWorkingDirectory(): Promise<void> {
  cwdNotice = null;
  await runAction(async () => {
    const trimmed = cwdDraft.trim();
    const res = await store.setWorkingDirectory(trimmed.length > 0 ? trimmed : null);
    if (!destroyed && !res.ok) cwdNotice = res.error ?? "Couldn't save OpenCode working directory.";
  });
}
</script>

{#if enabled}
  <section class="acp-settings" data-testid="settings-managed-agent-section">
    <div class="settings-section-label">Managed CLI agent</div>
    <p class="settings-hint acp-settings-hint">
      Choose which CLI agent Tandem starts and manages for you in Chat.
    </p>
    <div class="acp-agent-toggle" role="radiogroup" aria-label="Managed CLI agent">
      <button
        type="button"
        role="radio"
        aria-checked={store.status?.managedAgent !== "opencode"}
        class="acp-agent-option"
        class:selected={store.status?.managedAgent !== "opencode"}
        data-testid="managed-agent-option-claude"
        disabled={busy}
        onclick={() => selectAgent("claude")}
      >
        Claude Code
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={store.status?.managedAgent === "opencode"}
        class="acp-agent-option"
        class:selected={store.status?.managedAgent === "opencode"}
        data-testid="managed-agent-option-opencode"
        disabled={busy}
        onclick={() => selectAgent("opencode")}
      >
        OpenCode (ACP)
      </button>
    </div>

    {#if loaded && store.status?.managedAgent === "opencode"}
      <div class="acp-subpanel" data-testid="settings-opencode-acp-controls">
        <div class="acp-row">
          <span class="acp-label">Status</span>
          <span class="acp-value" data-testid="settings-opencode-acp-state">
            {store.status.state}
          </span>
          <div class="acp-inline-actions">
            <button
              type="button"
              class="acp-small-btn"
              data-testid="settings-opencode-start"
              disabled={busy}
              onclick={() => runAction(() => store.start())}
            >
              Start
            </button>
            <button
              type="button"
              class="acp-small-btn"
              data-testid="settings-opencode-stop"
              disabled={busy}
              onclick={() => runAction(() => store.stop())}
            >
              Stop
            </button>
            <button
              type="button"
              class="acp-small-btn"
              data-testid="settings-opencode-relaunch"
              disabled={busy}
              onclick={() => runAction(() => store.relaunch())}
            >
              Relaunch
            </button>
          </div>
        </div>

        <div class="acp-row">
          <span class="acp-label">Start mode</span>
          <div class="acp-inline-actions">
            {#each ["auto", "on-click", "off"] as const as mode (mode)}
              <button
                type="button"
                class="acp-small-btn"
                class:selected={store.status.startMode === mode}
                data-testid={`settings-opencode-mode-${mode}`}
                disabled={busy}
                onclick={() => selectStartMode(mode)}
              >
                {mode === "auto" ? "Automatic" : mode === "on-click" ? "On click" : "Off"}
              </button>
            {/each}
          </div>
        </div>

        <div class="acp-cwd-row">
          <label class="acp-label" for="acp-cwd-input">Working folder</label>
          <div class="acp-cwd-controls">
            <input
              id="acp-cwd-input"
              type="text"
              class="acp-cwd-input"
              data-testid="settings-opencode-cwd-input"
              bind:value={cwdDraft}
              placeholder="Default (home directory)"
              disabled={busy}
            />
            <button
              type="button"
              class="acp-small-btn"
              data-testid="settings-opencode-cwd-save"
              disabled={busy}
              onclick={saveWorkingDirectory}
            >
              Save
            </button>
          </div>
          {#if cwdNotice}
            <div class="acp-error" role="alert" data-testid="settings-opencode-cwd-error">
              {cwdNotice}
            </div>
          {/if}
        </div>
      </div>
    {/if}

    {#if store.error}
      <div class="acp-error" role="alert" data-testid="settings-managed-agent-error">
        {store.error}
      </div>
    {/if}
  </section>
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
  .acp-subpanel {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
    padding-top: var(--tandem-space-2);
    border-top: 1px solid var(--tandem-border);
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
  .acp-cwd-row {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-1);
  }
  .acp-cwd-controls {
    display: flex;
    gap: var(--tandem-space-2);
  }
  .acp-cwd-input {
    flex: 1;
    padding: 4px var(--tandem-space-2);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-2);
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg);
    font-size: var(--tandem-text-xs);
    font-family: var(--tandem-font-mono);
  }
  .acp-error {
    font-size: var(--tandem-text-xs);
    color: var(--tandem-error-fg-strong);
  }
</style>
