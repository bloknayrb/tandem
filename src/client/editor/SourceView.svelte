<script lang="ts">
import { untrack } from "svelte";
import type * as Y from "yjs";
import { API_DOCUMENT_RAW, API_DOCUMENT_RELOAD } from "../../shared/api-paths.js";
import { Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import LiveRegion from "../components/LiveRegion.svelte";
import { API_BASE } from "../utils/fileUpload.js";

interface Props {
  documentId: string;
  ydoc: Y.Doc;
  /**
   * In-progress source text carried over from a previous mount of this same
   * document (e.g. the user switched tabs away and back). When present it
   * overrides the freshly-fetched disk content so edits aren't lost (#1021
   * review). `undefined` → start from the disk content.
   */
  initialDraft?: string;
  /**
   * Report the current draft + dirty state up to App so it can (a) preserve the
   * text across a tab switch that unmounts this component, and (b) warn on tab
   * close / app quit. Event-driven (textarea input + commit) — deliberately NOT
   * a reactive `$effect` reading this prop, which would re-fire on every parent
   * re-render and loop.
   */
  onDraftChange: (documentId: string, text: string, dirty: boolean) => void;
  /** Save the committed Y.Doc using the active target's persistence policy. */
  onSave: (documentId: string, intent: "save" | "save-as", ydoc: Y.Doc) => Promise<boolean>;
  /** Publish commit-aware commands to the App-level shortcut dispatcher. */
  onCommandsChange: (documentId: string, commands: SourceViewCommands | null) => void;
  /** Return to the WYSIWYG editor. */
  onExit: (documentId: string) => void;
  /**
   * #1738: `settings.sourceViewLineWrap`. When true the textarea wraps long
   * lines (`pre-wrap`) instead of scrolling horizontally (`pre`).
   */
  lineWrap?: boolean;
}

interface SourceViewCommands {
  documentId: string;
  save(intent: "save" | "save-as"): Promise<boolean>;
  exit(): Promise<void>;
}

const {
  documentId,
  ydoc,
  initialDraft,
  onDraftChange,
  onSave,
  onCommandsChange,
  onExit,
  lineWrap = false,
}: Props = $props();

// Capture the draft ONCE at mount (untrack makes the non-reactive read
// explicit). The component is keyed on documentId by the parent, so this is the
// correct tab's draft; not reading the prop inside the fetch $effect keeps that
// effect from re-running on every keystroke — App updates `sourceDrafts` on
// input, which would otherwise change the `initialDraft` prop and retrigger a
// fetch that clobbers the live text.
const sourceDocumentId = untrack(() => documentId);
const draftAtMount = untrack(() => initialDraft);

/** The source the edits started from. `null`: not known yet, or it could not be loaded. */
let originalMarkdown = $state<string | null>(null);
// Holds a carried draft from the start: it can be applied without the source it
// began from, so a load that is slow or fails never strands or discards it.
let currentMarkdown = $state(draftAtMount ?? "");
let loading = $state(true);
/** The source never arrived and there is no draft: the box is not the document. */
let nothingToEdit = $state(false);
let saving = $state(false);
let lockedMarkdown: string | null = null;
let committing: Promise<boolean> | null = null;
let errorMessage = $state<string | null>(null);

// Commands are published as soon as the component mounts, while the raw source
// request may still be in flight. Saving awaits this single-settlement boundary
// so an inactive source tab cannot turn an early native-menu action into a no-op.
let settleInitialization!: (ready: boolean) => void;
let initializationSettled = false;
const initialization = new Promise<boolean>((resolve) => {
  settleInitialization = (ready) => {
    if (initializationSettled) return;
    initializationSettled = true;
    resolve(ready);
  };
});
let saveCommandInFlight = false;

const dirty = $derived(
  originalMarkdown === null ? draftAtMount !== undefined : currentMarkdown !== originalMarkdown,
);

// Mirror the annotation-map size into reactive $state via a Y.Map observer.
// A plain `$derived(ydoc.getMap(...).size)` would NOT update — Yjs mutations
// don't notify Svelte's reactivity graph — leaving the annotation warning
// stale if Claude adds/removes annotations while source view is open.
let annotationCount = $state(0);
$effect(() => {
  const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
  const update = (): void => {
    annotationCount = map.size;
  };
  update();
  map.observe(update);
  return () => map.unobserve(update);
});

/**
 * One source of truth for the annotation warning (they are kept and follow
 * their text; one whose text is changed or deleted is detached — #2219,
 * #2269), so the visible strip and the sr-only announcer below it can never
 * drift apart (#1431). Empty string when there is nothing to say — the
 * announcer stays mounted and silent.
 */
const annotationWarning = $derived(
  annotationCount === 0
    ? ""
    : annotationCount === 1
      ? "This document's 1 annotation stays with its text. If you change or delete the text it covers, it is detached."
      : `This document's ${annotationCount} annotations stay with their text. Any whose text you change or delete are detached.`,
);

// Fetch the literal markdown source on mount / when the target doc changes.
$effect(() => {
  const id = sourceDocumentId;
  let cancelled = false;
  let loaded = false;
  loading = true;
  errorMessage = null;
  (async () => {
    try {
      const res = await askServer(`${API_DOCUMENT_RAW}?documentId=${encodeURIComponent(id)}`);
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(body.message ?? res.statusText);
      }
      const json = (await res.json()) as { markdown?: string };
      if (cancelled) return;
      loaded = true;
      // The carried draft was applied meanwhile: this answer is out of date.
      if (originalMarkdown !== null) return;
      originalMarkdown = json.markdown ?? "";
      // Restore an in-progress draft (tab-switch round-trip) over the disk
      // content; otherwise start from disk. Uses the mount-captured value so
      // this effect never re-runs when App rewrites the live draft.
      currentMarkdown = draftAtMount ?? originalMarkdown;
    } catch (err) {
      // The carried draft was applied meanwhile, so the view needs no source.
      if (cancelled || originalMarkdown !== null) return;
      errorMessage = (err instanceof Error && err.message) || "Failed to load markdown source.";
      nothingToEdit = draftAtMount === undefined;
    } finally {
      if (!cancelled) loading = false;
      settleInitialization(!cancelled && loaded);
    }
  })();
  return () => {
    cancelled = true;
    settleInitialization(false);
  };
});

