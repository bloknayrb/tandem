<script lang="ts">
import { isTauriRuntime } from "../cowork/cowork-helpers.js";
import { createAppInfo } from "../hooks/useAppInfo.svelte.js";
import type { SidecarRetryStrategy } from "../hooks/useTandemSettings.svelte.js";
import { disabledControlStyle } from "../utils/colors.js";
import CollapsibleSection from "./CollapsibleSection.svelte";
import type { SettingsTabContext } from "./SettingsModal.svelte";
import { type SyncState, syncStateOf } from "./SettingsSidebar.svelte";
import SettingsLinks from "./settings-tabs/SettingsLinks.svelte";
import SettingsSection from "./settings-tabs/SettingsSection.svelte";

type Props = SettingsTabContext;

const { open, settings, onUpdate, connected, reconnectAttempts, readOnly }: Props = $props();

const appInfo = createAppInfo(() => open);
const isTauri = isTauriRuntime();

let restartError = $state<string | null>(null);
let restarting = $state(false);

async function handleRestartSidecar(): Promise<void> {
  if (!isTauri) return;
  restarting = true;
  restartError = null;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("restart_sidecar");
  } catch (e) {
    restartError = e instanceof Error ? e.message : String(e);
  } finally {
    restarting = false;
  }
}

const RETRY_OPTIONS: Array<{ value: SidecarRetryStrategy; label: string }> = [
  { value: "exponential", label: "Exponential backoff" },
  { value: "constant-2s", label: "Constant (2s)" },
];

const SYNC_ROW: Record<SyncState, { dot: string; text: string }> = {
  connected: { dot: "var(--tandem-success)", text: "Connected" },
  reconnecting: { dot: "var(--tandem-warning)", text: "Reconnecting…" },
  disconnected: { dot: "var(--tandem-error)", text: "Offline" },
};
const syncRow = $derived(SYNC_ROW[syncStateOf(connected, reconnectAttempts)]);

const subtextStyle =
  "font-size: 10px; color: var(--tandem-fg-subtle); margin-top: var(--tandem-space-1);";
const errorStyle =
  "font-size: 10px; color: var(--tandem-error-fg-strong); margin-top: var(--tandem-space-1);";

const transport = $derived(appInfo.info?.transport);
const bindHost = $derived(appInfo.info?.bindHost);
const bindPort = $derived(appInfo.info?.bindPort);
const isHttp = $derived(transport === "http");
const tokenRotatedAt = $derived(appInfo.info?.tokenRotatedAt);
</script>

