<script lang="ts">
import { USER_NAME_MAX_LEN } from "../../../shared/constants";
import { isTauriRuntime } from "../../cowork/cowork-helpers";
import { createAutostart } from "../../hooks/useAutostart.svelte";
import { createUserName } from "../../hooks/useUserName.svelte";
import { sectionHeadingId } from "../../settings/destinations";
import { resyncCheckbox } from "../../utils/checkbox-sync";
import { disabledControlStyle } from "../../utils/colors";
import type { SettingsTabContext } from "../SettingsModal.svelte";
import SettingsLinks from "./SettingsLinks.svelte";
import SettingsSection from "./SettingsSection.svelte";

// Keep `$props()` as a single proxy variable and read fields via `ctx.foo`.
// Capturing into a local and then destructuring (`let c = $props(); let { settings } = c`)
// would freeze the inner getters at mount (feedback_svelte_getter_destructuring).
let ctx: SettingsTabContext = $props();

const isTauri = isTauriRuntime();

// --- Display name ----------------------------------------------------------
const userNameState = createUserName();
let nameInput = $state(userNameState.userName);
let nameEl: HTMLInputElement | undefined = $state();

// Idle-sync: keep nameInput aligned with the underlying store when the user
// isn't actively editing.
$effect(() => {
  const currentUserName = userNameState.userName;
  if (nameInput !== currentUserName && document.activeElement !== nameEl) {
    nameInput = currentUserName;
  }
});

// --- Default folder for Open and Save As (#1023) ----------------------------
// The browser can't pick directories, so the input is the only way to set it
// there (and Save As ignores it anyway: browser Save As is a download).
function commitSaveDirectory(value: string | null) {
  // mergeAndClampSettings re-normalizes (trim → null), but coerce empty here
  // too so the optimistic UI state matches what gets persisted.
  const trimmed = value?.trim();
  ctx.onUpdate({ defaultSaveDirectory: trimmed ? trimmed : null });
}

function handleSaveDirSubmit(e: SubmitEvent) {
  e.preventDefault();
  const input = (e.target as HTMLFormElement).elements.namedItem(
    "default-save-dir",
  ) as HTMLInputElement | null;
  commitSaveDirectory(input?.value ?? null);
}

async function pickSaveFolder() {
  // Mirror SettingsClaudeCodeTab.pickFolder: split import vs open() try-blocks
  // and use fixed-string error toasts (Tauri IPC errors can carry paths).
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
      title: "Choose the default folder for Open and Save As",
    });
    if (typeof selected === "string") commitSaveDirectory(selected);
  } catch (err) {
    console.warn("[Settings] Folder picker open() failed:", err);
    ctx.notify("error", "Folder picker permission denied or IPC error");
  }
}

// --- Start at login (#1236) --------------------------------------------------
// Desktop-only: the npm CLI's `tandem start` is a foreground process with no OS
// registration to manage.
//
// State lives in the OS, not `tandem:settings` — see `createAutostart`. That is
// why nothing here touches `onUpdate` and why the schema version didn't move.
// Also deliberately NOT gated on `readOnly`: that flag exists because
// `onUpdate` no-ops against a forward-compat settings schema, which an OS login
// item has nothing to do with.
const autostart = createAutostart(() => ctx.open && isTauri);
const autostartStatus = $derived(autostart.status);
const autostartBlocked = $derived(autostartStatus !== null && !autostartStatus.trayAvailable);
const autostartDisabled = $derived(autostartBlocked || autostart.loading);

/**
 * `resyncCheckbox` because `checked={autostartStatus.enabled}` cannot repair
 * itself — see that helper for the mechanism.
 *
 * Unconditional, and NOT keyed on an error code, because several paths leave
 * `enabled` unchanged and they do not share a signal: `toggle()`'s `catch` sets
 * `error` without touching `status`; a `readback-mismatch` (the OS virtualized
 * the write away) reports the value it already had; and a failed
 * `manager.enable()`/`disable()` still reads back and returns the old value
 * with an `io-error`/`plugin-error` code *without* rejecting, so the `catch`
 * never sees it (`src-tauri/src/autostart.rs`, the write-error branch). In
 * every one of them the expression re-computes to what Svelte last wrote, the
 * DOM write is skipped, and the box sits where the USER put it over a setting
 * that never moved — with only an error line below to contradict it.
 *
 * Unlike the Cowork toggles, this needs no read-back gate: the status it
 * resyncs from is the one THIS call returned, not a separately-fetched value
 * whose fetch can fail unobserved.
 */
async function toggleAutostart(box: HTMLInputElement): Promise<void> {
  await autostart.toggle(box.checked);
  resyncCheckbox(box, autostart.status?.enabled ?? false);
}
</script>

<SettingsSection id="display-name">
  <input
    bind:this={nameEl}
    id="settings-modal-display-name"
    data-testid="settings-modal-display-name"
    type="text"
    aria-labelledby={sectionHeadingId("display-name")}
    aria-describedby="settings-display-name-hint"
    value={nameInput}
    oninput={(e) => {
      nameInput = (e.target as HTMLInputElement).value;
    }}
    onblur={() => userNameState.setUserName(nameInput)}
    onkeydown={(e) => {
      if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
      if (e.key === "Escape") {
        nameInput = userNameState.userName;
        (e.currentTarget as HTMLInputElement).blur();
      }
    }}
    maxlength={USER_NAME_MAX_LEN}
    style="width: 100%; padding: 8px 10px; font-size: 13px; color: var(--tandem-fg); background: var(--tandem-surface); border: 1px solid var(--tandem-border-strong); border-radius: var(--tandem-r-2);"
  />
  <div id="settings-display-name-hint" class="settings-hint general-hint">
    The name on your collaboration cursor. Comments you have already written stay as they are.
  </div>