/** `fetch`, saying in words that nothing answered: its own error text is "Failed to fetch". */
async function askServer(path: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(`${API_BASE}${path}`, init);
  } catch {
    throw new Error("Tandem's server isn't answering.");
  }
}

/**
 * Persist the edited markdown back into the Y.Doc (replaces content, clears
 * annotations). Returns true on success. On failure, surfaces an inline error
 * and keeps the user in source view with their edits intact.
 */
function commit(): Promise<boolean> {
  committing = sendMarkdown();
  return committing;
}

async function sendMarkdown(): Promise<boolean> {
  const targetDocumentId = sourceDocumentId;
  const submittedMarkdown = currentMarkdown;
  lockedMarkdown = submittedMarkdown;
  saving = true;
  errorMessage = null;
  try {
    const res = await askServer(API_DOCUMENT_RELOAD, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentId: targetDocumentId, markdown: submittedMarkdown }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      throw new Error(body.message ?? res.statusText);
    }
    originalMarkdown = submittedMarkdown;
    // The source request may have failed while this one was under way.
    errorMessage = null;
    // Preserve any keystroke that landed while the request was in flight.
    onDraftChange(targetDocumentId, currentMarkdown, currentMarkdown !== submittedMarkdown);
    return true;
  } catch (err) {
    errorMessage = (err instanceof Error && err.message) || "Failed to apply markdown changes.";
    return false;
  } finally {
    saving = false;
    lockedMarkdown = null;
  }
}

/** Report a textarea edit up to App for cross-switch preservation + close/quit warning. */
function handleInput(e: Event): void {
  const target = e.target as HTMLTextAreaElement;
  if (saving) {
    // `readonly` blocks real user edits without blurring the textarea. Keep a
    // defensive event guard as well so synthetic/accessibility input cannot
    // mutate the bound draft while the submitted snapshot is in flight.
    const locked = lockedMarkdown ?? currentMarkdown;
    currentMarkdown = locked;
    target.value = locked;
    return;
  }
  const value = target.value;
  onDraftChange(sourceDocumentId, value, value !== originalMarkdown);
}

async function handleExit(): Promise<void> {
  // A save may be applying the text already.
  if (saving) await committing;
  if (dirty) {
    const ok = await commit();
    if (!ok) return; // stay in source view so edits aren't lost
  }
  onExit(sourceDocumentId);
}

async function saveWithIntent(intent: "save" | "save-as"): Promise<boolean> {
  if (saveCommandInFlight || saving) return false;
  saveCommandInFlight = true;
  try {
    if ((draftAtMount === undefined && !(await initialization)) || saving) return false;
    if (dirty && !(await commit())) return false;
    try {
      return await onSave(sourceDocumentId, intent, ydoc);
    } catch (err) {
      errorMessage = (err instanceof Error && err.message) || "Failed to save markdown source.";
      return false;
    }
  } finally {
    saveCommandInFlight = false;
  }
}

$effect(() => {
  // The parent registry reads and replaces its reactive Map. If that callback
  // runs inside this effect's tracking context, the parent's read becomes a
  // dependency of this effect and its write immediately invalidates us again.
  // Capture the publisher outside dependency tracking so registration remains
  // a mount/unmount lifecycle action rather than a reactive mirror.
  const publishCommands = untrack(() => onCommandsChange);
  untrack(() => {
    publishCommands(sourceDocumentId, {
      documentId: sourceDocumentId,
      save: saveWithIntent,
      exit: handleExit,
    });
  });
  return () => untrack(() => publishCommands(sourceDocumentId, null));
});