<SettingsSection id="document-sync">
  <div
    style="display: flex; align-items: center; gap: var(--tandem-space-2); padding: var(--tandem-space-2) var(--tandem-space-3); border: 1px solid var(--tandem-border); border-radius: var(--tandem-r-3); background: var(--tandem-surface);"
  >
    <span
      style="width: 8px; height: 8px; border-radius: var(--tandem-r-circle); background: {syncRow.dot}; flex-shrink: 0;"
      aria-hidden="true"
    ></span>
    <span style="font-size: 12px; color: var(--tandem-fg); flex: 1;">
      {syncRow.text}
      {#if reconnectAttempts > 0}
        <span style="color: var(--tandem-fg-subtle);">· {reconnectAttempts} retry attempt{reconnectAttempts === 1 ? "" : "s"}</span>
      {/if}
    </span>
    {#if isTauri}
      <button
        type="button"
        data-testid="network-restart-sidecar"
        disabled={restarting}
        onclick={handleRestartSidecar}
        style="padding: 2px var(--tandem-space-2); font-size: 11px; border: 1px solid var(--tandem-border-strong); border-radius: var(--tandem-r-2); background: var(--tandem-surface); color: var(--tandem-fg-muted); cursor: pointer; opacity: {restarting
          ? 0.5
          : 1};"
      >
        {restarting ? "Restarting server…" : "Restart server"}
      </button>
    {:else}
      <!--
        There is no `tandem stop` subcommand -- `src/cli/index.ts` dispatches only
        `start` (or a bare `tandem`). This copy told users to run one for months;
        it fails with an unknown-command error at exactly the moment someone is
        trying to recover a stuck server. Stop the process the way it was started.
      -->
      <span data-allow-context-menu style="font-size: 10px; color: var(--tandem-fg-subtle);">Press <code>Ctrl+C</code> in the terminal running Tandem, then run <code>tandem</code> again</span>
    {/if}
  </div>
  <div class="settings-hint" style="margin-top: var(--tandem-space-1);">
    The link between this window and the server that holds your open documents. It says nothing
    about whether an AI is connected.
  </div>
  {#if restartError}
    <div style={errorStyle}>
      {restartError}
    </div>
  {/if}
  <SettingsLinks
    lead="Elsewhere:"
    to={[
      "troubleshooting",
      { section: "connect-app", label: "Set up an AI app" },
      "startup",
    ]}
  />
</SettingsSection>

<SettingsSection id="connection-details">
  <div class="settings-hint" style="margin-bottom: var(--tandem-space-2);">
    How AI apps reach this Tandem server.
  </div>
  <div
    data-allow-context-menu
    style="display: flex; flex-wrap: wrap; gap: var(--tandem-space-1) var(--tandem-space-4); padding: var(--tandem-space-2) var(--tandem-space-3); border: 1px solid var(--tandem-border); border-radius: var(--tandem-r-3); background: var(--tandem-surface); font-size: 12px; color: var(--tandem-fg);"
  >
    <span><strong>Mode:</strong> {transport ? transport.toUpperCase() : "—"}</span>
    {#if bindHost}
      <span><strong>Host:</strong> {bindHost}</span>
    {/if}
    {#if isHttp}
      <!-- Read-only: a port change needs the server restarted from outside. -->
      <span data-testid="network-http-port"><strong>HTTP port:</strong> {bindPort ?? "—"}</span>
    {/if}
  </div>
</SettingsSection>

<!-- Advanced — collapsed by default. Holds the rarely-touched knobs:
     banner delay, retry strategy, token rotation.
     Disclosure state is ephemeral by design (resets on each settings open).
     See PR 6 description for rationale. -->
<SettingsSection id="server-advanced">
<CollapsibleSection label="Advanced settings" testid="network-advanced">
  <!-- Degraded Banner Delay -->
  <div>
    <div class="settings-section-label">
      Show a connection warning after:
      <span style="font-weight: 400; text-transform: none;">
        {settings.degradedBannerDelayMs / 1000}s
      </span>
    </div>
    <input
      data-testid="network-degraded-delay-slider"
      type="range"
      min="5000"
      max="120000"
      step="5000"
      value={settings.degradedBannerDelayMs}
      disabled={readOnly}
      oninput={(e) =>
        onUpdate({ degradedBannerDelayMs: Number((e.target as HTMLInputElement).value) })}
      style="width: 100%; accent-color: var(--tandem-accent); {disabledControlStyle(readOnly, 'auto')}"
      aria-label="Show a connection warning after"
    />
    <div
      style="display: flex; justify-content: space-between; font-size: 10px; color: var(--tandem-fg-subtle);"
    >
      <span>5s</span>
      <span>120s</span>
    </div>
  </div>

  <!-- Reconnect Strategy — controls the provider backoff curve (wired via yjsSync). -->
  <div>
    <div id="network-retry-label" class="settings-section-label">Reconnect Strategy</div>
    <select
      data-testid="network-retry-strategy"
      value={settings.sidecarRetryStrategy}
      disabled={readOnly}
      onchange={(e) =>
        onUpdate({ sidecarRetryStrategy: (e.target as HTMLSelectElement).value as SidecarRetryStrategy })}
      style="width: 100%; padding: 6px 8px; font-size: 13px; color: var(--tandem-fg); background: var(--tandem-surface); border: 1px solid var(--tandem-border-strong); border-radius: var(--tandem-r-2); {disabledControlStyle(readOnly)}"
      aria-labelledby="network-retry-label"
    >
      {#each RETRY_OPTIONS as opt (opt.value)}
        <option value={opt.value}>{opt.label}</option>
      {/each}
    </select>
  </div>

  <!-- Token Rotation -->
  {#if tokenRotatedAt !== undefined}
    <div>
      <div class="settings-section-label">Token Rotation</div>
      <div data-allow-context-menu style="font-size: 12px; color: var(--tandem-fg);">
        {tokenRotatedAt === null
          ? "Auth token not yet created"
          : `Last rotated: ${new Date(tokenRotatedAt).toLocaleString()}`}
      </div>
      <!-- The desktop app installs no `tandem` command. -->
      {#if !isTauri}
        <div data-allow-context-menu style={subtextStyle}>To rotate: run <code>tandem rotate-token</code> in a terminal.</div>
      {/if}
    </div>
  {/if}
</CollapsibleSection>
</SettingsSection>
