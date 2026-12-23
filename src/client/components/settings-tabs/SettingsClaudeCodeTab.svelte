<script lang="ts">
import { onDestroy } from "svelte";
import { ACP_ENABLED } from "../../../shared/acp/contract";
import { API_LAUNCHER_WORKING_DIRECTORY } from "../../../shared/api-paths";
import {
  COWORK_ENABLED,
  SELECTION_DWELL_MAX_MS,
  SELECTION_DWELL_MIN_MS,
} from "../../../shared/constants";
import {
  API_INTEGRATIONS_EXISTING,
  type ExistingMcpInstall,
} from "../../../shared/integrations/contract";
import {
  LAUNCHER_ERROR_IN_PROGRESS,
  LAUNCHER_ERROR_INVALID_BODY,
  LAUNCHER_ERROR_NO_INTEGRATION,
  LAUNCHER_ERROR_NOT_AVAILABLE,
  LAUNCHER_ERROR_PATH_REJECTED,
  type WorkingDirectoryIgnored,
} from "../../../shared/launcher/contract";
import { fetchLauncherStatus } from "../../actions/builtin.svelte.js";
import { isTauriRuntime } from "../../cowork/cowork-helpers";
import { licenseStore } from "../../hooks/useLicense.svelte";
import { sectionHeadingId } from "../../settings/destinations";
import { disabledControlStyle } from "../../utils/colors";
import { API_BASE } from "../../utils/fileUpload";
import { aiOffCopy } from "../../utils/license-ui";
import "../warning-box.css";
import { responseErrorMessage } from "../../utils/response-error";
import PushRoutesInfo from "../PushRoutesInfo.svelte";
import type { SettingsTabContext } from "../SettingsModal.svelte";
import SettingsLink from "./SettingsLink.svelte";
import SettingsLinks from "./SettingsLinks.svelte";
import SettingsManagedAgentSection from "./SettingsManagedAgentSection.svelte";
import SettingsSection from "./SettingsSection.svelte";
import SettingsTandemClaudeSection from "./SettingsTandemClaudeSection.svelte";

// Map the server's stable `code` field (POST /api/launcher/working-directory,
// `src/server/launcher/api-routes.ts`) to fixed client strings. We deliberately
// DO NOT render the server's `body.message` — it's free-form text and rendering
// it verbatim would violate the "fixed strings only — never include raw
// err.message/paths in the banner" invariant the moment a future server change
// interpolated the submitted path into `message`. Unknown codes fall back to a
// generic string so a new server-side code can't leak through.
function workingDirErrorForCode(code: unknown): string {
  switch (code) {
    case LAUNCHER_ERROR_PATH_REJECTED:
      return "Claude's working folder must be inside your home folder.";
    case LAUNCHER_ERROR_INVALID_BODY:
      return "That folder path is not valid.";
    case LAUNCHER_ERROR_IN_PROGRESS:
      return "Another change to the working folder is still being saved. Try again.";
    case LAUNCHER_ERROR_NO_INTEGRATION:
      return "No Claude Code integration is configured.";
    case LAUNCHER_ERROR_NOT_AVAILABLE:
      return "Auto-launcher is not available in this Tandem build.";
    default:
      return "Couldn't save the working folder.";
  }
}

// Keep `$props()` as a single proxy variable and read fields via `ctx.foo`.
// Capturing into a local and then destructuring (`let c = $props(); let { settings } = c`)
// would freeze the inner getters at mount (feedback_svelte_getter_destructuring).
let ctx: SettingsTabContext = $props();

function openWizard() {
  // Custom event picked up by App.svelte. Avoids threading a callback through
  // every SettingsModal tab; the modal owner already listens for tab actions.
  window.dispatchEvent(new CustomEvent("tandem:open-integration-wizard"));
}

// --- workingDirectory picker (#477 PR 4b) ---------------------------------
// State here is local to this mount — the settings ctx targets useTandemSettings,
// while workingDirectory lives on the claude-code integration in integrations.json.

let workingDirectory = $state<string | null>(null);
let wdInflight = $state(false);
let wdError = $state<string | null>(null);
let wdLoaded = $state(false);
let hasIntegration = $state(false);
/**
 * Captures the load-failure reason so the UI can surface a banner instead
 * of silently hiding the working-directory section. `null` means either
 * "load hasn't completed yet" (gated by `wdLoaded`) or "load succeeded but
 * no claude-code integration was returned" — both pre-existing states.
 */
