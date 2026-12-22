<script lang="ts">
import { onDestroy } from "svelte";
import { ACP_ENABLED } from "../../../shared/acp/contract";
import {
  COWORK_ENABLED,
  SELECTION_DWELL_MAX_MS,
  SELECTION_DWELL_MIN_MS,
} from "../../../shared/constants";
import {
  API_INTEGRATIONS_EXISTING,
  type ExistingMcpInstall,
  isOtherClient,
  isTargetKind,
} from "../../../shared/integrations/contract";
import { isTauriRuntime } from "../../cowork/cowork-helpers";
import { licenseStore } from "../../hooks/useLicense.svelte";
import { settingsNav } from "../../settings/nav";
import { disabledControlStyle } from "../../utils/colors";
import { API_BASE } from "../../utils/fileUpload";
import { aiOffCopy } from "../../utils/license-ui";
import { responseErrorMessage } from "../../utils/response-error";
import "../warning-box.css";
import PushRoutesInfo from "../PushRoutesInfo.svelte";
import type { SettingsTabContext } from "../SettingsModal.svelte";
import SettingsClaudeFolder from "./SettingsClaudeFolder.svelte";
import SettingsCodexSection from "./SettingsCodexSection.svelte";
import SettingsLink from "./SettingsLink.svelte";
import SettingsLinks from "./SettingsLinks.svelte";
import SettingsManagedAgentSection from "./SettingsManagedAgentSection.svelte";
import SettingsSection from "./SettingsSection.svelte";
import SettingsTandemClaudeSection from "./SettingsTandemClaudeSection.svelte";

// Keep `$props()` as a single proxy variable and read fields via `ctx.foo`.
// Capturing into a local and then destructuring (`let c = $props(); let { settings } = c`)
// would freeze the inner getters at mount (feedback_svelte_getter_destructuring).
let ctx: SettingsTabContext = $props();

const nav = settingsNav();

/** App.svelte listens for this. The wizard closes Settings, so a page with
 * something unsaved gets to ask first. */
function openWizard() {
  const open = () => window.dispatchEvent(new CustomEvent("tandem:open-integration-wizard"));
  if (nav) nav.leave(open);
  else open();
}

/** Whether the read of the configured integrations has settled, either way. */
let loaded = $state(false);
/** There is a Claude Code entry, which three sections below depend on. */
let hasIntegration = $state(false);
/** The folder on that entry. */
let workingDirectory = $state<string | null>(null);
/**
 * Why the read failed. `null` means it hasn't finished (see `loaded`), or that
 * it did and says nothing about an entry being there.
 */
let lastLoadError = $state<string | null>(null);
/**
 * #1022 discoverability: a user with Claude credentials but no configured
 * integration used to land on this tab and find only a buried "Reopen
 * integration wizard…" button — nothing said AI wasn't set up or that no API
 * key is needed. Show a prominent "Connect AI" callout once the integrations
 * load has settled and found no claude-code entry. Suppressed while loading
 * and on load failure (the error banner below owns that state — we don't
 * know whether an integration exists, so claiming "no AI connected" would
 * be a guess).
 */
let hasOtherAssistant = $state(false);
const showConnectCallout = $derived(
  loaded && !hasIntegration && !hasOtherAssistant && !lastLoadError,
);

// Mounted-guard for async fetch — matches the pattern in TitleBar.svelte
// (search "mounted = true" / "if (!mounted) return"). Without it,
// `loadIntegrations` writes to `$state` after the component unmounts,
// which Svelte will not warn about but is a leak nonetheless.
let mounted = true;
onDestroy(() => {
  mounted = false;
});