</SettingsSection>

<SettingsSection id="default-folder" data-testid="settings-default-save-folder">
  <div id="settings-default-folder-hint" class="settings-hint" style="margin-bottom: var(--tandem-space-2);">
    {#if isTauri}
      Open and Save As start here. Leave blank to try Claude's working folder, then your home
      folder.
    {:else}
      In the desktop app, Open and Save As start here. Browser Save As downloads the file and
      ignores this folder.
    {/if}
  </div>
  <form
    onsubmit={handleSaveDirSubmit}
    style="display: flex; flex-wrap: wrap; gap: var(--tandem-space-1); align-items: center;"
  >
    <input
      type="text"
      name="default-save-dir"
      data-testid="settings-default-save-folder-input"
      value={ctx.settings.defaultSaveDirectory ?? ""}
      disabled={ctx.readOnly}
      onblur={(e) => commitSaveDirectory((e.currentTarget as HTMLInputElement).value)}
      placeholder={isTauri ? "(default: Claude's working folder, then home)" : "(not set)"}
      aria-labelledby={sectionHeadingId("default-folder")}
      aria-describedby="settings-default-folder-hint"
      style="flex: 1 1 12rem; min-width: 0; padding: 6px 8px; font-size: 11px; border: 1px solid var(--tandem-border); border-radius: var(--tandem-r-1); background: var(--tandem-surface); color: var(--tandem-fg); {disabledControlStyle(ctx.readOnly, 'auto')}"
    />
    {#if isTauri}
      <button
        type="button"
        data-testid="settings-default-save-folder-pick"
        disabled={ctx.readOnly}
        onclick={pickSaveFolder}
        style="padding: 6px 10px; font-size: 11px; white-space: nowrap; border: 1px solid var(--tandem-border); border-radius: var(--tandem-r-1); background: var(--tandem-surface); color: var(--tandem-fg); {disabledControlStyle(ctx.readOnly)}"
      >
        Choose…
      </button>
    {/if}
    <button
      type="button"
      data-testid="settings-default-save-folder-reset"
      onclick={() => commitSaveDirectory(null)}
      disabled={ctx.readOnly || !ctx.settings.defaultSaveDirectory}
      style={`padding: 6px 10px; font-size: 11px; white-space: nowrap; border: 1px solid var(--tandem-border); border-radius: var(--tandem-r-1); background: transparent; color: var(--tandem-fg-muted); ${disabledControlStyle(ctx.readOnly || !ctx.settings.defaultSaveDirectory)}`}
    >
      Reset
    </button>
  </form>
  <SettingsLinks lead="In AI Assistant:" to={["claude-folder"]} />
</SettingsSection>

{#if isTauri && (autostartStatus !== null || ctx.requestedSection === "startup")}
  <SettingsSection id="startup">
    {#if autostartStatus !== null}
      <label
        style="display: flex; align-items: flex-start; gap: var(--tandem-space-2); padding: var(--tandem-space-2) var(--tandem-space-3); border: 1px solid var(--tandem-border); border-radius: var(--tandem-r-3); background: var(--tandem-surface); {disabledControlStyle(
          autostartDisabled,
        )}"
      >
        <input
          type="checkbox"
          data-testid="network-autostart-toggle"
          aria-labelledby="settings-autostart-label"
          aria-describedby="settings-autostart-hint"
          checked={autostartStatus.enabled}
          disabled={autostartDisabled}
          onchange={(e) => void toggleAutostart(e.currentTarget)}
          style="accent-color: var(--tandem-accent); margin-top: 2px; flex-shrink: 0; {disabledControlStyle(
            autostartDisabled,
          )}"
        />
        <span style="flex: 1;">
          <span id="settings-autostart-label" style="font-size: 12px; color: var(--tandem-fg); display: block;">Start Tandem at login</span>
          <span id="settings-autostart-hint" class="settings-hint general-hint" style="display: block;">
            {#if autostartBlocked}
              Unavailable — Tandem couldn't create a tray icon on this system, so a hidden
              startup would leave no way to reach the app.
            {:else}
              Tandem starts in the tray. Your assistant waits until you open Tandem. The document
              server runs whenever Tandem is running.
            {/if}
          </span>
        </span>
      </label>
      {#if autostart.error}
        <div
          data-testid="network-autostart-error"
          class="settings-hint general-hint"
          style="color: var(--tandem-error-fg-strong);"
        >
          {autostart.error}
        </div>
      {/if}
    {:else}
      <!-- Only for someone sent here: ordinary browsing leaves the section out
           until the OS has answered. -->
      <div data-testid="network-autostart-unread" class="settings-hint" role="status">
        {autostart.loadFailed
          ? "Tandem couldn't read this computer's startup setting. Close and reopen Settings to try again."
          : "Checking this computer's startup setting…"}
      </div>
    {/if}
  </SettingsSection>
{/if}

<style>
  .general-hint {
    margin-top: var(--tandem-space-1);
  }
</style>
