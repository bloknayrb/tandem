<script lang="ts">
import { onDestroy, tick, untrack } from "svelte";
import { API_LAUNCHER_WORKING_DIRECTORY } from "../../../shared/api-paths";
import {
  LAUNCHER_ERROR_IN_PROGRESS,
  LAUNCHER_ERROR_INVALID_BODY,
  LAUNCHER_ERROR_NO_INTEGRATION,
  LAUNCHER_ERROR_NOT_AVAILABLE,
  LAUNCHER_ERROR_PATH_REJECTED,
  type WorkingDirectoryIgnored,
} from "../../../shared/launcher/contract";
import { fetchLauncherStatus } from "../../actions/launcher-requests.js";
import { isTauriRuntime } from "../../cowork/cowork-helpers";
import { sectionHeadingId } from "../../settings/destinations";
import type { SettingsTabContext } from "../../settings/ids";
import { settingsNav } from "../../settings/nav";
import { API_BASE } from "../../utils/fileUpload";
import LiveRegion from "../LiveRegion.svelte";
import "../warning-box.css";

/**
 * The folder Tandem's Claude starts in. It lives on the Claude Code entry in
 * integrations.json, not in `useTandemSettings`, and typing is saved only by
 * the Save button. So going to another page, or to the setup wizard, with an
 * unsaved path asks first. Closing Settings never does: it is never held up.
 */
interface Props {
  /** The folder on file when the page read it. */
  initial: string | null;
  notify: SettingsTabContext["notify"];
}

let { initial, notify }: Props = $props();

const nav = settingsNav();

/** What the server last confirmed. `null` is the home folder. */
let saved = $state(untrack(() => initial));
let draft = $state(untrack(() => initial ?? ""));
let saving = $state(false);
let error = $state<string | null>(null);
const dirty = $derived(draft.trim() !== (saved ?? "").trim());

/** The move the user asked for and has not been given yet. */
let waiting = $state<(() => void) | null>(null);
let field = $state<HTMLInputElement | undefined>(undefined);
let prompt = $state<HTMLElement | undefined>(undefined);
let keepButton = $state<HTMLButtonElement | undefined>(undefined);

let mounted = true;
onDestroy(() => {
  mounted = false;
});

onDestroy(
  nav?.guardLeaving((go) => {
    if (!dirty && !saving) return false;
    waiting = go;
    void tick().then(() => {
      prompt?.scrollIntoView({ block: "nearest", behavior: "instant" });
      keepButton?.focus({ preventScroll: true });
    });
    return true;
  }) ?? (() => {}),
);

function stay(): void {
  waiting = null;
  void tick().then(() => field?.focus());
}

function discard(): void {
  const go = waiting;
  waiting = null;
  draft = saved ?? "";
  go?.();
}

// The server's `message` is free text that may name the path, so each stable
// `code` maps to a fixed sentence and an unknown one to a general one.
function errorForCode(code: unknown): string {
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
      return SAVE_FAILED;
  }
}
const SAVE_FAILED = "Couldn't save the working folder.";

