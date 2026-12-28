<script lang="ts">
/**
 * The unread badge on the collapsed right rail's peek layer: how many chat
 * messages are unread plus how many agent permission requests are waiting,
 * capped at "9+". A click focuses Chat. App.svelte decides WHEN it shows (the
 * rail collapsed and the sum above zero) and renders it inside RailShell's
 * peek snippet; this component is the button and its two style rules. The
 * Console theme restyles it by its class name (`shell/console-theme.css`), so
 * the class stays `chat-unread-peek`.
 */
let {
  unreadCount,
  pendingPermissionCount,
  agentName,
  onFocus,
}: {
  unreadCount: number;
  /** Waiting agent permission requests; above zero they name the badge. */
  pendingPermissionCount: number;
  /**
   * Null when no ACP agent is active. The count is zero then
   * (`pendingPermissionCount` in hooks/useAcpAppBridge), so the label never
   * names a null agent.
   */
  agentName: string | null;
  onFocus: () => void;
} = $props();

const total = $derived(unreadCount + pendingPermissionCount);
</script>

<button
  type="button"
  class="chat-unread-peek"
  data-acp-permission={pendingPermissionCount > 0 ? "true" : undefined}
  aria-label={pendingPermissionCount > 0
    ? `${pendingPermissionCount} pending ${agentName} permission request${pendingPermissionCount === 1 ? "" : "s"}`
    : `${unreadCount} unread chat message${unreadCount === 1 ? "" : "s"}`}
  title="Focus Chat"
  onclick={onFocus}
>{total > 9 ? "9+" : total}</button>

<style>
  .chat-unread-peek {
    position: absolute;
    z-index: 2;
    inset-inline-start: 50%;
    top: 50%;
    transform: translate(-50%, -50%);
    min-width: 20px;
    height: 20px;
    padding: 0 5px;
    border: 2px solid var(--tandem-surface-muted);
    border-radius: var(--tandem-r-pill);
    background: var(--tandem-accent);
    color: var(--tandem-accent-fg);
    font: inherit;
    font-size: var(--tandem-text-2xs);
    font-weight: 700;
    cursor: pointer;
  }
  .chat-unread-peek:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 2px;
  }
</style>