async function loadIntegrations() {
  try {
    const res = await fetch(`${API_BASE}/api/integrations`);
    if (!mounted) return;
    if (!res.ok) {
      // #1792: the server answers a downgraded `integrations.json` with a 409
      // carrying an actionable `message`. Rendering only the status code left
      // the user with a dead tab and no hint, so prefer the body when it has
      // one; a body that will not parse falls back to the status line.
      const message = await responseErrorMessage(
        res,
        `Failed to load integrations (HTTP ${res.status}).`,
      );
      if (!mounted) return;
      lastLoadError = message;
      return;
    }
    const file = (await res.json()) as {
      integrations?: { kind?: string; workingDirectory?: string }[];
    };
    if (!mounted) return;
    hasOtherAssistant =
      file.integrations?.some(({ kind }) => isTargetKind(kind) && isOtherClient({ kind })) ?? false;
    const entry = file.integrations?.find((i) => i.kind === "claude-code");
    if (entry) {
      hasIntegration = true;
      workingDirectory = entry.workingDirectory ?? null;
    }
  } catch (err) {
    if (!mounted) return;
    // Fixed-string banner — don't leak `err.message` to the user (the message
    // can contain absolute paths and URLs from the underlying fetch error).
    // Debug detail still goes to the console for developer triage.
    console.warn("[Settings] Failed to load integrations:", err);
    lastLoadError = "Couldn't read whether Claude Code is set up.";
  } finally {
    if (mounted) loaded = true;
  }
}

void loadIntegrations();

/**
 * #1432: is the channel shim already registered for Claude Code?
 *
 * `true` → an existing `tandem-channel` entry that validated; `false` → none;
 * `null` → not yet read, or the read failed. The two rendered arms are written
 * so `null` and `false` share one, and that shared arm asserts NOTHING about the
 * current state — every clause in it is either a property of the mechanism or
 * advice conditioned on "if Claude reports no Monitor tool". An unknown state
 * therefore cannot make it false.
 *
 * Same predicate the wizard uses post-apply (`useIntegrationWizard`), and the
 * same best-effort shape as `loadIntegrations` above: a failed or
 * unparseable read leaves `null` rather than guessing. `installs` is defaulted
 * because this must not throw on a body of another shape.
 */
let channelRegistered = $state<boolean | null>(null);

async function loadChannelRegistered() {
  try {
    const res = await fetch(`${API_BASE}${API_INTEGRATIONS_EXISTING}`);
    if (!mounted || !res.ok) return;
    const body = (await res.json()) as { installs?: ExistingMcpInstall[] };
    if (!mounted) return;
    channelRegistered = (body.installs ?? []).some(
      (i) =>
        i.target.kind === "claude-code" &&
        i.channelEntry !== undefined &&
        i.channelValidation?.status === "valid",
    );
  } catch (err) {
    // Best-effort — the fallback arm is true either way. Detail to the console
    // only; never surface a raw fetch message (it can carry paths and URLs).
    console.warn("[Settings] Failed to read channel-shim registration:", err);
  }
}

void loadChannelRegistered();
</script>