/** Resolves to the failure to show, or `null` once the folder is on file. */
async function post(folder: string | null): Promise<string | null> {
  try {
    const res = await fetch(`${API_BASE}${API_LAUNCHER_WORKING_DIRECTORY}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workingDirectory: folder }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { code?: string };
      return errorForCode(body.code);
    }
    const body = (await res.json()) as { workingDirectory?: string | null };
    if (mounted) {
      saved = body.workingDirectory ?? null;
      draft = saved ?? "";
    }
    return null;
  } catch (err) {
    // The raw message can hold paths and URLs, so it goes to the console only.
    console.warn("[Settings] Failed to save workingDirectory:", err);
    return SAVE_FAILED;
  }
}

async function persist(folder: string | null): Promise<void> {
  if (saving) return;
  saving = true;
  error = null;
  const failure = await post(folder);
  if (!mounted) {
    // Settings was closed first, so the page can't show it.
    if (failure !== null) notify("error", failure);
    return;
  }
  saving = false;
  error = failure;
  const go = waiting;
  waiting = null;
  if (failure !== null) {
    if (go) stay();
    return;
  }
  ignored = null;
  notify("info", "Working folder saved.");
  go?.();
}

function submit(e: SubmitEvent) {
  e.preventDefault();
  void persist(draft.trim() || null);
}

async function pickFolder() {
  if (saving) return;
  // Two try blocks, so a missing plugin and a refused dialog are told apart.
  // Fixed strings: Tauri's errors can hold absolute paths.
  let openFn: typeof import("@tauri-apps/plugin-dialog").open;
  try {
    ({ open: openFn } = await import("@tauri-apps/plugin-dialog"));
  } catch (err) {
    console.warn("[Settings] Folder picker import failed:", err);
    notify("error", "Folder picker plugin unavailable");
    return;
  }
  try {
    const selected = await openFn({
      directory: true,
      multiple: false,
      title: "Choose Claude's working folder",
    });
    if (typeof selected === "string") void persist(selected);
  } catch (err) {
    console.warn("[Settings] Folder picker open() failed:", err);
    notify("error", "Folder picker permission denied or IPC error");
  }
}

const nothingToReset = $derived(saved === null && !dirty);

/**
 * #1822 item 4a: the launcher home-confines the saved folder and falls back to
 * home when it cannot use it. `GET /api/launcher/status` says so about the LAST
 * spawn, so the warning shows only while the folder saved here IS the one that
 * spawn refused. A bare "the last spawn ignored it" flag brought the warning
 * back after a valid folder had been saved.
 */
let ignored = $state<WorkingDirectoryIgnored | null>(null);
/** Fixed strings per reason: never the path. */
const IGNORED_COPY: Record<WorkingDirectoryIgnored["reason"], string> = {
  "outside-home":
    "This folder is not inside your home directory, so Claude last launched in your home directory instead. Choose a folder inside home, or reset to default.",
  unresolvable:
    "Claude couldn't use this folder when it last launched (it may have been moved or deleted), so it started in your home directory instead. Choose another folder, or reset to default.",
};

/** Best effort: a failed read, an older server or a foreign body shows nothing. */
async function loadIgnored() {
  try {
    const status = await fetchLauncherStatus();
    if (!mounted || !status.ok) return;
    const raw = (status.value as { workingDirectoryIgnored?: unknown }).workingDirectoryIgnored as
      | Partial<WorkingDirectoryIgnored>
      | undefined;
    ignored =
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

if (untrack(() => initial) !== null) void loadIgnored();
</script>

<div data-testid="settings-modal-working-directory" class="folder">
  <div id="settings-claude-folder-hint" class="settings-hint">
    The folder Tandem's Claude starts in. Leave blank for your home folder. A change
    counts from its next start. To see the suggestions about this folder again, run Show working-folder reminders again in the command
    palette.
  </div>
  <!-- While a save is out, the field is read-only and the buttons only say they
       are unavailable: a disabled control would drop the focus it holds. -->
  <form onsubmit={submit} class="folder-row">
    <input
      bind:this={field}
      bind:value={draft}
      type="text"
      name="wd"
      aria-labelledby={sectionHeadingId("claude-folder")}
      aria-describedby="settings-claude-folder-hint"
      placeholder="(default: home)"
      readonly={saving}
      data-testid="settings-modal-working-directory-input"
      class="folder-input"
    />
    <button
      type="submit"
      aria-disabled={saving}
      data-testid="settings-modal-working-directory-save"
      class="settings-action">Save</button
    >
  </form>
  <div class="folder-row">
    {#if isTauriRuntime()}
      <button
        type="button"
        onclick={pickFolder}
        aria-disabled={saving}
        data-testid="settings-modal-working-directory-pick"
        class="settings-action">Choose folder…</button
      >
    {/if}
    <button
      type="button"
      onclick={() => {
        if (!nothingToReset) void persist(null);
      }}
      aria-disabled={saving || nothingToReset}
      data-testid="settings-modal-working-directory-reset"
      class="settings-action">Reset to default</button
    >
    {#if saving}
      <span class="settings-hint" aria-hidden="true">Saving…</span>
    {/if}
    <LiveRegion srOnly message={saving ? "Saving…" : ""} data-testid="settings-modal-working-directory-saving" />
  </div>
  {#if waiting}
    <div
      bind:this={prompt}
      role="group"
      aria-labelledby="settings-claude-folder-leave"
      class="tandem-warning-box folder-leave"
      data-testid="settings-modal-working-directory-leave"
    >
      <span id="settings-claude-folder-leave">
        {saving
          ? "The Claude working folder is still being saved. You'll move on when it's done."
          : "You changed the Claude working folder and haven't saved it."}
      </span>
      <div class="folder-row">
        <button
          bind:this={keepButton}
          type="button"
          onclick={stay}
          data-testid="settings-modal-working-directory-keep"
          class="settings-action">Keep editing</button
        >
        {#if !saving}
          <button
            type="button"
            onclick={discard}
            data-testid="settings-modal-working-directory-discard"
            class="settings-action">Discard and continue</button
          >
        {/if}
      </div>
    </div>
  {/if}
  {#if ignored !== null && saved !== null && ignored.workingDirectory === saved}
    <div
      role="status"
      class="tandem-warning-box folder-note"
      data-testid="settings-modal-working-directory-ignored"
    >
      {IGNORED_COPY[ignored.reason]}
    </div>
  {/if}
  {#if error}
    <div role="alert" class="settings-action-error">{error}</div>
  {/if}
</div>

<style>
  .folder {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
  }
  .folder-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--tandem-space-2);
  }
  .folder-input {
    flex: 1;
    min-width: 12em;
    font-size: 12px;
    padding: var(--tandem-space-2);
    border-radius: var(--tandem-r-2);
    border: 1px solid var(--tandem-border);
    background: var(--tandem-surface);
    color: var(--tandem-fg);
    font-family: var(--tandem-font-mono);
  }
  .folder-input:read-only {
    color: var(--tandem-fg-muted);
  }
  .folder-leave {
    /* Clear of the fade at the bottom of the page. */
    scroll-margin-bottom: var(--tandem-space-6);
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
  }
  .folder-note {
    font-size: 11px;
  }
</style>