let lastLoadError = $state<string | null>(null);
/**
 * #1822 item 4a: the launcher home-confines the saved `workingDirectory` and
 * falls back to home when it cannot use it. Without a signal the input below
 * kept showing the saved folder while Claude ran in home. Read from
 * `GET /api/launcher/status` (a loopback-only field), so it describes the LAST
 * spawn.
 *
 * The warning shows only while the folder loaded here IS the one that spawn
 * refused (`showWdIgnored`). A bare "the last spawn ignored it" flag could not
 * tell a stale verdict from a current one: after a valid folder was saved, a
 * remount re-read the flag and showed the warning again for a folder that was
 * fine. Comparing against the saved value holds whoever wrote the file — this
 * tab, the wizard, `POST /api/integrations`, or a hand edit. A successful
 * save or reset also clears it locally.
 */
let wdIgnored = $state<WorkingDirectoryIgnored | null>(null);
const showWdIgnored = $derived(
  wdIgnored !== null &&
    workingDirectory !== null &&
    wdIgnored.workingDirectory === workingDirectory,
);
/** Fixed strings per reason: never interpolate the path (see
 * `workingDirErrorForCode`). */
const WD_IGNORED_COPY: Record<WorkingDirectoryIgnored["reason"], string> = {
  "outside-home":
    "This folder is not inside your home directory, so Claude last launched in your home directory instead. Choose a folder inside home, or reset to default.",
  unresolvable:
    "Claude couldn't use this folder when it last launched (it may have been moved or deleted), so it started in your home directory instead. Choose another folder, or reset to default.",
};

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
let hasOpencodeIntegration = $state(false);
const showConnectCallout = $derived(
  wdLoaded && !hasIntegration && !hasOpencodeIntegration && !lastLoadError,
);

// Mounted-guard for async fetch — matches the pattern in TitleBar.svelte
// (search "mounted = true" / "if (!mounted) return"). Without it,
// `loadWorkingDirectory` writes to `$state` after the component unmounts,
// which Svelte will not warn about but is a leak nonetheless.
let mounted = true;
onDestroy(() => {
  mounted = false;
});

async function loadWorkingDirectory() {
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
    hasOpencodeIntegration = file.integrations?.some((i) => i.kind === "opencode") ?? false;
    const entry = file.integrations?.find((i) => i.kind === "claude-code");
    if (entry) {
      hasIntegration = true;
      workingDirectory = entry.workingDirectory ?? null;
      if (workingDirectory !== null) void loadWorkingDirectoryIgnored();
    }
  } catch (err) {
    if (!mounted) return;
    // Fixed-string banner — don't leak `err.message` to the user (the message
    // can contain absolute paths and URLs from the underlying fetch error).
    // Debug detail still goes to the console for developer triage.
    console.warn("[Settings] Failed to load workingDirectory:", err);
    lastLoadError = "Couldn't load Claude's working folder.";
  } finally {
    if (mounted) wdLoaded = true;
  }
}

void loadWorkingDirectory();

/** Best-effort: a failed or unparseable status read leaves the warning hidden,
 * which is the pre-#1822 display rather than a new claim. The shape is checked
 * field by field, so an older server (no field) or a foreign body shows
 * nothing. */
async function loadWorkingDirectoryIgnored() {
  try {
    const status = await fetchLauncherStatus();
    if (!mounted || !status.ok) return;
    const raw = (status.value as { workingDirectoryIgnored?: unknown }).workingDirectoryIgnored as
      | Partial<WorkingDirectoryIgnored>
      | undefined;
    wdIgnored =
      raw !== null &&
      typeof raw === "object" &&
      (raw.reason === "outside-home" || raw.reason === "unresolvable") &&
      typeof raw.workingDirectory === "string"
        ? { reason: raw.reason, workingDirectory: raw.workingDirectory }
        : null;
  } catch (err) {
    console.warn("[Settings] Failed to read launcher status:", err);
  }
}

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
 * same best-effort shape as `loadWorkingDirectory` above: a failed or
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

