<script lang="ts">
/**
 * "Tandem's Claude" in Settings → AI Assistant (#2195): how Tandem's own
 * background Claude starts, and how long it runs. The host puts it in its section.
 *
 * It is also where the user answers for a Claude that Claude Code itself
 * stopped or limited: another account (#2727), a refused start (#2339), or a
 * safety check that never runs (#2387, #2678).
 *
 * Four rules this component exists to keep:
 *   - **Partial saves.** Each control sends only its own field. A whole-object
 *     save from a stale view (a second window, this tab opened before the chat
 *     panel's Turn off) would put back a start mode the user had just changed.
 *   - **Controls stay disabled until a valid read.** A failed or malformed
 *     load must not render the defaults as if they were the saved choice — the
 *     first click would then write `auto` over a saved `off`.
 *   - **Saves are explicit `onchange`s, serialized.** No `$effect` over bound
 *     state (the load's own write would POST), and one request at a time:
 *     `saveLauncherSettings` shares the launcher claim with every other
 *     launcher action, because the nonce is single-use and global. The controls
 *     re-render from what the server stored, and roll back to it on failure.
 *   - **The server's message is never rendered.** Fixed strings per `code`,
 *     the same invariant as the working-directory section beside this one.
 */

import { onDestroy, tick } from "svelte";
import { API_LAUNCHER_SETTINGS } from "../../../shared/api-paths";
import { appliedUnsavedMessage } from "../../../shared/launcher/applied-unsaved";
import {
  type ActionsUnchecked,
  BOUND_TRANSPORT_KINDS,
  type BoundTransportKind,
  isLauncherIdleMinutes,
  LAUNCHER_ERROR_IN_PROGRESS,
  LAUNCHER_ERROR_INVALID_NONCE,
  LAUNCHER_ERROR_OFF_NOT_SAVED,
  LAUNCHER_ERROR_SETTINGS_NEWER,
  LAUNCHER_IDLE_MINUTES_MAX,
  LAUNCHER_IDLE_MINUTES_MIN,
  type LauncherLifetime,
  type LauncherSettings,
  type LauncherSettingsPatch,
  type LauncherStartMode,
  parseLauncherSettings,
  type StartRefusal,
} from "../../../shared/launcher/contract";
import { ERROR_CODE_OWN_WINDOW_ONLY } from "../../../shared/models/contract";
import {
  carryOnAfterAccountSwitch,
  retryTandemClaude,
  saveLauncherSettings,
  startFreshClaudeCode,
} from "../../actions/builtin.svelte.js";
import { fetchLauncherStatus } from "../../actions/launcher-requests.js";
import { isTauriRuntime } from "../../cowork/cowork-helpers";
import { settingsSection } from "../../settings/destinations";
import { settingsNav } from "../../settings/nav";
import {
  ACCOUNT_CHANGED_TEXT,
  actionsUncheckedText,
  CARRY_ON_LABEL,
  START_FRESH_LABEL,
  startRefusedText,
} from "../../status/launcher-stop-copy";
import { otherAgent } from "../../status/tandem-agent.svelte";
import { API_BASE } from "../../utils/fileUpload";
import "../warning-box.css";
import SettingsLink from "./SettingsLink.svelte";

interface Props {
  /** The setup wizard's v1.0 walkthrough (#2198): the start choice alone,
   * with its own copy. Lifetime and idle stay in Settings. */
  startModeOnly?: boolean;
  /** Told when a save starts and when the last one settles, so a host can
   * hold an action that must read the saved mode (the wizard's Connect and
   * Keep, which ask the launcher to start under it). */
  onBusyChange?: (busy: boolean) => void;
}

let { startModeOnly = false, onBusyChange }: Props = $props();

const START_MODES: Array<{ value: LauncherStartMode; label: string; hint: string }> = [
  {
    value: "auto",
    label: "Start automatically",
    hint: "Tandem starts its Claude when Tandem starts.",
  },
  {
    value: "on-click",
    label: "Wait until I click Start",
    hint: "Start it from the status bar or the chat panel when you want it.",
  },
  {
    value: "off",
    label: "Off",
    hint: "Tandem doesn't run its own Claude. Choosing Off stops it now.",
  },
];

const LIFETIMES: Array<{ value: LauncherLifetime; label: string }> = [
  { value: "always", label: "Keep it running in the background" },
  { value: "idle", label: "Stop it when it has been idle" },
];

