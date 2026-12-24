<script lang="ts">
import { ACP_ENABLED } from "../../shared/acp/contract";
import LiveRegion from "../components/LiveRegion.svelte";
import type { AcpChatControlsData } from "../hooks/useAcpAppBridge.svelte";
import { acpStatusView } from "../status/acp-status-view";
import AcpPermissionCard from "./AcpPermissionCard.svelte";

/**
 * Compact ACP chat strip + permission dock + SR announcer mounted inside
 * `ChatPanel.svelte` (ADR-060). Renders nothing when `ACP_ENABLED` is false or
 * when Claude is the active managed agent.
 */

interface Props {
  controls: AcpChatControlsData | null;
  aiDisabled: boolean;
  enabled?: boolean;
}

let { controls, aiDisabled, enabled = ACP_ENABLED }: Props = $props();

const statusView = $derived(
  controls
    ? acpStatusView(
        controls.status,
        controls.pendingPermissions.length + controls.waitingPermissions,
        enabled,
      )
    : null,
);
</script>

{#if statusView && controls?.agentName}
  <div
    class="acp-chat-bar"
    data-testid="acp-chat-bar"
    data-state={controls.status?.state}
    data-tone={statusView.tone}
  >
    <span class="acp-chat-status" data-testid="acp-chat-status" title={statusView.detail}>
      {statusView.label}
    </span>
    <div class="acp-chat-actions">
      {#if controls.status?.state === "busy"}
        <button
          type="button"
          class="acp-chat-btn"
          data-testid="acp-chat-cancel"
          onclick={() => controls.onCancel()}
        >
          Cancel
        </button>
      {:else if controls.status?.state === "ready" || controls.status?.state === "starting"}
        <button
          type="button"
          class="acp-chat-btn"
          data-testid="acp-chat-stop"
          onclick={() => controls.onStop()}
        >
          Stop {controls.agentName}
        </button>
      {:else if !aiDisabled}
        <button
          type="button"
          class="acp-chat-btn"
          data-testid="acp-chat-start"
          onclick={() => controls.onStart()}
        >
          Start {controls.agentName}
        </button>
      {/if}
    </div>
  </div>
  <AcpPermissionCard
    agentName={controls.agentName}
    card={controls.pendingPermissions[0] ?? null}
    waiting={controls.waitingPermissions}
    {aiDisabled}
    decidingId={controls.decidingPermissionId}
    error={controls.permissionError}
    onDecide={controls.onDecidePermission}
  />
  <LiveRegion
    srOnly
    message={controls.permissionAnnouncement}
    data-testid="acp-permission-live"
  />
{/if}

<style>
  .acp-chat-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--tandem-space-2);
    padding: var(--tandem-space-1) var(--tandem-space-3);
    border-top: 1px solid var(--tandem-border);
    background: var(--tandem-surface);
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg-muted);
  }
  .acp-chat-actions {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
  }
  .acp-chat-btn {
    border: 0;
    background: transparent;
    color: var(--tandem-accent-fg-strong);
    font: inherit;
    font-size: var(--tandem-text-xs);
    cursor: pointer;
    padding: 2px 4px;
  }
  .acp-chat-btn:hover {
    text-decoration: underline;
  }
</style>