async function persistWorkingDirectory(value: string | null) {
  wdInflight = true;
  wdError = null;
  try {
    const res = await fetch(`${API_BASE}${API_LAUNCHER_WORKING_DIRECTORY}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workingDirectory: value }),
    });
    if (!mounted) return;
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { code?: string };
      if (!mounted) return;
      // Map the server's stable `code` to a fixed string — never render the
      // server's free-form `message` (see `workingDirErrorForCode`).
      wdError = workingDirErrorForCode(body.code);
      return;
    }
    const body = (await res.json()) as { workingDirectory?: string | null };
    if (!mounted) return;
    workingDirectory = body.workingDirectory ?? null;
    wdIgnored = null;
    // Fixed-string success toast (E5). Never include `err.message` or the
    // resolved path — the toast surface is shared with other warnings and
    // path leakage isn't appropriate there.
    ctx.notify("info", "Working folder saved.");
  } catch (err) {
    if (!mounted) return;
    // Fixed-string banner — `err.message` can carry absolute paths / URLs
    // from the underlying fetch failure. Detail goes to the console only.
    console.warn("[Settings] Failed to save workingDirectory:", err);
    wdError = "Couldn't save the working folder.";
  } finally {
    if (mounted) wdInflight = false;
  }
}

async function pickFolder() {
  // Split the try-blocks so a dynamic-import failure (plugin missing /
  // not registered) is distinguishable from an `open()` rejection
  // (permission denied, IPC failure, user-cancel-with-error). Both
  // notifications use fixed strings — raw `err.message` can include
  // absolute paths from Tauri's IPC error envelopes.
  let openFn: typeof import("@tauri-apps/plugin-dialog").open;
  try {
    ({ open: openFn } = await import("@tauri-apps/plugin-dialog"));
  } catch (err) {
    console.warn("[Settings] Folder picker import failed:", err);
    ctx.notify("error", "Folder picker plugin unavailable");
    return;
  }
  try {
    const selected = await openFn({
      directory: true,
      multiple: false,
      title: "Choose Claude's working folder",
    });
    if (typeof selected === "string") {
      void persistWorkingDirectory(selected);
    }
  } catch (err) {
    console.warn("[Settings] Folder picker open() failed:", err);
    ctx.notify("error", "Folder picker permission denied or IPC error");
  }
}

function handleManualSave(e: SubmitEvent) {
  e.preventDefault();
  const input = (e.target as HTMLFormElement).elements.namedItem("wd") as HTMLInputElement | null;
  const value = input?.value.trim();
  void persistWorkingDirectory(value ? value : null);
}

function handleReset() {
  void persistWorkingDirectory(null);
}
</script>

<!-- #1521: the licence refuses the AI. The tab stays reachable; one line says
     why nothing here will bring Claude back until a license is in place. -->
{#if licenseStore.ui.aiNotice !== null}
  <div
    data-testid="claude-code-ai-off-hint"
    class="tandem-warning-box"
    role="status"
    style="margin-bottom: var(--tandem-space-3);"
  >
    {aiOffCopy(licenseStore.ui.aiNotice).sentence}
  </div>
{/if}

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
        Tandem's AI works through Claude Code or Claude Desktop using your existing Claude
        sign-in — no API key needed. The setup wizard connects it in one step.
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

  <p
    style="font-size: 12px; line-height: 1.5; color: var(--tandem-fg-muted); margin: 0 0 var(--tandem-space-3);"
  >
    Tandem connects to any MCP-capable AI client over its MCP endpoint. Claude (Claude Code and
    Claude Desktop) is the default integration — auto-configured, tested, and the only client whose
    channel-push and auto-launch extras are validated today. Other clients can connect
    manually using the MCP endpoint, whose host and port are on the Server page:
    <SettingsLink to="connection-details" />.
  </p>
  <button
    type="button"
    onclick={openWizard}
    data-testid="settings-modal-open-integration-wizard"
    style="font-size: 12px; padding: var(--tandem-space-2) var(--tandem-space-3); border-radius: var(--tandem-r-2); border: 1px solid var(--tandem-border); background: var(--tandem-surface-muted); color: var(--tandem-fg); cursor: pointer; align-self: flex-start;"
  >
    <!-- "Reopen" reads as a power-user re-entry; for an unconfigured user this
         is the setup entry point, so the label adapts (#1022). Keyed off the
         load-settled callout state (not `hasIntegration` directly) so configured
         users keep the historical "Reopen…" label during the brief integrations
         fetch instead of seeing it flicker. -->
    {showConnectCallout ? "Open integration wizard…" : "Reopen integration wizard…"}
  </button>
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
  <SettingsLinks lead="In Editor:" to={["toolbars"]} />
</SettingsSection>

{#if wdLoaded && !hasIntegration && lastLoadError}
  <div
    role="alert"
    data-testid="settings-modal-working-directory-load-error"
    style="font-size: 11px; color: var(--tandem-error-fg-strong); background: var(--tandem-error-bg); border: 1px solid var(--tandem-error-border); border-radius: var(--tandem-r-2); padding: var(--tandem-space-2);"
  >
    {lastLoadError}
  </div>
{/if}

<!-- One heading throughout, so a visit that asked for this section keeps its
     focus when the answer arrives. An ordinary visit waits for the answer. -->
{#if (wdLoaded && hasIntegration) || ctx.requestedSection === "claude-folder"}
  <SettingsSection id="claude-folder">
  {#if wdLoaded && hasIntegration}
  <div data-testid="settings-modal-working-directory" style="display: flex; flex-direction: column; gap: var(--tandem-space-2);">
    <div id="settings-claude-folder-hint" class="settings-hint">
      The folder Tandem's Claude starts in. Leave blank for your home folder. To see the
      suggestions about this folder again, run Show working-folder reminders again in the command
      palette.
    </div>
    <form onsubmit={handleManualSave} style="display: flex; gap: var(--tandem-space-2);">
      <input
        type="text"
        name="wd"
        aria-labelledby={sectionHeadingId("claude-folder")}
        aria-describedby="settings-claude-folder-hint"
        value={workingDirectory ?? ""}
        placeholder={"(default: home)"}
        disabled={wdInflight}
        data-testid="settings-modal-working-directory-input"
        style="flex: 1; font-size: 12px; padding: var(--tandem-space-2); border-radius: var(--tandem-r-2); border: 1px solid var(--tandem-border); background: var(--tandem-surface); color: var(--tandem-fg); font-family: var(--tandem-font-mono);"
      />
      <button
        type="submit"
        disabled={wdInflight}
        data-testid="settings-modal-working-directory-save"
        style="font-size: 12px; padding: var(--tandem-space-2) var(--tandem-space-3); border-radius: var(--tandem-r-2); border: 1px solid var(--tandem-border); background: var(--tandem-surface-muted); color: var(--tandem-fg); cursor: pointer;"
      >Save</button>
    </form>
    <div style="display: flex; gap: var(--tandem-space-2);">
      {#if isTauriRuntime()}
        <button
          type="button"
          onclick={pickFolder}
          disabled={wdInflight}
          data-testid="settings-modal-working-directory-pick"
          style="font-size: 12px; padding: var(--tandem-space-2) var(--tandem-space-3); border-radius: var(--tandem-r-2); border: 1px solid var(--tandem-border); background: var(--tandem-surface-muted); color: var(--tandem-fg); cursor: pointer;"
        >Choose folder…</button>
      {/if}
      <button
        type="button"
        onclick={handleReset}
        disabled={wdInflight || workingDirectory === null}
        data-testid="settings-modal-working-directory-reset"
        style="font-size: 12px; padding: var(--tandem-space-2) var(--tandem-space-3); border-radius: var(--tandem-r-2); border: 1px solid var(--tandem-border); background: transparent; color: var(--tandem-fg-muted); cursor: pointer;"
      >Reset to default</button>
    </div>
    {#if showWdIgnored && wdIgnored !== null}
      <div
        role="status"
        class="tandem-warning-box"
        data-testid="settings-modal-working-directory-ignored"
        style="font-size: 11px;"
      >
        {WD_IGNORED_COPY[wdIgnored.reason]}
      </div>
    {/if}
    {#if wdError}
      <div role="alert" style="font-size: 11px; color: var(--tandem-error-fg-strong);">
        {wdError}
      </div>
    {/if}
  </div>
  {:else}
    <div class="settings-hint" role="status" data-testid="settings-modal-working-directory-unready">
      {#if !wdLoaded}
        Checking whether Claude Code is set up…
      {:else if lastLoadError}
        Tandem couldn't read this setting. The reason is shown above.
      {:else}
        This needs Claude Code, which isn't set up yet. Start with <SettingsLink to="connect-app" />.
      {/if}
    </div>
  {/if}
  </SettingsSection>
{/if}

{#if ACP_ENABLED}
  <SettingsManagedAgentSection />
{/if}

<!-- #2195: how Tandem's own Claude starts and how long it runs. Gated like the
     working directory above: both describe the Claude Code integration's
     launcher, and with no claude-code entry there is nothing for them to
     govern. -->
{#if wdLoaded && hasIntegration}
  <SettingsTandemClaudeSection />
{/if}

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
{#if wdLoaded && hasIntegration}
  <SettingsSection id="real-time-updates"
    data-testid="settings-modal-push-routes"
    style="display: flex; flex-direction: column; gap: var(--tandem-space-2);"
  >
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
  </SettingsSection>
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
    <CoworkSettingsComp />
  {/await}
{/if}

<style>
  :global(.connect-app) {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
  }
</style>
