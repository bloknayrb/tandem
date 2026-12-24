<script lang="ts">
import { onMount } from "svelte";
import { API_UPLOAD } from "../../shared/api-paths.js";
import { CLIENT_EXTENSIONS } from "../../shared/constants.js";
import { scrollFade } from "../actions/scrollFade.svelte.js";
import { isTauriRuntime } from "../cowork/cowork-helpers";
import { pickNativeFilePath } from "../utils/browse-file.js";
import { API_BASE, readFileForUpload } from "../utils/fileUpload.js";
import { trapTab } from "../utils/focus-trap.js";
import {
  addRecentFile,
  clearRecentFiles,
  loadRecentFiles,
  openableRecentFiles,
  recentFilePaths,
  saveRecentFiles,
} from "../utils/recentFiles.js";
import { openServerPath } from "../utils/server-paths.js";
import {
  clearAllSessions,
  deleteSessionByPath,
  fetchSessions,
  type SessionMetadata,
} from "../utils/sessions.js";
import { parseTypedPath } from "../utils/typed-path.js";

interface Props {
  onClose: () => void;
}

const { onClose }: Props = $props();

let error = $state<string | null>(null);
let loading = $state(false);

// --- Open by typed path (#1895, browser build only) ---
const pathInputId = $props.id();
const errorId = `${pathInputId}-error`;
let typedPath = $state("");
let pathInputEl: HTMLInputElement | undefined = $state();
// `error` is one shared cell: upload, recent-file and session-reopen failures
// set it too. The path field's aria-invalid/aria-describedby key on this flag
// instead, so an unrelated failure never reads as "your path is invalid".
let pathErrored = $state(false);
let fileInputEl: HTMLInputElement | undefined = $state();
let dialogEl: HTMLDivElement | undefined = $state();
let recentFiles = $state<string[]>(recentFilePaths(openableRecentFiles(loadRecentFiles())));

// --- Saved sessions (#103) ---
let sessions = $state<SessionMetadata[]>([]);
let sessionsExpanded = $state(false);
let sessionsLoading = $state(false);
// Tracks whether a load has succeeded at least once, so collapse/expand (or
// clearing to an empty list) doesn't re-fetch. Distinct from `sessions.length`,
// which is 0 both before the first load AND when there are genuinely none.
let sessionsLoaded = $state(false);
let sessionsError = $state<string | null>(null);

// #1773: deleting a saved session is irreversible — it discards the persisted
// Y.Doc state, the sourceFileMtime and the annotations the row advertises — so
// both delete affordances arm first and act on a second, explicit click. Two
// separate cells, never one shared flag: the BulkActions lesson (SidePanel.svelte
// "a third value on one flag renders the wrong row's wording against the wrong
// action"). `pendingDeletePath` also means at most one row is ever armed.
let pendingDeletePath = $state<string | null>(null);
let clearAllArmed = $state(false);

// #1773 review — the confirmed request is unbounded (neither sessions.ts helper
// has a timeout), so "armed" has to survive the await. Disarming FIRST unmounted
// the focused confirm button for the whole round trip, dropping focus to <body>
// (the exact state the focus block below exists to prevent) AND returning the row
// to its idle ×, so a user who thought the click missed could fire a second
// DELETE. Every arm/disarm/confirm handler is gated on this, and the confirm
// buttons carry `aria-disabled` rather than `disabled` — disabling the focused
// node blurs it, which is the bug again.
let actionInFlight = $state(false);

// Every arm/disarm swaps the button that currently has focus out of the DOM, so
// without focus management the browser drops focus to <body> — which is OUTSIDE
// the role="dialog" div that owns the Escape handler. The armed confirm would
// then be uncancellable by keyboard and Escape would stop closing the dialog,
// in exactly the state this two-step confirm creates. The dialog is not
// focus-trapped (#1778), so Tab from <body> can walk into browser chrome.
//
// Attachments, not `bind:this` + $effect: each node gets its OWN callback, so
// there is no shared bound ref for another row's teardown to null out — the
// hazard SidePanel.svelte:193-198 documents for keyed {#each} rows.
let sessionsToggleEl: HTMLButtonElement | undefined = $state();