const LOAD_ERROR = "Couldn't load these settings.";

/** The Settings list of bound transports (#2358 PR 3b-2e1, ownership design
 * §3.3's Ruling C): one fixed label per kind. The server sends kinds only. */
const BOUND_TRANSPORT_LABELS: Record<BoundTransportKind, string> = {
  bridge: "Through Tandem's bridge",
  "direct-http": "Directly over HTTP",
};

let settings = $state<LauncherSettings | null>(null);
/** What the server last said, to go back to when a save and its re-read both
 * fail: a control must not show a choice nobody has. */
let confirmed: LauncherSettings | null = null;
let readOnly = $state(false);
/** The file could not be read: the controls show what Tandem is doing
 * (waiting for Start), and the first save rewrites the file. */
let unreadable = $state(false);
let keptLastGood = $state(false);
let loadError = $state<string | null>(null);
let saveError = $state<string | null>(null);
/** The launcher will not run here at all (stdio, or switched off by the
 * operator), so these settings change nothing until it does. */
let launcherAbsent = $state(false);
/** Multi-session ownership only (#2358 PR 3b-2e1, ownership design §8.7):
 * the latest run of Tandem's Claude failed to bind. A dark server never sends
 * it, so this stays false and nothing new renders. */
let bindFailed = $state(false);
/** Multi-session ownership only (Ruling C): the kinds of the connections bound
 * to the running Claude's run. Empty, and the list not rendered, when the
 * server sends none, which a dark server never does. */
let boundTransports = $state<BoundTransportKind[]>([]);
/** Tandem's Claude is running, and its last API error was a 403 (Bryan,
 * 2026-11-27, "401 only signs out (Recommended)"): an access error, not a
 * sign-in one. An older server never sends it, so nothing new renders. */
let accessDenied = $state(false);
/** What Claude Code itself stopped or limited. Each answers a question only
 * while Claude is the agent Tandem runs. */
let accountChanged = $state(false);
let startRefusal = $state<StartRefusal | null>(null);
/** Refused for good, as against refused and being tried again by itself. */
let refusedForGood = $state(false);
let actionsUnchecked = $state<ActionsUnchecked | null>(null);
/** One of the buttons above the settings is at work. */
let acting = $state(false);
const nav = settingsNav();
/** Offer the skip switch once it has a reason to exist, and keep it for as long
 * as this page is open: turning it off must not take it from under the pointer. */
let skipOffered = $state(false);
/** The idle-minutes field's own text, so an invalid entry can be shown and
 * corrected without being saved. */
let idleText = $state("");
let idleError = $state<string | null>(null);

let mounted = true;
onDestroy(() => {
  mounted = false;
  if (rereadTimer !== null) clearTimeout(rereadTimer);
  // A save cut short by an unmount must not leave the host held busy.
  onBusyChange?.(false);
});

let saving = false;
/** Patches waiting behind the save in flight, merged — latest value wins. */
let queued: LauncherSettingsPatch | null = null;

function errorForCode(code: string | undefined, sent: LauncherSettingsPatch): string {
  switch (code) {
    case LAUNCHER_ERROR_OFF_NOT_SAVED:
      return appliedUnsavedMessage(sent) ?? "Couldn't save this setting.";
    case ERROR_CODE_OWN_WINDOW_ONLY:
      return "This can only be turned on in Tandem's own window.";
    case LAUNCHER_ERROR_SETTINGS_NEWER:
      return "These settings were saved by a newer version of Tandem. Update Tandem to change them.";
    case LAUNCHER_ERROR_IN_PROGRESS:
      return "Another Claude action is still running. Try again in a moment.";
    case LAUNCHER_ERROR_INVALID_NONCE:
      return "Couldn't save — another launcher action got there first. Try again.";
    default:
      return "Couldn't save this setting.";
  }
}

/** Render what the server stored. `idleText` is left alone unless the minutes
 * changed, so a value the user is still typing is not wiped by an unrelated
 * save landing. */
function show(next: LauncherSettings): void {
  if (settings === null || next.idleMinutes !== settings.idleMinutes) {
    idleText = String(next.idleMinutes);
  }
  settings = next;
  confirmed = next;
  if (next.skipSafetyCheck) skipOffered = true;
}