async function copyToClipboard(): Promise<void> {
  try {
    await navigator.clipboard.writeText(currentMarkdown);
  } catch {
    // Clipboard can be unavailable (permissions / insecure context) — non-fatal.
  }
}
</script>

<div
  class="source-view"
  data-testid="source-view-container"
  data-document-id={sourceDocumentId}
>
  <div class="source-view-toolbar">
    <button
      type="button"
      class="source-view-btn source-view-exit"
      data-testid="source-view-exit-btn"
      aria-label="Return to formatted editor"
      disabled={saving}
      onclick={handleExit}
    >
      ← Formatted editor
    </button>
    <span class="source-view-title">Markdown source</span>
    <button
      type="button"
      class="source-view-btn"
      data-testid="source-view-copy-btn"
      disabled={loading}
      onclick={copyToClipboard}
    >
      Copy
    </button>
  </div>

  <!-- #1431: `.source-view` is a gapped flex column, so an always-mounted host
       would sit here as permanent dead air. Instead the sentence gets a
       permanently-mounted, out-of-flow announcer (not a flex item, so no gap
       cost) and the visible strip is `aria-hidden` — the pairing
       `panels/SidePanel.svelte` already documents: one owner per message, and
       the visible copy must not be read twice. The strip holds no controls, so
       hiding it from the a11y tree removes nothing but the duplicate. -->
  <LiveRegion srOnly message={annotationWarning} data-testid="source-view-live" />

  {#if annotationCount > 0}
    <div
      class="source-view-warning"
      data-testid="source-view-annotation-warning"
      aria-hidden="true"
    >
      {annotationWarning}
    </div>
  {/if}

  {#if errorMessage}
    <div class="source-view-error" data-testid="source-view-error" role="alert">
      {errorMessage}
    </div>
  {/if}

  {#if loading}
    <div class="source-view-loading">Loading source…</div>
  {:else}
    <!-- svelte-ignore a11y_autofocus -->
    <textarea
      class="source-view-textarea"
      class:wrap={lineWrap}
      data-testid="source-view-textarea"
      bind:value={currentMarkdown}
      oninput={handleInput}
      readonly={saving || nothingToEdit}
      aria-busy={saving}
      spellcheck="false"
      autocomplete="off"
      autocapitalize="off"
      aria-label="Markdown source"
    ></textarea>
  {/if}
</div>

<style>
  .source-view {
    display: flex;
    flex-direction: column;
    height: 100%;
    gap: var(--tandem-space-2);
  }

  .source-view-toolbar {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-3);
  }

  .source-view-title {
    flex: 1;
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg-subtle);
  }

  .source-view-btn {
    font-size: var(--tandem-text-sm);
    padding: var(--tandem-space-1) var(--tandem-space-3);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-2);
    background: var(--tandem-surface);
    color: var(--tandem-fg);
    cursor: pointer;
  }

  .source-view-btn:hover:not(:disabled) {
    background: var(--tandem-surface-hover);
  }

  .source-view-btn:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 2px;
  }

  .source-view-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .source-view-exit {
    font-weight: 600;
  }

  .source-view-warning {
    font-size: var(--tandem-text-sm);
    padding: var(--tandem-space-2) var(--tandem-space-3);
    border: 1px solid var(--tandem-warning-border);
    background: var(--tandem-warning-bg);
    color: var(--tandem-warning-fg-strong);
    border-radius: var(--tandem-r-2);
  }

  .source-view-error {
    font-size: var(--tandem-text-sm);
    padding: var(--tandem-space-2) var(--tandem-space-3);
    border: 1px solid var(--tandem-error-border);
    background: var(--tandem-error-bg);
    color: var(--tandem-error-fg-strong);
    border-radius: var(--tandem-r-2);
  }

  .source-view-loading {
    color: var(--tandem-fg-subtle);
    font-size: var(--tandem-text-sm);
  }

  .source-view-textarea {
    flex: 1;
    width: 100%;
    resize: none;
    box-sizing: border-box;
    padding: var(--tandem-space-3);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-3);
    background: var(--tandem-surface);
    color: var(--tandem-fg);
    font-family: var(--tandem-font-mono);
    font-size: var(--tandem-text-sm);
    line-height: 1.6;
    tab-size: 2;
    white-space: pre;
    overflow: auto;
  }

  /* #1738. No `overflow-wrap` rule: browsers already give <textarea>
     `overflow-wrap: break-word`, so `pre-wrap` alone breaks a long unbroken
     token (a URL) as well as ordinary long lines. */
  .source-view-textarea.wrap {
    white-space: pre-wrap;
  }

  .source-view-textarea:focus {
    outline: 2px solid var(--tandem-accent);
    outline-offset: -2px;
  }
</style>