/** Focus a node the moment it mounts. Only used where mounting IS the arm. */
function focusOnMount(node: HTMLElement) {
  node.focus();
}

// Disarming has to be gated on intent: the rest-state buttons also mount when
// the list first renders, and focusing one there would steal focus from the
// autofocused Browse button. A plain `let` on purpose — this is read inside an
// attachment, and a $state cell read-and-written in the same reaction is the
// self-invalidating shape.
let refocusOnDisarm: string | null = null;

// Row keys are file paths, so Clear all needs one that cannot collide with a
// real one. NUL is not legal in a path on any platform Tandem runs on.
const CLEAR_ALL_FOCUS_KEY = "\0clear-all";

/** Focus this node only if it is the arm button whose confirm was just cancelled. */
function focusIfDisarmed(key: string) {
  return (node: HTMLElement) => {
    if (refocusOnDisarm !== key) return;
    refocusOnDisarm = null;
    node.focus();
  };
}

/**
 * Park focus on the sessions toggle after a SUCCEEDED action — the row (or the
 * whole list) has unmounted, so there is no node to return to. Never called on
 * failure: the row is still there, and moving focus up past a sessions-error
 * box announces nothing about the failure (#1773 review).
 */
function parkFocusAfterConfirm() {
  sessionsToggleEl?.focus();
}

// Both confirms render the same destructive/cancel button pair, so the recipe
// lives once here and is interpolated — the `smallBtnBase` shape from
// BulkActions.svelte, which is also the component this confirm mirrors. A
// shared CSS class cannot cross the component boundary (Svelte scopes styles),
// and this file styles inline everywhere else.
const confirmBtnBase =
  "border: none; font-size: 11px; cursor: pointer; padding: 2px 8px; border-radius: var(--tandem-r-1); line-height: 1.4;";
const destructiveBtnStyle = `${confirmBtnBase} background: var(--tandem-error-bg); color: var(--tandem-error-fg-strong); font-weight: 600;`;
const cancelBtnStyle = `${confirmBtnBase} background: none; color: var(--tandem-fg-subtle);`;

async function loadSessions() {
  sessionsLoading = true;
  sessionsError = null;
  const result = await fetchSessions();
  if (result.ok) {
    sessions = result.data;
    sessionsLoaded = true;
  } else {
    sessionsError = result.error;
  }
  sessionsLoading = false;
}

function toggleSessions() {
  sessionsExpanded = !sessionsExpanded;
  // Collapsing disarms, so re-expanding never re-mounts into a confirm state.
  pendingDeletePath = null;
  clearAllArmed = false;
  if (sessionsExpanded && !sessionsLoaded && !sessionsLoading) {
    void loadSessions();
  }
}

/** @returns whether the delete succeeded — the caller branches focus on it. */
async function deleteSession(filePath: string): Promise<boolean> {
  sessionsError = null;
  const result = await deleteSessionByPath(filePath);
  if (result.ok) {
    sessions = sessions.filter((s) => s.filePath !== filePath);
  } else {
    sessionsError = result.error;
  }
  return result.ok;
}

/** @returns whether the clear succeeded — the caller branches focus on it. */
async function clearSessions(): Promise<boolean> {
  sessionsError = null;
  const result = await clearAllSessions();
  if (result.ok) {
    sessions = [];
  } else {
    sessionsError = result.error;
  }
  return result.ok;
}