/** Read the stored settings. Also the rollback after a failed save. */
async function loadSettings(): Promise<void> {
  try {
    const res = await fetch(`${API_BASE}${API_LAUNCHER_SETTINGS}`);
    const body = res.ok
      ? ((await res.json().catch(() => null)) as {
          settings?: unknown;
          readOnly?: unknown;
          unreadable?: unknown;
          keptLastGood?: unknown;
        } | null)
      : null;
    if (!mounted) return;
    const parsed = parseLauncherSettings(body?.settings);
    if (parsed === null) {
      loadError = LOAD_ERROR;
      return;
    }
    loadError = null;
    show(parsed);
    readOnly = body?.readOnly === true;
    unreadable = body?.unreadable === true;
    keptLastGood = unreadable && body?.keptLastGood === true;
  } catch {
    if (mounted) loadError = LOAD_ERROR;
  }
}

/** While the last answer carried an ownership diagnosis, re-read it, so a bind
 * that lands later or a setup the user fixes clears the panel without a
 * remount. Only those fields start it, so a dark server is read once, as
 * before; a panel opened inside the bind window before any judgement shows
 * nothing until it is reopened. */
const STATUS_REREAD_MS = 5_000;
let rereadTimer: ReturnType<typeof setTimeout> | null = null;
/** Until when to keep reading after an action: a Claude that starts and is then
 * stopped by the same question shows nothing in between. */
let rereadUntil = 0;
const AFTER_ACTION_MS = 30_000;

function scheduleReread(): void {
  if (!mounted || rereadTimer !== null) return;
  const diagnosed =
    bindFailed ||
    accessDenied ||
    accountChanged ||
    startRefusal !== null ||
    actionsUnchecked !== null ||
    boundTransports.length > 0;
  if (!diagnosed && Date.now() >= rereadUntil) return;
  rereadTimer = setTimeout(() => {
    rereadTimer = null;
    void checkLauncherPresent();
  }, STATUS_REREAD_MS);
}

/** Only the newest read counts: one sent before a click can answer after it. */
let statusRead = 0;

async function checkLauncherPresent(): Promise<void> {
  const read = ++statusRead;
  const status = await fetchLauncherStatus();
  if (!mounted || read !== statusRead) return;
  if (!status.ok) {
    scheduleReread();
    return;
  }
  const value = status.value;
  if (value.available) {
    // Read defensively: an unknown kind is dropped rather than shown, and a
    // malformed field reads as absent.
    bindFailed = value.bindFailed === true;
    accessDenied = value.running && value.accessDenied === true;
    actionsUnchecked = (value.running && value.actionsUnchecked) || null;
    if (actionsUnchecked !== null) skipOffered = true;
    accountChanged = !value.running && value.lastError === "account-changed";
    refusedForGood = !value.running && value.lastError === "start-refused";
    startRefusal = value.running ? null : (value.startRefusal ?? (refusedForGood ? "other" : null));
    const rows: unknown = value.running ? value.boundTransports : undefined;
    boundTransports = Array.isArray(rows)
      ? rows
          .map((row) => (row as { kind?: unknown } | null)?.kind)
          .filter((kind): kind is BoundTransportKind =>
            BOUND_TRANSPORT_KINDS.includes(kind as BoundTransportKind),
          )
      : [];
    scheduleReread();
    return;
  }
  bindFailed = false;
  accessDenied = false;
  actionsUnchecked = null;
  accountChanged = false;
  refusedForGood = false;
  startRefusal = null;
  boundTransports = [];
  launcherAbsent = value.reason === "stdio-mode" || value.reason === "disabled-by-env";
}

void Promise.all([loadSettings(), checkLauncherPresent()]);

/**
 * Run a button above the settings, then read what came of it. The button goes
 * away with its box, so focus that was on it moves to the section's heading.
 */
function act(run: (onDone: () => void) => void): void {
  if (acting) return;
  acting = true;
  run(() => void afterAction());
}

async function afterAction(): Promise<void> {
  rereadUntil = Date.now() + AFTER_ACTION_MS;
  await checkLauncherPresent();
  if (!mounted) return;
  acting = false;
  await tick();
  const boxGone = !accountChanged && !refusedForGood;
  if (boxGone && (document.activeElement === null || document.activeElement === document.body)) {
    nav?.goTo(settingsSection("tandem-claude"));
  }
}

