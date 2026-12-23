<script lang="ts">
import { isTauriRuntime } from "../../cowork/cowork-helpers";
import { loadInvoke } from "../../cowork/cowork-invoke";
import { createAppInfo } from "../../hooks/useAppInfo.svelte";
import { createBugReportUrl } from "../../hooks/useBugReportUrl.svelte";
import { isCrashReportingEnabled } from "../../sentry";
import { readClientLog } from "../../utils/client-log";
import { formatDiagnostics, summarizeUserAgent } from "../../utils/diagnostics";
import { fetchDiagnostics } from "../../utils/diagnostics-fetch";
import { openServerPath } from "../../utils/server-paths";
import type { SettingsTabContext } from "../SettingsModal.svelte";
import SettingsActionButton from "./SettingsActionButton.svelte";
import SettingsLinks from "./SettingsLinks.svelte";
import SettingsSection from "./SettingsSection.svelte";

// Keep `$props()` as a single proxy variable and read fields via `ctx.foo`.
// Capturing into a local and then destructuring (`let c = $props(); let { open } = c`)
// would freeze the getter at mount (feedback_svelte_getter_destructuring), so
// the open flag would stall and `createAppInfo` would never see open transitions.
let ctx: SettingsTabContext = $props();

const appInfo = createAppInfo(() => ctx.open);
// Primed from the link's hover or focus, not from the page opening: see the
// hook. The getter is for teardown, which the hook owns.
const bugReport = createBugReportUrl(() => ctx.open);
let docsLoading = $state(false);
let docsError = $state<string | null>(null);
let diagLoading = $state(false);

async function handleCopyDiagnostics(): Promise<void> {
  diagLoading = true;
  let text: string;
  try {
    // `maxAgeMs: 0` — an explicit click means "the state right now". Serving a
    // cached report here would hand a user who just fixed something the report
    // from before the fix.
    const result = await fetchDiagnostics({ maxAgeMs: 0 });
    if (!result.ok) {
      ctx.notify(
        "error",
        result.reason === "unreachable"
          ? "Couldn't reach the server — is it running?"
          : // The server WAS reached — an "is it running?" message would misdirect.
            // #1824 item N: the desktop app has no `tandem` command (#1817's own
            // precedent) — point at the in-app Open log folder button instead.
            diagnosticsFailedMessage(),
      );
      return;
    }
    // Format before entering the clipboard try, so a malformed payload isn't
    // misreported as a clipboard-permission problem.
    text = formatDiagnostics(result.payload, {
      browser: summarizeUserAgent(navigator.userAgent),
      // Client-side warnings the server cannot see (#1439). Read, not drained:
      // the Report-a-bug link is a second consumer of the same buffer.
      clientLog: readClientLog(),
    });
  } catch {
    ctx.notify("error", diagnosticsFailedMessage());
    return;
  } finally {
    diagLoading = false;
  }
  try {
    await navigator.clipboard.writeText(text);
    ctx.notify("info", "Diagnostics copied to clipboard");
  } catch {
    // Clipboard access denied (permissions policy / non-secure context).
    // #1824 item N: same CLI-vocabulary gate as diagnosticsFailedMessage().
    ctx.notify(
      "error",
      isTauriRuntime()
        ? "Couldn't access the clipboard — use the Open log folder button instead"
        : "Couldn't access the clipboard — run `tandem doctor` in a terminal instead",
    );
  }
}

/**
 * #1824 item N: three toast messages unconditionally said "try `tandem
 * doctor` in a terminal" — the desktop app has no `tandem` command
 * (#1817's own precedent). Desktop points at the in-tab Open log folder
 * button; the non-Tauri (npm-global, browser) build keeps the CLI wording,
 * since the `tandem` command genuinely exists there.
 */
function diagnosticsFailedMessage(): string {
  return isTauriRuntime()
    ? "Diagnostics failed on the server — try the Open log folder button"
    : "Diagnostics failed on the server — try `tandem doctor` in a terminal";
}

async function handleOpenLogFolder(): Promise<void> {
  try {
    const [{ appLogDir }, invoke] = await Promise.all([
      import("@tauri-apps/api/path"),
      loadInvoke(),
    ]);
    const path = await appLogDir();
    await invoke("show_in_file_manager", { path });
  } catch {
    ctx.notify("error", "Couldn't open the log folder");
  }
}

async function handleViewDocumentation(): Promise<void> {
  const filePath = appInfo.info?.workflowsPath;
  if (!filePath) {
    docsError = "Documentation file not found.";
    return;
  }
  docsLoading = true;
  docsError = null;
  const result = await openServerPath(filePath, {
    readOnly: true,
    notFoundMessage: "Documentation file not found.",
    failureMessage: "Failed to open documentation.",
  });
  docsLoading = false;
  if (!result.ok) {
    docsError = result.error;
  }
  // Unlike the changelog button, this one keeps Settings open when it worked.
}