function formatRelativeTime(ms: number): string {
  if (!ms) return "unknown";
  const diff = Date.now() - ms;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

const extensionList = Array.from(CLIENT_EXTENSIONS).sort();
const acceptAttr = extensionList.join(",");

function pushRecent(path: string) {
  const updated = addRecentFile(loadRecentFiles(), path);
  saveRecentFiles(updated);
  recentFiles = recentFilePaths(openableRecentFiles(updated));
}

function handleClearRecent() {
  clearRecentFiles();
  recentFiles = [];
}

async function openByPath(pathToOpen: string) {
  if (loading) return;
  error = null;
  pathErrored = false;
  loading = true;
  try {
    const result = await openServerPath(pathToOpen);
    if (!result.ok) {
      error = result.error;
      return;
    }
    pushRecent(pathToOpen);
    onClose();
  } finally {
    loading = false;
  }
}

/**
 * Submit the typed path (#1895). The early `loading` return is not redundant
 * with the one in `openByPath`: without it, a relative-path submit during an
 * in-flight open would overwrite that open's `error` with the parse message.
 */
async function submitTypedPath() {
  if (loading) return;
  const parsed = parseTypedPath(typedPath);
  if (!parsed.ok) {
    error = parsed.error;
    pathErrored = true;
    return;
  }
  await openByPath(parsed.path);
  if (error !== null) {
    pathErrored = true;
    // A typo is the common failure here, so hand focus straight back to the
    // field (a click on Open left it on the button).
    pathInputEl?.focus();
  }
}

/** Editing the path after a failure retires that failure's message. */
function handlePathInput() {
  if (!pathErrored) return;
  pathErrored = false;
  error = null;
}

async function browseNative() {
  if (loading) return;
  try {
    const selected = await pickNativeFilePath();
    if (selected) await openByPath(selected);
  } catch (err) {
    error = `File picker unavailable: ${err instanceof Error ? err.message : err}`;
  }
}

async function uploadFile(file: File) {
  if (loading) return;
  error = null;
  pathErrored = false;
  loading = true;
  try {
    const content = await readFileForUpload(file);
    const res = await fetch(`${API_BASE}${API_UPLOAD}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: file.name, content }),
    });
    const data = await res.json();
    if (!res.ok) {
      error = data.message ?? "Failed to open file";
      return;
    }
    onClose();
  } catch (err) {
    console.error("FileOpenDialog: upload failed", err);
    if (err instanceof SyntaxError) {
      error = "Server returned an unexpected response";
    } else if (err instanceof TypeError) {
      error = "Unexpected response format";
    } else {
      error = "Cannot reach server. Is it running?";
    }
  } finally {
    loading = false;
  }
}

function handleFileSelect(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) uploadFile(file);
}

// Tab focus trap (#1778). `aria-modal="true"` promises assistive tech that
// everything outside is inert, and without this real focus walked the app
// behind the scrim on the first Tab.
//
// Window-level rather than an element `onkeydown`, because `trapTab`'s
// recover-focus branch is the half that matters: a click on the dialog's own
// padding leaves `document.activeElement` on `<body>`, and an element handler
// never fires again once focus is outside.
//
// The owner bail is required, not decorative. `trapTab`'s recover branch fires
// whenever focus is outside ITS container — including inside another open
// dialog — with no `defaultPrevented` check, so two live traps ping-pong within
// one keydown. A bare `if (e.defaultPrevented) return;` is NOT a substitute:
// `trapTab` preventDefaults only on the wrap and recover branches, so ordinary
// mid-dialog Tabs would still reach both handlers.
$effect(() => {
  const handler = (e: KeyboardEvent) => {
    const owner = (document.activeElement as Element | null)?.closest('[aria-modal="true"]');
    if (owner && owner !== dialogEl && !dialogEl?.contains(owner)) return;
    trapTab(e, dialogEl ?? null);
  };
  window.addEventListener("keydown", handler);
  return () => window.removeEventListener("keydown", handler);
});

// Focus and Escape, owned for the dialog's whole lifetime (App mounts it only
// while open, so mount/unmount IS open/close).
//
// Focus moves in on mount. The Browse button's `autofocus` alone was not
// enough: Svelte applies it only when focus is on <body>, so opened from the
// editor or over Settings (Ctrl+O is gated on neither) focus stayed behind the
// scrim. It goes back to where it came from on close, if that is still there.
//
// Escape is a window CAPTURE listener that stops propagation, as in HelpModal
// and CommandPalette, rather than an element `onkeydown`: an element handler
// never fires while focus is outside the dialog, and a bubbling one lets the
// same press reach Settings' document listener after Svelte's flush has
// already removed this dialog — so one press closed both (see escape-owner.ts
// for the rule a layer over Settings must follow). This dialog is the top
// layer whenever it is open: it renders after Settings and Help in App.svelte,
// and the command palette's opener refuses to stack over it.
onMount(() => {
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dialog = dialogEl;
  if (dialog && !dialog.contains(document.activeElement)) {
    const browse = dialog.querySelector<HTMLElement>("[data-testid='file-open-browse']");
    (browse ?? dialog).focus();
  }
  const onEscape = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  };
  window.addEventListener("keydown", onEscape, { capture: true });
  return () => {
    window.removeEventListener("keydown", onEscape, { capture: true });
    const active = document.activeElement;
    const focusLeftWithUs = !active || active === document.body || !!dialog?.contains(active);
    if (focusLeftWithUs && opener?.isConnected && opener !== document.body) opener.focus();
  };
});

function handleBrowse() {
  if (isTauriRuntime()) {
    void browseNative();
  } else {
    fileInputEl?.click();
  }
}
</script>

<!-- The backdrop click is the pointer dismiss; its keyboard counterpart is the
     window-capture Escape listener in onMount, which works wherever focus is
     (an element `onkeydown` here would not). -->
<!-- svelte-ignore a11y_click_events_have_key_events -->
<div
  bind:this={dialogEl}
  role="dialog"
  aria-modal="true"
  aria-label="Open File"
  tabindex={-1}
  style="position: fixed; inset: 0; z-index: var(--tandem-z-above-titlebar); display: flex; align-items: flex-start; justify-content: center; padding-top: 80px; background: color-mix(in srgb, var(--tandem-bg) 70%, transparent);"
  onclick={(e) => {
    if (e.target === e.currentTarget) onClose();
  }}
>
  <div
    style="background: var(--tandem-surface); border: 1px solid var(--tandem-border); border-radius: var(--tandem-r-5); box-shadow: var(--tandem-shadow-3); width: 440px; padding: 20px;"
    data-testid="file-open-dialog"
  >
    <div style="display: flex; justify-content: space-between; margin-bottom: 16px;">
      <h3 style="margin: 0; font-size: 15px; font-weight: 600; color: var(--tandem-fg);">
        Open File
      </h3>
      <button
        class="modal-close"
        onclick={onClose}
        aria-label="Close"
      >
        ×
      </button>
    </div>

    <!-- svelte-ignore a11y_autofocus -->
    <button
      autofocus
      onclick={handleBrowse}
      disabled={loading}
      type="button"
      style={`width: 100%; padding: 12px; font-size: 14px; font-weight: 500; border: none; border-radius: var(--tandem-r-2); cursor: ${loading ? "wait" : "pointer"}; background: ${loading ? "var(--tandem-fg-subtle)" : "var(--tandem-accent)"}; color: var(--tandem-accent-fg);`}
      data-testid="file-open-browse"
    >
      {loading ? "Opening…" : "Browse…"}
    </button>
    {#if !isTauriRuntime()}
      <input
        bind:this={fileInputEl}
        type="file"
        accept={acceptAttr}
        onchange={handleFileSelect}
        style="display: none;"
      />
      <!-- #1895: the browser build has no native picker, and Browse uploads a
           read-only copy; this opens the real file on disk via /api/open.
           Open is disabled only while the field is empty, never while
           loading: disabling the focused node blurs it to <body> (the #1773
           note above). The `loading` guards in submitTypedPath and openByPath
           block re-entry instead. -->
      <form
        onsubmit={(e) => {
          e.preventDefault();
          void submitTypedPath();
        }}
        style="margin-top: 12px; display: flex; flex-direction: column; gap: 6px;"
      >
        <label for={pathInputId} style="font-size: 11px; color: var(--tandem-fg-subtle);">
          …or open a file on this computer by its full path
        </label>
        <div style="display: flex; gap: 6px;">
          <input
            id={pathInputId}
            bind:this={pathInputEl}
            class="path-input"
            type="text"
            bind:value={typedPath}
            oninput={handlePathInput}
            placeholder="/path/to/notes.md"
            autocomplete="off"
            spellcheck="false"
            aria-invalid={pathErrored ? "true" : undefined}
            aria-describedby={pathErrored && error ? errorId : undefined}
            data-testid="file-open-path-input"
          />
          <button
            type="submit"
            class="path-submit"
            disabled={typedPath.trim() === ""}
            aria-disabled={loading ? "true" : undefined}
            data-testid="file-open-path-submit"
          >
            Open
          </button>
        </div>
      </form>
    {/if}

    {#if isTauriRuntime()}
      <p
        style="margin: 8px 0 0; font-size: 11px; color: var(--tandem-fg-subtle); text-align: center;"
      >
        …or drop a file anywhere in the window
      </p>
    {/if}

    <!-- Directly under the open affordances, not at the foot of the dialog:
         with sessions expanded the foot can sit well below the path field,
         and a typo'd path must be seen as well as announced (#1895). -->
    {#if error}
      <div
        id={errorId}
        role="alert"
        style="margin-top: 10px; padding: 8px 10px; font-size: 12px; color: var(--tandem-error-fg-strong); background: var(--tandem-error-bg); border-radius: var(--tandem-r-2); border: 1px solid var(--tandem-error-border);"
        data-testid="file-open-error"
      >
        {error}
      </div>
    {/if}

    {#if recentFiles.length > 0}
      <div data-testid="recent-files-list" style="margin-top: 16px;">
        <div
          style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;"
        >
          <span
            style="font-size: 11px; color: var(--tandem-fg-subtle); text-transform: uppercase; letter-spacing: 0.05em;"
          >
            Recent
          </span>
          <button
            data-testid="clear-recent-files"
            onclick={handleClearRecent}
            type="button"
            style="background: none; border: none; color: var(--tandem-fg-subtle); font-size: 11px; cursor: pointer; padding: 0; text-decoration: underline;"
          >
            Clear all
          </button>
        </div>
        <div
          class="tandem-scroll-fade-y"
          use:scrollFade={"y"}
          style="max-height: 180px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px;"
        >
          {#each recentFiles as p, i (p)}
            {@const parts = p.split(/[/\\]/)}
            {@const filename = parts.at(-1) ?? p}
            {@const dir = parts.slice(0, -1).join("/") || "/"}
            <button
              type="button"
              data-testid={`recent-file-${i}`}
              onclick={() => openByPath(p)}
              style="background: none; border: none; padding: 6px 8px; border-radius: var(--tandem-r-2); cursor: pointer; text-align: left; display: flex; flex-direction: column; gap: 1px;"
              onmouseenter={(e) => {
                (e.currentTarget as HTMLButtonElement).style.background =
                  "var(--tandem-surface-muted)";
              }}
              onmouseleave={(e) => {
                (e.currentTarget as HTMLButtonElement).style.background = "transparent";
              }}
            >
              <span style="font-size: 13px; color: var(--tandem-fg);">{filename}</span>
              <span
                style="font-size: 11px; color: var(--tandem-fg-subtle); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 380px;"
              >
                {dir}
              </span>
            </button>
          {/each}
        </div>
      </div>
    {/if}

    <!-- Saved sessions (#103): list persisted sessions with reopen / delete / clear-all -->
    <div data-testid="sessions-section" style="margin-top: 16px;">
      <button
        type="button"
        data-testid="sessions-toggle"
        bind:this={sessionsToggleEl}
        onclick={toggleSessions}
        aria-expanded={sessionsExpanded}
        style="width: 100%; background: none; border: none; padding: 0; cursor: pointer; display: flex; justify-content: space-between; align-items: center; color: var(--tandem-fg-subtle);"
      >
        <span style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em;">
          Saved sessions
        </span>
        <span style="font-size: 11px;">{sessionsExpanded ? "▾" : "▸"}</span>
      </button>

      {#if sessionsExpanded}
        {#if sessionsLoading}
          <p
            data-testid="sessions-loading"
            style="margin: 8px 0 0; font-size: 12px; color: var(--tandem-fg-subtle);"
          >
            Loading…
          </p>
        {:else if sessions.length === 0}
          <p
            data-testid="sessions-empty"
            style="margin: 8px 0 0; font-size: 12px; color: var(--tandem-fg-subtle);"
          >
            No saved sessions.
          </p>
        {:else}
          <div
            style="display: flex; justify-content: flex-end; align-items: center; gap: 6px; margin: 6px 0;"
          >
            {#if clearAllArmed}
              <!-- #1773: Clear all keeps its OWN confirm rather than sharing the
                   row-level flag — one flag carrying a third value renders the
                   wrong wording against the wrong action. -->
              <span style="font-size: 11px; color: var(--tandem-fg);">
                Clear all {sessions.length} saved session{sessions.length === 1 ? "" : "s"}?
              </span>
              <!-- aria-label, not the bare text: focusOnMount moves focus here the
                   instant the arm button ("Clear all…") is activated, and an
                   unlabelled confirm announces as "Clear all, button" — near
                   enough identical to what was just pressed that a second Enter
                   reads as a retry and irreversibly destroys every session. The
                   question lives in a sibling <span> a screen reader never
                   reaches on focus, so the count goes in the name (#1773). -->
              <button
                type="button"
                data-testid="sessions-clear-all-confirm"
                {@attach focusOnMount}
                aria-disabled={actionInFlight}
                aria-label={`Confirm clearing all ${sessions.length} saved session${
                  sessions.length === 1 ? "" : "s"
                }`}
                onclick={async () => {
                  if (actionInFlight) return;
                  actionInFlight = true;
                  const ok = await clearSessions();
                  actionInFlight = false;
                  clearAllArmed = false;
                  if (ok) parkFocusAfterConfirm();
                  else refocusOnDisarm = CLEAR_ALL_FOCUS_KEY;
                }}
                style={destructiveBtnStyle}
              >
                Clear all
              </button>
              <button
                type="button"
                data-testid="sessions-clear-all-cancel"
                aria-label="Cancel clearing all saved sessions"
                onclick={() => {
                  if (actionInFlight) return;
                  clearAllArmed = false;
                  refocusOnDisarm = CLEAR_ALL_FOCUS_KEY;
                }}
                style={cancelBtnStyle}
              >
                Cancel
              </button>
            {:else}
              <button
                data-testid="sessions-clear-all"
                {@attach focusIfDisarmed(CLEAR_ALL_FOCUS_KEY)}
                onclick={() => {
                  if (actionInFlight) return;
                  clearAllArmed = true;
                  pendingDeletePath = null;
                }}
                type="button"
                style="background: none; border: none; color: var(--tandem-fg-subtle); font-size: 11px; cursor: pointer; padding: 0; text-decoration: underline;"
              >
                Clear all…
              </button>
            {/if}
          </div>
          <div
            class="tandem-scroll-fade-y"
            use:scrollFade={"y"}
            style="max-height: 200px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px;"
          >
            {#each sessions as session (session.filePath)}
              {@const parts = session.filePath.split(/[/\\]/)}
              {@const filename = parts.at(-1) ?? session.filePath}
              {@const dir = parts.slice(0, -1).join("/") || "/"}
              <div
                data-testid="session-row"
                style="display: flex; align-items: center; gap: 6px; padding: 6px 8px; border-radius: var(--tandem-r-2);"
              >
                <button
                  type="button"
                  data-testid="session-reopen"
                  onclick={() => openByPath(session.filePath)}
                  title={session.filePath}
                  style="flex: 1; min-width: 0; background: none; border: none; padding: 0; cursor: pointer; text-align: left; display: flex; flex-direction: column; gap: 1px;"
                >
                  <span style="font-size: 13px; color: var(--tandem-fg);">{filename}</span>
                  <span
                    style="font-size: 11px; color: var(--tandem-fg-subtle); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;"
                  >
                    {dir}
                  </span>
                  <span style="font-size: 11px; color: var(--tandem-fg-subtle);">
                    {formatRelativeTime(session.lastAccessed)} · {session.annotationCount} annotation{session.annotationCount ===
                    1
                      ? ""
                      : "s"}
                  </span>
                </button>
                {#if pendingDeletePath === session.filePath}
                  <!-- #1773: the row's × swaps whole for this confirm pair, the
                       BulkActions shape. Focus moves by ATTACHMENT rather than a
                       bind:this + $effect: the rows live in a keyed {#each}, so
                       one shared bound ref would be nulled by the other row's
                       teardown. No aria-expanded either — the arm button leaves
                       the DOM at the moment it would go true. -->
                  <button
                    type="button"
                    data-testid="session-delete-confirm"
                    {@attach focusOnMount}
                    aria-disabled={actionInFlight}
                    onclick={async () => {
                      if (actionInFlight) return;
                      actionInFlight = true;
                      const ok = await deleteSession(session.filePath);
                      actionInFlight = false;
                      pendingDeletePath = null;
                      // On failure the row survives, so hand focus back to its ×
                      // rather than parking above the error box.
                      if (ok) parkFocusAfterConfirm();
                      else refocusOnDisarm = session.filePath;
                    }}
                    aria-label={`Confirm delete session for ${filename}`}
                    style={destructiveBtnStyle}
                  >
                    Delete
                  </button>
                  <button
                    type="button"
                    data-testid="session-delete-cancel"
                    onclick={() => {
                      if (actionInFlight) return;
                      pendingDeletePath = null;
                      refocusOnDisarm = session.filePath;
                    }}
                    aria-label={`Cancel deleting session for ${filename}`}
                    style={cancelBtnStyle}
                  >
                    Cancel
                  </button>
                {:else}
                  <button
                    type="button"
                    data-testid="session-delete"
                    {@attach focusIfDisarmed(session.filePath)}
                    onclick={() => {
                      if (actionInFlight) return;
                      pendingDeletePath = session.filePath;
                      clearAllArmed = false;
                    }}
                    aria-label={`Delete session for ${filename}…`}
                    style="background: none; border: none; color: var(--tandem-fg-subtle); font-size: 14px; cursor: pointer; padding: 4px; line-height: 1;"
                  >
                    ×
                  </button>
                {/if}
              </div>
            {/each}
          </div>
        {/if}

        {#if sessionsError}
          <!-- role="alert": a failed delete or clear leaves the list looking
               untouched, so without a live region the only signal that anything
               went wrong is visual (#1773 review). -->
          <div
            role="alert"
            data-testid="sessions-error"
            style="margin-top: 8px; padding: 8px 10px; font-size: 12px; color: var(--tandem-error-fg-strong); background: var(--tandem-error-bg); border-radius: var(--tandem-r-2); border: 1px solid var(--tandem-error-border);"
          >
            {sessionsError}
          </div>
        {/if}
      {/if}
    </div>
  </div>
</div>

<style>
  /* Close button — mirrors SettingsTopBar.svelte's `.settings-modal-close` recipe
     so the modal family reads as one. Inline style cannot express :hover /
     :focus-visible. */
  .modal-close {
    background: none;
    border: 1px solid transparent;
    cursor: pointer;
    color: var(--tandem-fg-subtle);
    font-size: 18px;
    line-height: 1;
    width: 28px;
    height: 28px;
    display: grid;
    place-items: center;
    padding: 0;
    border-radius: var(--tandem-r-2);
  }
  .modal-close:hover,
  .modal-close:focus-visible {
    color: var(--tandem-fg);
    background: var(--tandem-surface-sunk);
    outline: none;
  }

  /* Typed-path field (#1895). In the class rather than inline so the :hover,
     :disabled and :focus-visible states can override it. */
  .path-input {
    flex: 1;
    min-width: 0;
    padding: 6px 8px;
    font-family: var(--tandem-font-mono);
    font-size: 12px;
    color: var(--tandem-fg);
    background: var(--tandem-surface-muted);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-2);
  }
  .path-input:focus-visible {
    outline: none;
    border-color: var(--tandem-accent-border);
    box-shadow: 0 0 0 1px var(--tandem-accent-border);
  }
  .path-submit {
    padding: 6px 12px;
    font-size: 12px;
    font-weight: 500;
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-2);
    background: var(--tandem-surface);
    color: var(--tandem-fg);
    cursor: pointer;
  }
  .path-submit:hover:not(:disabled) {
    background: var(--tandem-surface-sunk);
  }
  .path-submit:disabled {
    cursor: default;
    color: var(--tandem-fg-subtle);
  }
  .path-submit[aria-disabled="true"] {
    cursor: wait;
  }
  .path-submit:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }
</style>