async function save(patch: LauncherSettingsPatch): Promise<void> {
  if (saving) {
    queued = { ...queued, ...patch };
    return;
  }
  saving = true;
  onBusyChange?.(true);
  saveError = null;
  let launcherChanged = false;
  let next: LauncherSettingsPatch | null = patch;
  while (next !== null) {
    const result = await saveLauncherSettings(next);
    if (!mounted) return;
    if (!result.ok) {
      saveError = errorForCode(result.code, next);
      queued = null;
      saving = false;
      onBusyChange?.(false);
      // Claude did stop, or an earlier save in this run changed it, so the
      // status bar and chat panel must re-read.
      if (launcherChanged || result.code === LAUNCHER_ERROR_OFF_NOT_SAVED) {
        window.dispatchEvent(new CustomEvent("tandem:launcher-changed"));
      }
      // Roll the controls back to what is stored, read fresh rather than
      // trusting the pre-click copy.
      await loadSettings();
      if (mounted && loadError !== null && confirmed !== null) show(confirmed);
      return;
    }
    if (next.startMode !== undefined || next.skipSafetyCheck !== undefined) launcherChanged = true;
    next = queued;
    queued = null;
    // Shown only once nothing is queued behind it: rendering an intermediate
    // answer would snap a control the user changed meanwhile back until its
    // own save landed.
    if (next === null) show(result.settings);
  }
  saving = false;
  onBusyChange?.(false);
  unreadable = false;
  // Only these change what the status bar and chat panel show (Off stops
  // Claude, the safety-check switch restarts it), so only they ask for a re-read.
  if (launcherChanged) {
    window.dispatchEvent(new CustomEvent("tandem:launcher-changed"));
    void checkLauncherPresent();
  }
}

/** Show a change at once, then save that field alone. */
function apply(patch: LauncherSettingsPatch): void {
  if (settings === null) return;
  const next = { ...settings, ...patch };
  if (
    next.startMode === settings.startMode &&
    next.lifetime === settings.lifetime &&
    next.skipSafetyCheck === settings.skipSafetyCheck &&
    next.idleMinutes === settings.idleMinutes
  ) {
    return;
  }
  settings = next;
  void save(patch);
}

function commitIdleMinutes(): void {
  const value = Number(idleText.trim());
  if (idleText.trim() === "" || !isLauncherIdleMinutes(value)) {
    idleError = `Enter a whole number of minutes from ${LAUNCHER_IDLE_MINUTES_MIN} to ${LAUNCHER_IDLE_MINUTES_MAX}.`;
    return;
  }
  idleError = null;
  apply({ idleMinutes: value });
}

const controlsDisabled = $derived(settings === null || readOnly);
/** Turning the check back on is never refused, not even over a newer file. */
const skipDisabled = $derived(controlsDisabled && settings?.skipSafetyCheck !== true);
</script>