const aboutRows = $derived.by(() => {
  const info = appInfo.info;
  if (!info) return [];

  const rows: Array<{ label: string; value: string }> = [
    { label: "Version", value: `Tandem v${info.version}` },
    {
      label: "Tools",
      value:
        info.toolCount === null ? "Tool count unavailable" : `${info.toolCount} tools available`,
    },
    { label: "MCP SDK", value: `MCP SDK ${info.mcpSdkVersion}` },
    { label: "Transport", value: info.transport?.toUpperCase() ?? "—" },
  ];

  if (info.storagePath) rows.push({ label: "Storage", value: info.storagePath });
  if (info.tokenRotatedAt !== undefined) {
    rows.push({
      label: "Token",
      value:
        info.tokenRotatedAt === null
          ? "Token not created"
          : `Token rotated ${new Date(info.tokenRotatedAt).toLocaleString()}`,
    });
  }
  if (info.changelogPath) rows.push({ label: "Changelog", value: info.changelogPath });
  // Shown even where the License page offers no button (a dev or npm tree's bare
  // LICENSE, which /api/open refuses), so every copy says where it is.
  if (info.licensePath) rows.push({ label: "License file", value: info.licensePath });

  // Crash reporting (#921) is opt-in via the TANDEM_SENTRY_DSN env var and off
  // by default; surface its status read-only (no toggle — the env var is the
  // single source of truth).
  rows.push({
    label: "Crash reports",
    value: isCrashReportingEnabled()
      ? "On (TANDEM_SENTRY_DSN set)"
      : "Off — opt in with TANDEM_SENTRY_DSN",
  });

  return rows;
});
</script>

<SettingsSection id="version-changes">
  <div class="about-actions">
    <span class="about-version">{appInfo.info ? `Tandem v${appInfo.info.version}` : "Tandem"}</span>
    {#if ctx.help}
      <SettingsActionButton
        data-testid="settings-modal-view-changelog-btn"
        action={ctx.help.changelog}
        ready={ctx.help.ready}
        label="Changelog"
        busyLabel="Opening…"
      />
    {/if}
  </div>
  {#if ctx.help?.changelog.error}
    <div role="alert" data-testid="settings-modal-changelog-error" class="settings-action-error">
      {ctx.help.changelog.error}
    </div>
  {/if}
  <div class="settings-hint">Opens the release notes as a read-only document.</div>
</SettingsSection>

<SettingsSection id="learn-tandem">
  <div class="about-actions">
    <button
      type="button"
      class="settings-action"
      data-testid="settings-modal-view-documentation-btn"
      onclick={() => void handleViewDocumentation()}
      disabled={docsLoading || appInfo.loading}
    >
      {docsLoading ? "Opening…" : "View documentation"}
    </button>
    <!-- Offered only when fully wired (WS-E, #2605): the server names a
         welcomePath AND the app gave a re-arm callback. A mount that forgets
         the callback can't show a button that reopens the doc but silently
         fails to replay. -->
    {#if ctx.help?.canReplay}
      <SettingsActionButton
        data-testid="settings-modal-replay-tutorial-btn"
        action={ctx.help.replay}
        ready={ctx.help.ready}
        label="Replay tutorial"
        busyLabel="Restoring…"
      />
    {/if}
  </div>
  {#if docsError}
    <div role="alert" class="settings-action-error">{docsError}</div>
  {/if}
  {#if ctx.help?.canReplay}
    {#if ctx.help.replay.error}
      <div role="alert" data-testid="settings-modal-replay-error" class="settings-action-error">
        {ctx.help.replay.error}
      </div>
    {/if}
    <div class="settings-hint">
      Replay tutorial puts the welcome document back to its original text. If you changed it, your
      copy is kept in its version history.
    </div>
  {/if}
</SettingsSection>

<SettingsSection id="troubleshooting">
  <div class="about-actions">
    <button
      type="button"
      class="settings-action"
      data-testid="settings-modal-copy-diagnostics-btn"
      onclick={() => void handleCopyDiagnostics()}
      disabled={diagLoading}
    >
      {diagLoading ? "Collecting…" : "Copy diagnostics"}
    </button>
    {#if isTauriRuntime()}
      <button
        type="button"
        class="settings-action"
        data-testid="settings-modal-open-log-folder-btn"
        onclick={() => void handleOpenLogFolder()}
      >
        Open log folder
      </button>
    {/if}
    <!-- Stays an <a>: the href is upgraded in place once diagnostics land,
         so the click never awaits a fetch (which would lose user activation
         and get popup-blocked in the browser build). Hover/focus start the
         prefetch; if it hasn't landed, this is still the plain issue URL. -->
    <a
      href={bugReport.url}
      onpointerenter={bugReport.primeOnDwell}
      onpointerleave={bugReport.cancelDwell}
      onfocus={bugReport.primeOnDwell}
      onblur={bugReport.cancelDwell}
      target="_blank"
      rel="noreferrer"
      data-testid="settings-modal-report-bug-link"
      class="settings-action"
    >
      Report a bug
    </a>
  </div>
  <div class="settings-hint">
    Report a bug opens a public GitHub issue form, which may already hold your diagnostics. Read it
    through before you send it.
  </div>
  <SettingsLinks lead="In Server:" to={["document-sync"]} />
</SettingsSection>

<SettingsSection id="app-details" data-testid="settings-modal-app-info-footer">
  {#if appInfo.loading}
    <div style="font-size: 11px; color: var(--tandem-fg-subtle);">Loading...</div>
  {:else if appInfo.info}
    <dl
      data-allow-context-menu
      style="display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 5px 14px; margin: 0; font-size: 11px;"
    >
      {#each aboutRows as row (row.label)}
        <dt style="color: var(--tandem-fg-subtle);">{row.label}</dt>
        <dd
          style="margin: 0; color: var(--tandem-fg-muted); overflow-wrap: anywhere; font-family: var(--tandem-font-mono);"
        >
          {row.value}
        </dd>
      {/each}
    </dl>
  {:else}
    <div style="font-size: 11px; color: var(--tandem-fg-subtle);">
      App info unavailable.
    </div>
  {/if}
</SettingsSection>

<style>
  .about-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--tandem-space-2);
    margin-bottom: var(--tandem-space-2);
  }

  .about-version {
    font-size: 13px;
    color: var(--tandem-fg);
  }
</style>