<!-- #1521: the licence refuses the AI. The tab stays reachable; one line says
     why nothing here will bring Claude back until a license is in place. -->
{#if licenseStore.ui.aiNotice !== null}
  <div>
    <div data-testid="claude-code-ai-off-hint" class="tandem-warning-box" role="status">
      {aiOffCopy(licenseStore.ui.aiNotice).sentence}
    </div>
    <SettingsLinks to={["activate-license"]} />
  </div>
{/if}

<!-- Three sections describe the Claude Code entry, so without one there is
     nothing for them to show. This is what each says to someone sent there. -->
{#snippet needsClaude()}
  <span data-testid="settings-modal-working-directory-unready">
    {#if !loaded}
      Checking whether Claude Code is set up…
    {:else if lastLoadError}
      Tandem couldn't read this setting. The reason is shown above.
    {:else}
      This needs Claude Code, which isn't set up yet. Start with <SettingsLink to="connect-app" />.
    {/if}
  </span>
{/snippet}

<SettingsSection id="connect-app" class="connect-app">
  {#if showConnectCallout}
    <div
      data-testid="settings-modal-connect-ai-callout"
      style="display: flex; flex-direction: column; align-items: flex-start; gap: var(--tandem-space-2); padding: var(--tandem-space-3); background: var(--tandem-info-bg); border: 1px solid var(--tandem-info-border); border-radius: var(--tandem-r-3); margin-bottom: var(--tandem-space-3);"
    >
      <div style="font-size: 13px; font-weight: 600; color: var(--tandem-info-fg-strong);">
        Set up an AI app
      </div>
      <div style="font-size: 12px; line-height: 1.5; color: var(--tandem-info-fg-strong);">
        The setup wizard connects Claude Code, Claude Desktop, OpenCode or Codex to Tandem. The Claude
        apps use your existing Claude sign-in, no API key needed.
      </div>
      <button
        type="button"
        onclick={openWizard}
        data-testid="settings-modal-connect-ai-btn"
        style="font-size: 12px; font-weight: 500; padding: var(--tandem-space-2) var(--tandem-space-3); border-radius: var(--tandem-r-2); border: 1px solid var(--tandem-accent); background: var(--tandem-accent); color: var(--tandem-accent-fg); cursor: pointer;"
      >
        Connect AI…
      </button>
    </div>
  {/if}

  <p class="connect-app-note">
    Set up Claude Code, Claude Desktop, OpenCode or Codex with the wizard. Tandem is tested most with
    Claude. Any other app that can use an MCP server can be connected by hand, with the host and
    port on the Server page: <SettingsLink to="connection-details" />.
  </p>
  <button
    type="button"
    onclick={openWizard}
    data-testid="settings-modal-open-integration-wizard"
    class="settings-action"
  >
    <!-- "Reopen" reads as a power-user re-entry; for an unconfigured user this
         is the setup entry point, so the label adapts (#1022). Keyed off the
         load-settled callout state (not `hasIntegration` directly) so configured
         users keep the historical "Reopen…" label during the brief integrations
         fetch instead of seeing it flicker. -->
    {showConnectCallout ? "Open integration wizard…" : "Reopen integration wizard…"}
  </button>
  <SettingsLinks to={[{ section: "chat-answerer", label: "Choose who answers chat" }]} />
  {#if hasIntegration}
    <SettingsLinks
      lead="On this page:"
      to={["tandem-claude", "claude-folder", "real-time-updates"]}
    />
  {/if}

  {#if COWORK_ENABLED && isTauriRuntime()}
    {#await import("../CoworkSettings.svelte")}
      <div
        data-testid="settings-modal-cowork-suspense-fallback"
        style="font-size: 12px; color: var(--tandem-fg-subtle);"
      >
        Loading Cowork integration...
      </div>
    {:then mod}
      {@const CoworkSettingsComp = mod.default}
      <div class="cowork-settings"><CoworkSettingsComp /></div>
    {/await}
  {/if}
</SettingsSection>

{#if loaded && !hasIntegration && lastLoadError}
  <div
    role="alert"
    data-testid="settings-modal-working-directory-load-error"
    style="font-size: 11px; color: var(--tandem-error-fg-strong); background: var(--tandem-error-bg); border: 1px solid var(--tandem-error-border); border-radius: var(--tandem-r-2); padding: var(--tandem-space-2);"
  >
    {lastLoadError}
  </div>
{/if}

{#if ACP_ENABLED}
  <SettingsManagedAgentSection />
{/if}

<SettingsSection id="tandem-claude" ready={loaded && hasIntegration} unready={needsClaude}>
  <SettingsTandemClaudeSection />
</SettingsSection>

<SettingsSection id="claude-folder" ready={loaded && hasIntegration} unready={needsClaude}>
  <SettingsClaudeFolder initial={workingDirectory} notify={ctx.notify} />
</SettingsSection>

<SettingsSection id="selection-delay">
  {#snippet aside()}
    <span class="settings-hint">
      {(ctx.settings.selectionDwellMs / 1000).toFixed(1)}s
    </span>
  {/snippet}
  <div id="selection-delay-label" class="settings-section-label">
    How long before AI notices selected text
  </div>
  <input
    data-testid="settings-modal-dwell-time-slider"
    type="range"
    min={SELECTION_DWELL_MIN_MS}
    max={SELECTION_DWELL_MAX_MS}
    step={100}
    value={ctx.settings.selectionDwellMs}
    disabled={ctx.readOnly}
    oninput={(e) =>
      ctx.onUpdate({ selectionDwellMs: Number((e.target as HTMLInputElement).value) })}
    style="width: 100%; accent-color: var(--tandem-accent); {disabledControlStyle(ctx.readOnly, 'auto')}"
    aria-labelledby="selection-delay-label"
    aria-describedby="selection-delay-hint"
  />
  <div
    style="display: flex; justify-content: space-between; font-size: 10px; color: var(--tandem-fg-subtle);"
  >
    <span>{(SELECTION_DWELL_MIN_MS / 1000).toFixed(1)}s</span>
    <span>{(SELECTION_DWELL_MAX_MS / 1000).toFixed(1)}s</span>
  </div>
  <div id="selection-delay-hint" class="settings-hint" style="margin-top: var(--tandem-space-1);">
    How long text has to stay selected before your AI is told about it. It has no effect on the
    toolbar that appears when you select text.
  </div>
  <SettingsLinks to={["toolbars"]} />
</SettingsSection>

<!-- #1432: the durable home for the push routes. Before this they existed only
     on the wizard's Done screen — a one-shot surface reached by completing an
     apply, destroyed on dismiss, and NOT where a reopen lands (a reopen starts
     at `connect`). `<PushRoutesInfo />` is the same component the wizard
     renders, so the copy has one source.

     Gated on `hasIntegration`, which is what this tab already means by "Claude
     Code is set up". Honest, but UNDERSIZED: someone who wired Claude Code by
     hand (`claude mcp add`) has all three routes and no `integrations.json`
     entry, so they see the "Set up an AI app" callout instead — the same
     predicate negated, and a pre-existing #1022 limitation this section
     inherits rather than introduces. Widening it is not free: showing
     Claude-Code-only routes to a Claude-Desktop-only user is #1299's lie
     pointed the other way. -->
<SettingsSection id="real-time-updates" ready={loaded && hasIntegration} unready={needsClaude}>
  <div class="push-routes" data-testid="settings-modal-push-routes">
    <!-- One sentence, not two: `PushRoutesInfo`'s first rendered line already
         says sessions Tandem starts for you are woken directly and need nothing
         further. A second "Sessions Tandem starts for you are already covered."
         here put the same fact in two consecutive sentences — invisible in the
         wizard, which has no section hint, and visible only in this host. -->
    <div class="settings-hint">
      How a Claude Code session you started yourself hears about your comments as they happen.
    </div>
    <PushRoutesInfo />
    <!-- Route three. Names the CLI flag in every arm because nothing in the app
         can register the shim — `shouldRegisterChannelShim` returns `override ??
         false` and the wizard's apply route passes no override, which its own
         comment states outright. The npm-package caveat is `doctor.ts`'s and
         matters most HERE: this surface is read inside the desktop app, which
         does not install that package — #1817 is what makes that concrete
         rather than a footnote: the non-registered arm splits on
         `isTauriRuntime()` so the desktop copy names the npm install step
         BEFORE the setup command that needs it, instead of leaving the command
         to dangle. Guarded by `tests/docs/channel-shim-optin-claims.test.ts`. -->
    <p
      class="settings-hint"
      data-testid="settings-modal-push-routes-shim"
      style="margin: 0;"
    >
      {#if channelRegistered}
        The channel shim is already registered for Claude Code, and it is the one route that
        depends on neither of those gates. Registration alone does not switch it on: start the
        session with <code>claude --dangerously-load-development-channels server:tandem-channel</code
        >.
      {:else if isTauriRuntime()}
        If Claude reports no Monitor tool at all, the channel shim is the one route that depends
        on neither gate. The setup wizard cannot register it, and the desktop app doesn't include
        the <code>tandem</code> command needed to — install it with
        <code>npm install -g tandem-editor@latest</code>, then run
        <code>tandem setup --apply --with-channel-shim</code> from a terminal, then start each
        session with
        <code>claude --dangerously-load-development-channels server:tandem-channel</code>. (Keep
        the global installed — the shim entry runs from it.)
      {:else}
        If Claude reports no Monitor tool at all, the channel shim is the one route that depends
        on neither gate. The setup wizard cannot register it — run
        <code>tandem setup --apply --with-channel-shim</code> from a terminal (that flag is its
        only opt-in), then start each session with
        <code>claude --dangerously-load-development-channels server:tandem-channel</code>.
      {/if}
    </p>
  </div>
</SettingsSection>

<SettingsCodexSection />

<style>
  :global(.connect-app) {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
  }

  .cowork-settings {
    align-self: stretch;
  }

  .connect-app-note {
    margin: 0 0 var(--tandem-space-3);
    font-size: 12px;
    line-height: 1.5;
    color: var(--tandem-fg-muted);
  }

  .push-routes {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
  }
</style>