<div class="tc-section" data-testid="settings-modal-tandem-claude">
  <div class="settings-hint" data-testid="settings-modal-tandem-claude-disclosure">
    Tandem's Claude is a Claude Code session that Tandem runs in the background, so it can answer
    your chat and comments.
    {#if startModeOnly}
      Choose when it starts. How long it runs, and this choice too, can be changed any time in
      Settings → AI Assistant.
    {:else}
      Once started, it keeps running in the background until Tandem itself stops, you turn it off,
      or — if you choose below — it has been idle for a while. An idle stop keeps its conversation:
      starting it again picks up where it left off.
    {/if}
  </div>

  {#if loadError}
    <div role="alert" class="tc-error" data-testid="settings-modal-tandem-claude-load-error">
      {loadError}
    </div>
  {/if}
  {#if readOnly}
    <div class="settings-hint" data-testid="settings-modal-tandem-claude-readonly">
      These settings were saved by a newer version of Tandem, so they can't be changed here.
    </div>
  {/if}
  {#if unreadable}
    <div class="settings-hint" data-testid="settings-modal-tandem-claude-unreadable">
      {#if keptLastGood}
        Tandem couldn't read its saved settings for its Claude, so it is keeping the ones it last
        read, shown here. Choosing a setting here saves a fresh copy.
      {:else}
        Tandem couldn't read its saved settings for its Claude, so it is waiting for you to click
        Start. Choosing a setting here saves a fresh copy.
      {/if}
    </div>
  {/if}
  {#if launcherAbsent}
    <div class="settings-hint" data-testid="settings-modal-tandem-claude-absent">
      Tandem isn't running its own Claude in this setup, so these settings have no effect right now.
    </div>
  {/if}

  {#if !startModeOnly && otherAgent() === null}
    {#if accountChanged}
      <div class="tandem-warning-box tc-warning" data-testid="settings-modal-tandem-claude-account">
        <div role="status">{ACCOUNT_CHANGED_TEXT}</div>
        <div class="tc-actions">
          <button
            type="button"
            class="settings-action"
            aria-disabled={acting}
            onclick={() => act(carryOnAfterAccountSwitch)}
            data-testid="settings-modal-tandem-claude-carry-on">{CARRY_ON_LABEL}</button
          >
          <button
            type="button"
            class="settings-action"
            aria-disabled={acting}
            onclick={() => act(startFreshClaudeCode)}
            data-testid="settings-modal-tandem-claude-start-fresh">{START_FRESH_LABEL}</button
          >
        </div>
      </div>
    {:else if startRefusal !== null}
      <div class="tandem-warning-box tc-warning" data-testid="settings-modal-tandem-claude-refused">
        <div role="status">
          {startRefusedText(startRefusal)}
          {refusedForGood
            ? "Claude's conversation is kept."
            : "Tandem is trying again by itself, and Claude's conversation is kept."}
        </div>
        {#if refusedForGood}
          <div class="tc-actions">
            <button
              type="button"
              class="settings-action"
              aria-disabled={acting}
              onclick={() => act(retryTandemClaude)}
              data-testid="settings-modal-tandem-claude-retry">Try again</button
            >
          </div>
        {/if}
      </div>
    {/if}
    {#if actionsUnchecked !== null}
      <div
        role="status"
        class="tandem-warning-box tc-warning"
        data-testid="settings-modal-tandem-claude-unchecked"
        data-cause={actionsUnchecked}
      >
        {actionsUncheckedText(actionsUnchecked, settings?.skipSafetyCheck === true)}
        {#if settings?.skipSafetyCheck !== true}
          You can also let it edit and save without the check, below.
        {/if}
      </div>
    {/if}
  {/if}
  {#if !startModeOnly && skipOffered}
    <fieldset class="tc-fieldset" disabled={skipDisabled}>
      <legend class="settings-hint tc-legend">What may it do without a safety check?</legend>
      <label class="tc-option">
        <input
          type="checkbox"
          checked={settings?.skipSafetyCheck === true}
          onchange={(e) => apply({ skipSafetyCheck: e.currentTarget.checked })}
          data-testid="settings-modal-tandem-claude-skip-check"
        />
        <span>
          Let it edit and save without the check
          <span class="tc-option-hint">
            Off unless you turn it on. While it's on, Tandem's Claude changes and saves the documents
            open in Tandem without asking, even when the check works. Hidden instructions in a
            document could make it do that too. Opening another file still needs the check, so open
            it yourself. If Tandem's Claude is running, changing this restarts it and keeps its
            conversation.
          </span>
        </span>
      </label>
    </fieldset>
  {/if}
  {#if !startModeOnly && bindFailed}
    <!-- Ownership design §8.7: the reason, and no Start (a restart reproduces
         it). The remedies are the install's: the setup wizard and doctor. -->
    <div
      role="status"
      class="tandem-warning-box tc-warning"
      data-testid="settings-modal-tandem-claude-bind-failed"
    >
      Tandem's Claude couldn't connect its Tandem tools, so it isn't holding your documents or
      answering for them. Starting it again won't fix this. Set Claude Code up again with the
      integration wizard{#if !isTauriRuntime()}, or run <code>tandem doctor</code> in a terminal to
        see what's wrong{/if}. The wizard is at the top of this page: <SettingsLink to="connect-app" />.
    </div>
  {/if}
  {#if !startModeOnly && accessDenied}
    <!-- A 403: the sign-in worked and access was refused, so this names the
         account's permissions, never signing in, and offers no Restart. -->
    <div
      role="status"
      class="tandem-warning-box tc-warning"
      data-testid="settings-modal-tandem-claude-access-denied"
    >
      Tandem's Claude is running, but Claude's service refused it access (an access error, not a
      sign-in problem). Check that the account, organization or API key Claude Code uses is allowed
      to use Claude Code. Tandem's Claude stays running and recovers on its own once access is
      allowed.
    </div>
  {/if}
  {#if !startModeOnly && boundTransports.length > 0}
    <div class="tc-bound" data-testid="settings-modal-tandem-claude-bound-transports">
      <div class="settings-hint">
        {boundTransports.length === 1
          ? "Connected to Tandem's tools by one connection:"
          : `Connected to Tandem's tools by ${boundTransports.length} connections:`}
      </div>
      <ul class="tc-bound-list">
        {#each boundTransports as kind, i (i)}
          <li data-testid="settings-modal-tandem-claude-bound-transport" data-kind={kind}>
            {BOUND_TRANSPORT_LABELS[kind]}
          </li>
        {/each}
      </ul>
    </div>
  {/if}

  <fieldset class="tc-fieldset" disabled={controlsDisabled}>
    <legend class="settings-hint tc-legend">When should it start?</legend>
    {#each START_MODES as mode (mode.value)}
      <label class="tc-option">
        <input
          type="radio"
          name="tandem-claude-start-mode"
          value={mode.value}
          checked={settings?.startMode === mode.value}
          onchange={() => apply({ startMode: mode.value })}
          data-testid="settings-modal-tandem-claude-start-{mode.value}"
        />
        <span>
          {mode.label}
          <span class="tc-option-hint">{mode.hint}</span>
        </span>
      </label>
    {/each}
  </fieldset>

  {#if !startModeOnly}
  <fieldset class="tc-fieldset" disabled={controlsDisabled}>
    <legend class="settings-hint tc-legend">How long should it run?</legend>
    {#each LIFETIMES as lifetime (lifetime.value)}
      <label class="tc-option">
        <input
          type="radio"
          name="tandem-claude-lifetime"
          value={lifetime.value}
          checked={settings?.lifetime === lifetime.value}
          onchange={() => apply({ lifetime: lifetime.value })}
          data-testid="settings-modal-tandem-claude-lifetime-{lifetime.value}"
        />
        <span>{lifetime.label}</span>
      </label>
    {/each}
    <div class="tc-option tc-indented">
      <label for="tandem-claude-idle-minutes">Idle for</label>
      <input
        id="tandem-claude-idle-minutes"
        class="tc-minutes"
        type="number"
        min={LAUNCHER_IDLE_MINUTES_MIN}
        max={LAUNCHER_IDLE_MINUTES_MAX}
        step="1"
        value={idleText}
        oninput={(e) => {
          idleText = e.currentTarget.value;
        }}
        onchange={commitIdleMinutes}
        disabled={settings?.lifetime !== "idle"}
        aria-describedby="tandem-claude-idle-hint"
        aria-invalid={idleError !== null}
        data-testid="settings-modal-tandem-claude-idle-minutes"
      />
      <span>minutes</span>
    </div>
    <div id="tandem-claude-idle-hint" class="settings-hint tc-indented">
      {settings?.lifetime === "idle"
        ? "Counted from the end of its last turn. It never stops in the middle of one."
        : "Only used when “Stop it when it has been idle” is chosen."}
    </div>
    {#if idleError}
      <div
        role="alert"
        class="tc-error tc-indented"
        data-testid="settings-modal-tandem-claude-idle-error"
      >
        {idleError}
      </div>
    {/if}
  </fieldset>
  {/if}

  {#if saveError}
    <div role="alert" class="tc-error" data-testid="settings-modal-tandem-claude-save-error">
      {saveError}
    </div>
  {/if}
</div>

<style>
  .tc-section {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
  }
  .tc-fieldset {
    border: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-1);
  }
  .tc-legend {
    padding: 0;
    margin-bottom: var(--tandem-space-1);
  }
  .tc-option {
    display: flex;
    align-items: flex-start;
    gap: var(--tandem-space-2);
    font-size: 12px;
    cursor: pointer;
  }
  .tc-option-hint {
    display: block;
    color: var(--tandem-fg-muted);
    font-size: 11px;
  }
  .tc-indented {
    padding-left: var(--tandem-space-5);
    align-items: center;
  }
  .tc-minutes {
    width: 5em;
    font-size: 12px;
    padding: var(--tandem-space-1) var(--tandem-space-2);
    border-radius: var(--tandem-r-2);
    border: 1px solid var(--tandem-border);
    background: var(--tandem-surface);
    color: var(--tandem-fg);
  }
  .tc-error {
    font-size: 11px;
    color: var(--tandem-error-fg-strong);
  }
  /* Box and colours come from `.tandem-warning-box`. */
  .tc-warning {
    font-size: 11px;
  }
  .tc-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--tandem-space-2);
    margin-top: var(--tandem-space-2);
  }
  .tc-bound-list {
    margin: 0;
    padding-left: var(--tandem-space-5);
    font-size: 12px;
  }
</style>
