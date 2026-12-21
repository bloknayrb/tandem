<script lang="ts">
/**
 * Manual install hint for OpenCode inside the Setup Wizard (ADR-060 D4).
 *
 * Self-contained so `IntegrationWizardModal.svelte` stays under its file-size
 * ceiling. Probes `GET /api/integrations/opencode-cli-status` when active and
 * offers a copyable install command + "Check again" rather than downloading
 * and executing a third-party install script.
 */
import { onDestroy } from "svelte";
import { createOpencodeCliStatus } from "../hooks/useOpencodeCliStatus.svelte.js";
import { MCP_BASE_URL } from "../utils/backend-ports.js";

interface Props {
  active: boolean;
  onRecheck: () => Promise<void>;
}

let { active, onRecheck }: Props = $props();

const INSTALL_CMD = "curl -fsSL https://opencode.ai/install | bash";
const opencodeCli = createOpencodeCliStatus(() => active, MCP_BASE_URL);

let copied = $state(false);
let rechecking = $state(false);
let copyTimer: ReturnType<typeof setTimeout> | null = null;

onDestroy(() => {
  if (copyTimer !== null) clearTimeout(copyTimer);
});

async function copyInstallCmd() {
  try {
    await navigator.clipboard?.writeText(INSTALL_CMD);
    copied = true;
    if (copyTimer !== null) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copyTimer = null;
      copied = false;
    }, 2000);
  } catch {
    copied = false;
  }
}

async function handleRecheck() {
  rechecking = true;
  try {
    await opencodeCli.refetch();
    await onRecheck();
  } finally {
    rechecking = false;
  }
}
</script>

{#if active}
  <div class="oih-box" data-testid="integration-wizard-opencode-hint">
    {#if opencodeCli.presence === "INSTALLED_NOT_ON_PATH"}
      <p class="oih-text">
        OpenCode is installed in <code>~/.opencode/bin</code>, but not on your PATH. Add it to PATH,
        open a new terminal, then choose Check again.
      </p>
    {:else if opencodeCli.bareNameLaunchable === false}
      <p class="oih-text">
        OpenCode was found only as a Windows script shim. Install the native binary from
        <a href="https://opencode.ai/install" target="_blank" rel="noreferrer">opencode.ai/install</a>,
        then choose Check again.
      </p>
    {:else if opencodeCli.presence === "NOT_INSTALLED"}
      <p class="oih-text">
        Using OpenCode? Install it from
        <a href="https://opencode.ai/install" target="_blank" rel="noreferrer">opencode.ai/install</a>
        or run:
      </p>
      <div class="oih-cmd-row">
        <code class="oih-code">{INSTALL_CMD}</code>
        <button
          type="button"
          class="oih-btn"
          onclick={copyInstallCmd}
          data-testid="integration-wizard-opencode-copy"
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    {/if}
    {#if opencodeCli.presence !== "INSTALLED_ON_PATH" || opencodeCli.bareNameLaunchable === false}
      <button
        type="button"
        class="oih-btn"
        onclick={handleRecheck}
        disabled={rechecking || opencodeCli.loading}
        data-testid="integration-wizard-opencode-recheck"
      >
        {rechecking ? "Checking…" : "Check again"}
      </button>
    {/if}
  </div>
{/if}

<style>
  .oih-box {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
    margin-top: var(--tandem-space-3);
    padding: var(--tandem-space-3);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-3);
    background: var(--tandem-surface-muted);
  }
  .oih-text {
    margin: 0;
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg-muted);
  }
  .oih-cmd-row {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
    flex-wrap: wrap;
  }
  .oih-code {
    font-family: var(--tandem-font-mono);
    font-size: var(--tandem-text-xs);
    padding: var(--tandem-space-1) var(--tandem-space-2);
    border-radius: var(--tandem-r-2);
    background: var(--tandem-surface-sunk);
    color: var(--tandem-fg);
    word-break: break-all;
  }
  .oih-btn {
    align-self: flex-start;
    padding: var(--tandem-space-1) var(--tandem-space-3);
    border: 1px solid var(--tandem-border-strong);
    border-radius: var(--tandem-r-2);
    background: var(--tandem-surface);
    color: var(--tandem-fg);
    font-size: var(--tandem-text-sm);
    cursor: pointer;
  }
  .oih-btn:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
</style>
