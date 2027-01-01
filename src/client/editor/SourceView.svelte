<script lang="ts">
import { tick, untrack } from "svelte";
import type * as Y from "yjs";
import { Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import type { MarkdownSource } from "../../shared/markdown-source.js";
import LiveRegion from "../components/LiveRegion.svelte";
import { confirmDialog } from "../utils/confirm.js";
import { moveCaret } from "../utils/merge-source.js";
import { type SyncState, waitForSync } from "../utils/wait-for-sync.js";
import SourceProblem from "./SourceProblem.svelte";
import {
  appliedMeanwhile,
  applySource,
  isApplying,
  loadSource,
  type SourceDraft,
  SourceError,
  type SourceReview,
  switchSide,
} from "./source-draft.js";

interface Props {
  documentId: string;
  /** `.md`, or a `.pmd`, whose view holds the body section alone and says what stops its pages. */
  format?: string;
  ydoc: Y.Doc;
  /** The document's connection: its own unsent edits must land before a request about them. */
  provider: SyncState;
  /**
   * In-progress source text carried over from a previous mount of this same
   * document (e.g. the user switched tabs away and back), with the text it was
   * made from. When present the document is not read again: edits made to it
   * since are merged in when the draft is applied. `undefined` → start from the
   * document.
   */
  initialDraft?: SourceDraft;
  /**
   * Report the current draft up to App so it can (a) preserve the text across a
   * tab switch that unmounts this component, and (b) warn on tab close / app
   * quit. `null` when there is nothing unapplied; with `applied`, only if the
   * draft is still that text, since an answer can arrive after this view was
   * closed and another one typed in. Event-driven (textarea input + commit) —
   * deliberately NOT a reactive `$effect` reading this prop, which would re-fire
   * on every parent re-render and loop.
   */
  onDraftChange: (documentId: string, draft: SourceDraft | null, applied?: string) => void;
  /** Save the committed Y.Doc using the active target's persistence policy. */
  onSave: (documentId: string, intent: "save" | "save-as", ydoc: Y.Doc) => Promise<boolean>;
  /** Publish commit-aware commands to the App-level shortcut dispatcher. */
  onCommandsChange: (documentId: string, commands: SourceViewCommands | null) => void;
  /**
   * Return to the WYSIWYG editor. `"keep-draft"`: the text could not be applied
   * until a question the editor shows is answered.
   */
  onExit: (documentId: string, draft?: "keep-draft") => void;
  /** Changes made to the document meanwhile were merged in without asking. */
  onMerged: (documentId: string) => void;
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
  format = "md",
  ydoc,
  provider,
  initialDraft,
  onDraftChange,
  onSave,
  onCommandsChange,
  onExit,
  onMerged,
  lineWrap = false,
}: Props = $props();

// Capture the draft ONCE at mount (untrack makes the non-reactive read
// explicit). The component is keyed on documentId by the parent, so this is the
// correct tab's draft; not reading the prop inside the fetch $effect keeps that
// effect from re-running on every keystroke — App updates `sourceDrafts` on
// input, which would otherwise change the `initialDraft` prop and retrigger a
// fetch that clobbers the live text.
const sourceDocumentId = untrack(() => documentId);
const sourceFormat = untrack(() => format);
const draftAtMount = untrack(() => initialDraft);

/** The source the edits started from. `null`: not known yet, or it could not be loaded. */
let base = $state.raw<MarkdownSource | null>(draftAtMount?.base ?? null);
let currentMarkdown = $state(draftAtMount?.text ?? "");
/** A merge in the box that the user has not applied yet. */
let review = $state.raw<SourceReview | undefined>(draftAtMount?.review);
/** The edits waited out a question about the file, so the document may be another one by now. */
let kept = $state(draftAtMount?.kept ?? false);
let loading = $state(draftAtMount === undefined);
/** The source never arrived: the box is not the document. */
let nothingToEdit = $state(false);
/** This view was closed; an answer still on its way must not act on the tab's next one. */
let gone = false;
let textarea = $state<HTMLTextAreaElement | null>(null);
let reviewPanel = $state<HTMLElement | null>(null);
let saving = $state(false);
let lockedMarkdown: string | null = null;
/** The apply or discard under way, or the last one. */
let committing: Promise<CommitOutcome> | null = null;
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

const dirty = $derived(base !== null && currentMarkdown !== base.markdown);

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

// Read the document's source on mount, unless a carried draft brings its own.
// Untracked, `load` included: it reads `provider`, which changes with the tab object
// (a rename, a Save As), and the cleanup below is for the view being closed.
$effect(() => {
  untrack(() => {
    if (base === null) void load(sourceDocumentId);
    else {
      if (isApplying(sourceDocumentId)) committing = awaitEarlierApply();
      settleInitialization(true);
    }
  });
  return () => {
    gone = true;
    settleInitialization(false);
  };
});

/** Short: an answer without the last of the typing is merged, a blank view is just a wait. */
const LOAD_SYNC_WAIT_MS = 1000;

async function load(id: string): Promise<void> {
  try {
    // Text typed right before this view opened may still be on its way. After
    // the wait, show what there is: a later arrival is merged like any change.
    await waitForSync(provider, LOAD_SYNC_WAIT_MS);
    const source = await loadSource(id, sourceFormat);
    if (gone) return;
    base = source;
    currentMarkdown = source.markdown;
  } catch (err) {
    if (gone) return;
    errorMessage = (err instanceof Error && err.message) || "Failed to load markdown source.";
    nothingToEdit = true;
  } finally {
    loading = false;
    settleInitialization(!gone && base !== null);
  }
}

/**
 * This document was left and opened again while its text was being applied, so
 * this view has the same draft. Hold it until the answer, as the view that sent
 * it would, or the next apply would meet the user's own text as someone else's.
 * Whatever is left unapplied is then this view's to apply.
 */
async function awaitEarlierApply(): Promise<CommitOutcome> {
  lockedMarkdown = currentMarkdown;
  saving = true;
  try {
    const source = await appliedMeanwhile(sourceDocumentId);
    if (source && !gone) await showApplied(source);
    return "applied";
  } finally {
    saving = false;
    lockedMarkdown = null;
  }
}

/**
 * Persist the edited markdown back into the document (replaces its content).
 * `"failed"`: an inline error says why. `"review"`: the document changed
 * meanwhile, and the box now holds a merge for the user to look at. Either way
 * nothing was applied and the user's edits are still here. `"blocked"`: a
 * question about the file on disk comes first.
 */
function commit(): Promise<CommitOutcome> {
  const sent = sendMarkdown();
  committing = sent;
  return sent;
}

async function sendMarkdown(): Promise<CommitOutcome> {
  const draft = currentDraft();
  if (!draft) return "applied";
  lockedMarkdown = draft.text;
  saving = true;
  errorMessage = null;
  try {
    const result = await applySource(sourceDocumentId, draft, provider, () => gone, sourceFormat);
    if (result.kind === "applied") {
      onDraftChange(sourceDocumentId, null, draft.text);
      if (result.merged) onMerged(sourceDocumentId);
      if (!gone) await showApplied(result.source);
      return "applied";
    }
    if (result.kind === "review" && !gone) await showDraft(result.draft);
    return "review";
  } catch (err) {
    errorMessage = (err instanceof Error && err.message) || "Failed to apply markdown changes.";
    return err instanceof SourceError && err.code === "EXTERNAL_CONFLICT" ? "blocked" : "failed";
  } finally {
    saving = false;
    lockedMarkdown = null;
  }
}

type CommitOutcome = "applied" | "review" | "blocked" | "failed";

function currentDraft(): SourceDraft | null {
  return base && { text: currentMarkdown, base, review, kept: kept || undefined };
}

/** The document's text as it is after an apply, with the caret beside the same words. */
async function showApplied(source: MarkdownSource): Promise<void> {
  const before = currentMarkdown;
  const caret = textarea && [textarea.selectionStart, textarea.selectionEnd];
  const scrolled = textarea?.scrollTop ?? 0;
  base = source;
  currentMarkdown = source.markdown;
  review = undefined;
  kept = false;
  errorMessage = null;
  if (!textarea || !caret || before === source.markdown) return;
  await tick();
  const [from, to] = caret.map((at) => moveCaret(before, source.markdown, at));
  textarea.setSelectionRange(from, to);
  textarea.scrollTop = scrolled;
}

/** Put a merge in the box, unapplied, and say so where the user's attention goes. */
async function showDraft(draft: SourceDraft): Promise<void> {
  base = draft.base;
  currentMarkdown = draft.text;
  review = draft.review;
  kept = false;
  onDraftChange(sourceDocumentId, draft);
  await tick();
  reviewPanel?.focus();
}

function handleSwitchSide(): void {
  const draft = currentDraft();
  if (draft && review) {
    const next = switchSide(draft, review);
    currentMarkdown = next.text;
    review = next.review;
    onDraftChange(sourceDocumentId, next);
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
  // `bind:value` may run after this handler.
  currentMarkdown = target.value;
  // A merge under review is kept even when the box happens to match the document.
  if (!dirty && !review) kept = false;
  onDraftChange(sourceDocumentId, dirty || review ? currentDraft() : null);
}

/**
 * Apply what the box holds, if the document doesn't hold it already. An apply
 * under way goes first, and if it ends in a question, that is the answer: what
 * it put in the box is for the user to see before it is sent.
 */
async function settleText(): Promise<CommitOutcome> {
  const running = saving ? await committing : null;
  if (running && running !== "applied") return running;
  if (dirty) return commit();
  if (review) {
    review = undefined;
    onDraftChange(sourceDocumentId, null);
  }
  return "applied";
}

/** Back to the document's own text: as it is now, or as it was last seen when that can't be read. */
async function discard(): Promise<CommitOutcome> {
  // Gone before the first wait: a save that waits for this, or a view of the
  // document opened meanwhile, would apply text that is still here.
  const wasKept = kept;
  currentMarkdown = base?.markdown ?? "";
  review = undefined;
  kept = false;
  onDraftChange(sourceDocumentId, null);
  lockedMarkdown = currentMarkdown;
  saving = true;
  errorMessage = null;
  try {
    await waitForSync(provider, LOAD_SYNC_WAIT_MS);
    const source = await loadSource(sourceDocumentId, sourceFormat);
    if (gone) return "applied";
    base = source;
    currentMarkdown = source.markdown;
    return "applied";
  } catch (err) {
    if (gone) return "applied";
    const why = err instanceof Error ? err.message : "";
    if (wasKept) {
      // From before the question about the file: a reload may have replaced it.
      base = null;
      currentMarkdown = "";
      nothingToEdit = true;
      errorMessage =
        `Your changes are discarded. Tandem couldn't read the document's text again. ${why}`.trim();
      return "applied";
    }
    errorMessage =
      `Your changes are discarded. This may not be the document's newest text, because Tandem couldn't read it again. ${why}`.trim();
    return "applied";
  } finally {
    saving = false;
    lockedMarkdown = null;
  }
}

async function handleDiscard(): Promise<void> {
  // Edits kept from before a question about the file are offered as just that.
  const sure = kept || (await confirmDialog("Discard the changes you made in the source?"));
  if (!sure || saving || gone) return;
  const done = discard();
  committing = done;
  await done;
  await tick();
  if (gone) return;
  // The button that had the focus is gone.
  textarea?.focus();
}

/** The caret at the start of a line of the text, with the line in view. */
function goToLine(line: number): void {
  if (!textarea) return;
  const before = currentMarkdown.split("\n").slice(0, line - 1);
  const at = before.reduce((n, l) => n + l.length + 1, 0);
  // Taking focus brings the caret into view, which setting it does not.
  textarea.blur();
  textarea.setSelectionRange(at, at);
  textarea.focus();
}

async function handleExit(): Promise<void> {
  const outcome = await settleText();
  if (gone) return;
  if (outcome === "applied") onExit(sourceDocumentId);
  // The question about the file is asked above the editor, not here.
  else if (outcome === "blocked") onExit(sourceDocumentId, "keep-draft");
  // Otherwise stay in source view so edits aren't lost.
}

async function saveWithIntent(intent: "save" | "save-as"): Promise<boolean> {
  if (saveCommandInFlight) return false;
  saveCommandInFlight = true;
  try {
    if (!(await initialization)) return false;
    if ((await settleText()) !== "applied") return false;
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

const places = $derived(
  review?.clashes.length === 1 ? "one place" : `${review?.clashes.length ?? 0} places`,
);

async function copyToClipboard(): Promise<void> {
  try {
    await navigator.clipboard.writeText(currentMarkdown);
  } catch {
    // Clipboard can be unavailable (permissions / insecure context) — non-fatal.
  }
}
</script>

{#snippet side(text: string)}
  {#if text.trim() === ""}<em>Deleted</em>{:else}<pre>{text}</pre>{/if}
{/snippet}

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
    <span class="source-view-title">
      Markdown source{#if sourceFormat === "pmd"}: the text only, not its page style{/if}
    </span>
    {#if (dirty || review) && !kept}
      <button
        type="button"
        class="source-view-btn"
        data-testid="source-view-discard-btn"
        disabled={saving}
        onclick={handleDiscard}
      >
        Discard changes
      </button>
    {/if}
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

  {#if kept}
    <section
      class="source-view-review"
      data-testid="source-view-kept"
      aria-label="Edits not applied yet"
    >
      <p>
        These are your edits from before the file changed. They aren't applied yet. Save or go back
        to the formatted editor to apply them to the document as it is now.
      </p>
      <button
        type="button"
        class="source-view-btn"
        data-testid="source-view-discard-btn"
        disabled={saving}
        onclick={handleDiscard}
      >
        Discard these edits
      </button>
    </section>
  {/if}

  {#if review}
    <!-- Focused when it appears, which is what reads it out. -->
    <section
      class="source-view-review"
      data-testid="source-view-review"
      aria-label="This document changed"
      tabindex="-1"
      bind:this={reviewPanel}
    >
      <p>
        This document changed while you had its source open. Those changes and yours are both in
        the box below, but nothing has been applied yet.
        {#if review.clashes.length > 0}
          In {places} you both changed the same lines, and the box has
          <strong>{review.prefer === "mine" ? "your text" : "the document's text"}</strong> there.
        {:else}
          One of them added or removed something that affects how other lines read, such as a
          code fence or the address of a link.
        {/if}
        Check the text, then save or go back to the formatted editor to apply it.
      </p>
      {#if review.clashes.length > 0}
        <ul>
          {#each review.clashes as clash, i (i)}
            <li>
              <span>Yours</span>
              {@render side(clash.mine)}
              <span>The document's</span>
              {@render side(clash.theirs)}
            </li>
          {/each}
        </ul>
        <button
          type="button"
          class="source-view-btn"
          data-testid="source-view-switch-side-btn"
          disabled={saving}
          onclick={handleSwitchSide}
        >
          Use {review.prefer === "mine" ? "the document's" : "my"} text
          {review.clashes.length === 1 ? "there" : "in those places"}
        </button>
      {/if}
    </section>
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
      bind:this={textarea}
      oninput={handleInput}
      readonly={saving || nothingToEdit}
      aria-busy={saving}
      spellcheck="false"
      autocomplete="off"
      autocapitalize="off"
      aria-label="Markdown source"
    ></textarea>
  {/if}

  {#if sourceFormat === "pmd" && base}
    <SourceProblem documentId={sourceDocumentId} text={currentMarkdown} onGoToLine={goToLine} />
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

  .source-view :global(.source-view-btn) {
    font-size: var(--tandem-text-sm);
    padding: var(--tandem-space-1) var(--tandem-space-3);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-2);
    background: var(--tandem-surface);
    color: var(--tandem-fg);
    cursor: pointer;
  }

  .source-view :global(.source-view-btn:hover:not(:disabled)) {
    background: var(--tandem-surface-hover);
  }

  .source-view :global(.source-view-btn:focus-visible) {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 2px;
  }

  .source-view :global(.source-view-btn:disabled) {
    opacity: 0.5;
    cursor: default;
  }

  .source-view-toolbar .source-view-exit {
    font-weight: 600;
  }

  .source-view :global(.source-view-warning) {
    font-size: var(--tandem-text-sm);
    padding: var(--tandem-space-2) var(--tandem-space-3);
    border: 1px solid var(--tandem-warning-border);
    background: var(--tandem-warning-bg);
    color: var(--tandem-warning-fg-strong);
    border-radius: var(--tandem-r-2);
  }

  .source-view-review {
    /* The box below it is where the work is: never crowd it out. */
    max-height: 40%;
    overflow: auto;
    flex-shrink: 0;
    font-size: var(--tandem-text-sm);
    padding: var(--tandem-space-2) var(--tandem-space-3);
    border: 1px solid var(--tandem-warning-border);
    background: var(--tandem-warning-bg);
    color: var(--tandem-warning-fg-strong);
    border-radius: var(--tandem-r-2);
  }

  .source-view-review:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 2px;
  }

  .source-view-review p,
  .source-view-review pre {
    margin: 0;
  }

  .source-view-review ul {
    margin: var(--tandem-space-2) 0;
    padding: 0;
    list-style: none;
  }

  .source-view-review li {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: var(--tandem-space-1) var(--tandem-space-3);
    padding: var(--tandem-space-2) 0;
    border-top: 1px solid var(--tandem-warning-border);
  }

  .source-view-review pre {
    font-family: var(--tandem-font-mono);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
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
