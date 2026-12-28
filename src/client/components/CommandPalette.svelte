<script lang="ts">
import type { Editor as TiptapEditor } from "@tiptap/core";
import { TextSelection } from "prosemirror-state";
import { onMount } from "svelte";
import type { Annotation } from "../../shared/types.js";
import { runAction } from "../actions/executor.js";
import { type Action, getActionsMap } from "../actions/registry.svelte.js";
import { scrollFade } from "../actions/scrollFade.svelte.js";
import { STATIC_SHORTCUT_ROWS } from "../actions/static-shortcuts.js";
import { expandSectionsAround } from "../editor/extensions/heading-collapse.js";
import { trapTab } from "../utils/focus-trap.js";
import { rankByScore, scoreFields, toSegments } from "../utils/fuzzy-match.js";
import { isSameHeading, walkHeadings } from "../utils/headings.js";

// ---------------------------------------------------------------------------
// Prop types
// ---------------------------------------------------------------------------

interface Props {
  open: boolean;
  onClose: () => void;
  editor?: TiptapEditor | null;
  annotations?: Annotation[];
  outlinePinned?: boolean;
  onFocusAnnotation?: (id: string) => void;
  /**
   * A second line under a command's label, by action id, shown the way an
   * annotation's snippet is. #2358 PR 5b: `launcher-start` carries the
   * documents a Start would take back (design §10.2; Bryan, 2026-11-24, "Yes,
   * all Starts (Recommended)"). Empty while ownership is off, so every command
   * renders as before.
   */
  actionDetails?: ReadonlyMap<string, string>;
}

const NO_DETAILS: ReadonlyMap<string, string> = new Map();

let {
  open,
  onClose,
  editor = null,
  annotations = [],
  onFocusAnnotation,
  outlinePinned = false,
  actionDetails = NO_DETAILS,
}: Props = $props();

// ---------------------------------------------------------------------------
// Query state
// ---------------------------------------------------------------------------

let query = $state("");
let selectedIndex = $state(0);
let inputEl = $state<HTMLInputElement | null>(null);
let paletteEl = $state<HTMLDivElement | null>(null);

// Detect routing prefix
const PREFIXES = ["#", "@", "?", ">"] as const;
type Prefix = (typeof PREFIXES)[number];
const activePrefix = $derived<Prefix | null>(PREFIXES.find((p) => query.startsWith(p)) ?? null);
const searchText = $derived((activePrefix ? query.slice(1) : query).trim().toLowerCase());

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

type ActionResult = { kind: "action"; id: string; action: Action; matchIndices?: number[] };
type HeadingResult = {
  kind: "heading";
  id: string;
  text: string;
  level: number;
  pos: number;
  matchIndices?: number[];
};
type AnnotationResult = {
  kind: "annotation";
  id: string;
  label: string;
  snippet: string;
  annotationType: string;
};
type ShortcutResult = {
  kind: "shortcut";
  id: string;
  keys: string;
  description: string;
  group: string;
};

type PaletteResult = ActionResult | HeadingResult | AnnotationResult | ShortcutResult;

// ---------------------------------------------------------------------------
// Result derivations
// ---------------------------------------------------------------------------

// Ranking shared by all four modes below (and the new-tab launcher):
// `rankByScore` from utils/fuzzy-match sorts desc by score with a stable
// origIndex tiebreak.

const availableActions = $derived.by(() => {
  const actions = Array.from(getActionsMap().values());
  return outlinePinned ? actions.filter((action) => action.id !== "toggle-left-panel") : actions;
});

// Commands: `>` prefix or no prefix
const commandResults = $derived.by((): ActionResult[] => {
  if (activePrefix !== null && activePrefix !== ">") return [];
  const q = searchText;
  if (!q) {
    return Array.from(availableActions, (action) => ({
      kind: "action" as const,
      id: action.id,
      action,
    }));
  }
  const scored: { result: ActionResult; score: number; origIndex: number }[] = [];
  let origIndex = 0;
  for (const action of availableActions) {
    const fieldScore = scoreFields(q, action.label, action.group, action.shortcut);
    if (fieldScore) {
      scored.push({
        result: { kind: "action", id: action.id, action, matchIndices: fieldScore.indices },
        score: fieldScore.score,
        origIndex,
      });
    }
    origIndex++;
  }
  return rankByScore(scored);
});

// Headings: `#` prefix
const headingResults = $derived.by((): HeadingResult[] => {
  if (activePrefix !== "#") return [];
  const ed = editor;
  if (!ed || ed.isDestroyed) return [];
  const q = searchText;
  const headings = walkHeadings(ed);
  if (!q) {
    return headings.map((h, idx) => ({ kind: "heading" as const, id: `heading-${idx}`, ...h }));
  }
  const scored: { result: HeadingResult; score: number; origIndex: number }[] = [];
  headings.forEach((h, idx) => {
    const fieldScore = scoreFields(q, h.text);
    if (!fieldScore) return;
    scored.push({
      result: { kind: "heading", id: `heading-${idx}`, ...h, matchIndices: fieldScore.indices },
      score: fieldScore.score,
      origIndex: idx,
    });
  });
  return rankByScore(scored);
});

// Annotations: `@` prefix — lazy, reactive on `annotations` prop change
const annotationResults = $derived.by((): AnnotationResult[] => {
  if (activePrefix !== "@") return [];
  const q = searchText;
  const toRow = (a: Annotation): AnnotationResult => ({
    kind: "annotation",
    id: `annotation-${a.id}`,
    label: a.content ? a.content.slice(0, 60) : "(no content)",
    snippet: a.textSnapshot ?? "",
    annotationType: a.type,
  });
  if (!q) {
    return annotations.slice(0, 50).map(toRow);
  }
  const scored: { result: AnnotationResult; score: number; origIndex: number }[] = [];
  annotations.forEach((a, idx) => {
    const fieldScore = scoreFields(q, a.content, a.textSnapshot);
    if (!fieldScore) return;
    // Note: annotation rows are not match-highlighted (see template) because
    // the winning field can be content OR textSnapshot, and indices from one
    // field don't map onto the other's displayed text unambiguously.
    scored.push({ result: toRow(a), score: fieldScore.score, origIndex: idx });
  });
  // Sort over the FULL set first, then take the best 50 — a `.slice(0, 50)`
  // before sorting could drop a high-scoring match found later in the array.
  return rankByScore(scored).slice(0, 50);
});

// Shortcuts: `?` prefix
const shortcutResults = $derived.by((): ShortcutResult[] => {
  if (activePrefix !== "?") return [];
  const q = searchText;

  type ShortcutCandidate = { id: string; keys: string; description: string; group: string };
  const candidates: ShortcutCandidate[] = [];
  for (const action of availableActions) {
    if (!action.shortcut) continue;
    candidates.push({
      id: `shortcut-registry-${action.id}`,
      keys: action.shortcut,
      description: action.label,
      group: action.group,
    });
  }
  for (let i = 0; i < STATIC_SHORTCUT_ROWS.length; i++) {
    const row = STATIC_SHORTCUT_ROWS[i];
    candidates.push({
      id: `shortcut-static-${i}`,
      keys: row.keys,
      description: row.description,
      group: "other",
    });
  }

  const toRow = (c: ShortcutCandidate): ShortcutResult => ({
    kind: "shortcut",
    id: c.id,
    keys: c.keys,
    description: c.description,
    group: c.group,
  });
  if (!q) {
    return candidates.map(toRow);
  }
  const scored: { result: ShortcutResult; score: number; origIndex: number }[] = [];
  candidates.forEach((c, idx) => {
    const fieldScore = scoreFields(q, c.description, c.keys);
    if (!fieldScore) return;
    // Shortcut rows are not match-highlighted (see template) — same
    // ambiguity as annotations: the winning field can be description OR
    // keys, so indices from one don't map onto the other's displayed text.
    scored.push({ result: toRow(c), score: fieldScore.score, origIndex: idx });
  });
  return rankByScore(scored);
});

// Flat list for keyboard navigation
const allResults = $derived<PaletteResult[]>([
  ...commandResults,
  ...headingResults,
  ...annotationResults,
  ...shortcutResults,
]);

$effect(() => {
  allResults;
  selectedIndex = 0;
});

// Remembered so a dismissal can hand focus back where it came from. Without
// this, Escape left `document.activeElement` on `<body>`: the palette's input
// is unmounted on close and nothing claims focus, so a keyboard user's next
// Tab restarts from the top of the document rather than resuming where they
// opened the palette.
//
// Only the DISMISS path restores. The heading and annotation branches of
// `runResult` move focus deliberately and must not be undone. (The `action`
// branch is the honest gap: an action that toggles a panel may not move focus
// at all, and that path still ends on `<body>`. Restoring there would fight
// the actions that DO move focus, so it needs per-action intent rather than a
// blanket restore — not attempted here.)
//
// A plain `let`, not `$state`: nothing in the template reads it, so making it
// reactive would buy nothing. NOTE for future edits — the capture below is
// correct only because nothing in the palette autofocuses. If an `autofocus`
// is ever added to the input, or the dialog itself is focused on mount, this
// captures the palette's own node and restores focus into an unmounted element.
let opener: HTMLElement | null = null;

$effect(() => {
  if (open) {
    opener = document.activeElement as HTMLElement | null;
    query = "";
    selectedIndex = 0;
    Promise.resolve().then(() => inputEl?.focus());
  }
});

// Tab focus trap (#1778). `aria-modal="true"` promises assistive tech that
// everything outside is inert, and without this real focus walked the app
// behind the scrim on the second Tab.
//
// Window-level rather than an element `onkeydown`, because `trapTab`'s
// recover-focus branch is the half that matters: a click on the dialog's own
// padding leaves `document.activeElement` on `<body>`, and an element handler
// never fires again once focus is outside.
//
// The owner bail is required, not decorative. `trapTab`'s recover branch fires
// whenever focus is outside ITS container — including inside another open
// dialog — with no `defaultPrevented` check, so two live traps ping-pong within
// one keydown. Two stacks are reachable: ModelEditModal renders inside
// SettingsModal's subtree, and the always-mounted CommandPalette opens over
// Settings. A bare `if (e.defaultPrevented) return;` is NOT a substitute:
// `trapTab` preventDefaults only on the wrap and recover branches, so ordinary
// mid-dialog Tabs would still reach both handlers.
$effect(() => {
  if (!open) return;
  const handler = (e: KeyboardEvent) => {
    const owner = (document.activeElement as Element | null)?.closest('[aria-modal="true"]');
    if (owner && owner !== paletteEl && !paletteEl?.contains(owner)) return;
    trapTab(e, paletteEl ?? null);
  };
  window.addEventListener("keydown", handler);
  return () => window.removeEventListener("keydown", handler);
});

// Escape must close the palette regardless of which descendant holds focus and
// ahead of any nested handler that might consume the key. A capture-phase
// window listener (gated on `open`) is the robust pattern the other modals use;
// the modal-div `onkeydown` alone was unreliable. Registered once via onMount —
// the handler reads `open`/`onClose` through the closure, so there's no
// prop-read-in-cleanup retry-storm hazard.
onMount(() => {
  const onEscape = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !open) return;
    e.preventDefault();
    e.stopPropagation();
    dismiss();
  };
  window.addEventListener("keydown", onEscape, { capture: true });
  return () => window.removeEventListener("keydown", onEscape, { capture: true });
});

// ---------------------------------------------------------------------------
// Input placeholder by mode
// ---------------------------------------------------------------------------

const PREFIX_PLACEHOLDER: Record<string, string> = {
  "#": "Search headings…",
  "@": "Search annotations…",
  "?": "Search shortcuts…",
  ">": "Search commands…",
};
const placeholder = $derived(
  activePrefix
    ? PREFIX_PLACEHOLDER[activePrefix]
    : "Type a command, # headings, @ annotations, ? shortcuts…",
);

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function close() {
  onClose();
}

/**
 * Close without running anything — Escape or a backdrop click. Returns focus to
 * whatever had it when the palette opened.
 */
function dismiss() {
  const target = opener;
  opener = null;
  close();
  // After the close: the palette unmounts, and a `focus()` issued before that
  // would be discarded when the removed input relinquishes focus to <body>.
  Promise.resolve().then(() => {
    if (target?.isConnected) target.focus();
  });
}

function runResult(result: PaletteResult) {
  // #1824 item F: a "shortcut" row is display-only — there is no kind-specific
  // branch for it below, so the unconditional `opener = null` next would
  // still discard the pre-open focus target on Enter even though nothing ran.
  // Return before that reset so highlighting a shortcut row and pressing
  // Enter (or Escape right after) restores focus to the real opener.
  if (result.kind === "shortcut") return;
  // Drop the reference on the run path too — it is not restored from here, and
  // holding it keeps a detached node alive until the next open.
  opener = null;
  if (result.kind === "action") {
    close();
    // NOT `void action.run()`. `Action.run` is `() => void | Promise<void>`, so
    // `void` discarded every async action's promise and each one was a live
    // unhandled-rejection site. `runAction` is the central catch.
    runAction(result.action);
  } else if (result.kind === "heading") {
    close();
    const ed = editor;
    if (!ed || ed.isDestroyed) return;
    const pos = result.pos;
    try {
      // A heading inside a collapsed section is not drawn: open what hides it.
      // Only while the picked heading is still there: a stale `pos` could sit
      // inside an unrelated collapsed section, and opening that is saved.
      if (isSameHeading(ed.state.doc, result)) expandSectionsAround(ed.view, pos);
      // pos may be stale if a concurrent edit removed or shifted the heading.
      const resolvedPos = ed.state.doc.resolve(pos + 1);
      const selection = TextSelection.near(resolvedPos);
      ed.view.dispatch(ed.state.tr.setSelection(selection).scrollIntoView()); // selection-ok: collapsed caret
      ed.view.focus();
    } catch {
      // Stale position — palette already closed, silently ignore.
    }
  } else if (result.kind === "annotation") {
    close();
    onFocusAnnotation?.(result.id.replace("annotation-", ""));
  }
  // shortcut items: display-only, no action on Enter
}

function handleKeydown(e: KeyboardEvent) {
  // An IME candidate-confirm Enter must not submit (#1777 item 3). Safari and
  // some IMEs deliver that keydown with `isComposing` already false, so the
  // legacy `keyCode === 229` sentinel is the second term.
  if (e.isComposing || e.keyCode === 229) return;
  const total = allResults.length;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    selectedIndex = (selectedIndex + 1) % Math.max(1, total);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    selectedIndex = (selectedIndex - 1 + Math.max(1, total)) % Math.max(1, total);
  } else if (e.key === "Enter") {
    e.preventDefault();
    const result = allResults[selectedIndex];
    if (result) runResult(result);
  } else if (e.key === "Escape") {
    e.preventDefault();
    dismiss();
  }
}

function handleBackdropClick(e: MouseEvent) {
  if (e.target === e.currentTarget) dismiss();
}
</script>

{#snippet highlighted(text: string, indices: number[] | undefined)}
  {#if indices}
    {#each toSegments(text, indices) as seg, si (si)}
      {#if seg.match}<span class="palette-match">{seg.text}</span>{:else}{seg.text}{/if}
    {/each}
  {:else}
    {text}
  {/if}
{/snippet}

{#if open}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <!-- --tandem-z-above-titlebar covers the title bar's --tandem-z-titlebar lift
       (which clears tauri-plugin-decorum's overlay); without it the +new-tab
       button and Solo/Tandem toggle poke through the dimming backdrop. -->
  <div
    role="presentation"
    class="palette-scrim"
    data-testid="command-palette-scrim"
    style="
      position: fixed; inset: 0;
      background: rgba(0,0,0,0.4);
      backdrop-filter: blur(2px);
      z-index: var(--tandem-z-above-titlebar);
      display: flex; align-items: flex-start; justify-content: center;
      padding-top: 15vh;
    "
    onclick={handleBackdropClick}
    onkeydown={(e) => { if (e.key === "Escape") dismiss(); }}
  >
    <div
      data-testid="command-palette"
      role="dialog"
      tabindex="-1"
      aria-modal="true"
      aria-label="Command palette"
      bind:this={paletteEl}
      class="palette-modal"
      style="
        width: 640px; max-width: 92vw;
        background: var(--tandem-surface);
        border: 1px solid var(--tandem-border);
        border-radius: var(--tandem-r-5);
        box-shadow: var(--tandem-shadow-4);
        overflow: hidden;
        display: flex; flex-direction: column;
      "
      onkeydown={handleKeydown}
    >
      <!-- Search input -->
      <div style="padding: var(--tandem-space-3) var(--tandem-space-4); border-bottom: 1px solid var(--tandem-border);">
        <div style="display: flex; align-items: center; gap: var(--tandem-space-2);">
          <!-- Decorative leading search glyph; the input keeps the accessible name. -->
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="var(--tandem-fg-faint)"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
            style="flex-shrink: 0;"
          >
            <circle cx="11" cy="11" r="7" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            bind:this={inputEl}
            data-testid="palette-input"
            type="text"
            {placeholder}
            aria-label="Search commands"
            aria-controls="palette-results"
            aria-activedescendant={allResults[selectedIndex] ? `palette-item-${allResults[selectedIndex].id}` : undefined}
            bind:value={query}
            style="
              flex: 1; min-width: 0; padding: 6px 0;
              font-size: var(--tandem-text-md); color: var(--tandem-fg);
              background: transparent; border: none; outline: none;
            "
          />
          <span class="palette-kbd" aria-hidden="true">Esc</span>
        </div>
        {#if activePrefix}
          <div style="font-size: var(--tandem-text-xs); color: var(--tandem-fg-subtle); margin-top: var(--tandem-space-1);">
            {#if activePrefix === "#"}Searching document headings{/if}
            {#if activePrefix === "@"}Searching annotations{/if}
            {#if activePrefix === "?"}Showing keyboard shortcuts{/if}
            {#if activePrefix === ">"}Filtering commands{/if}
          </div>
        {/if}
      </div>

      <!-- Results -->
      <ul
        id="palette-results"
        role="listbox"
        aria-label="Results"
        class="tandem-scroll-fade-y"
        use:scrollFade={"y"}
        style="max-height: 400px; overflow-y: auto; padding: var(--tandem-space-1); list-style: none; margin: 0;"
      >
        {#if allResults.length === 0}
          <li
            data-testid="palette-empty"
            style="padding: var(--tandem-space-3) var(--tandem-space-4); font-size: var(--tandem-text-sm); color: var(--tandem-fg-faint); font-style: italic;"
          >
            {activePrefix === "#" ? "No headings found" : activePrefix === "@" ? "No annotations found" : activePrefix === "?" ? "No shortcuts found" : "No commands match"}
          </li>
        {:else}
          {#each allResults as result, i (result.id)}
            {@const isSelected = i === selectedIndex}
            <!-- svelte-ignore a11y_click_events_have_key_events -->
            <li
              id={`palette-item-${result.id}`}
              data-testid={`palette-item-${result.id}`}
              class="palette-item"
              role="option"
              aria-selected={isSelected}
              onclick={() => runResult(result)}
              onmouseenter={() => (selectedIndex = i)}
              style="
                display: flex; align-items: center; justify-content: space-between;
                padding: 8px var(--tandem-space-3);
                border-radius: var(--tandem-r-3);
                cursor: {result.kind === 'shortcut' ? 'default' : 'pointer'};
                background: {isSelected ? 'var(--tandem-accent-bg)' : 'transparent'};
                color: {isSelected ? 'var(--tandem-accent-fg-strong)' : 'var(--tandem-fg)'};
              "
            >
              {#if result.kind === "action"}
                {@const detail = actionDetails.get(result.action.id)}
                {#if detail}
                  <span style="display: flex; flex-direction: column; gap: 2px; flex: 1; min-width: 0;">
                    <span style="font-size: var(--tandem-text-sm);">
                      {@render highlighted(result.action.label, result.matchIndices)}
                    </span>
                    <span
                      data-testid={`palette-item-detail-${result.action.id}`}
                      style="font-size: var(--tandem-text-xs); color: var(--tandem-fg-subtle); overflow-wrap: anywhere;"
                    >{detail}</span>
                  </span>
                {:else}
                  <span style="font-size: var(--tandem-text-sm);">
                    {@render highlighted(result.action.label, result.matchIndices)}
                  </span>
                {/if}
                {#if result.action.shortcut}
                  <span style="font-size: var(--tandem-text-xs); color: var(--tandem-fg-faint); font-family: var(--tandem-font-mono);">
                    {result.action.shortcut}
                  </span>
                {/if}
              {:else if result.kind === "heading"}
                <span style="display: flex; align-items: center; gap: var(--tandem-space-2);">
                  <span style="
                    font-size: var(--tandem-text-xs);
                    color: var(--tandem-fg-subtle);
                    font-family: var(--tandem-font-mono);
                    min-width: 20px;
                  ">H{result.level}</span>
                  <span style="font-size: var(--tandem-text-sm); padding-left: calc({result.level - 1} * var(--tandem-space-2));">
                    {@render highlighted(result.text, result.matchIndices)}
                  </span>
                </span>
              {:else if result.kind === "annotation"}
                <span style="display: flex; flex-direction: column; gap: 2px; flex: 1; min-width: 0;">
                  <span style="font-size: var(--tandem-text-sm); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">{result.label}</span>
                  {#if result.snippet}
                    <span style="font-size: var(--tandem-text-xs); color: var(--tandem-fg-subtle); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">"{result.snippet}"</span>
                  {/if}
                </span>
                <span style="font-size: var(--tandem-text-xs); color: var(--tandem-fg-faint); flex-shrink: 0; margin-left: var(--tandem-space-2);">
                  {result.annotationType.charAt(0).toUpperCase() + result.annotationType.slice(1)}
                </span>
              {:else if result.kind === "shortcut"}
                <span style="font-size: var(--tandem-text-sm);">{result.description}</span>
                <span style="font-size: var(--tandem-text-xs); color: var(--tandem-fg-faint); font-family: var(--tandem-font-mono);">
                  {result.keys}
                </span>
              {/if}
            </li>
          {/each}
        {/if}
      </ul>

      <!-- Mode hints footer -->
      <div style="
        padding: var(--tandem-space-2) var(--tandem-space-4);
        border-top: 1px solid var(--tandem-border);
        background: var(--tandem-surface-muted);
        display: flex; align-items: center; gap: var(--tandem-space-3);
        font-size: var(--tandem-text-xs); color: var(--tandem-fg-subtle);
      ">
        <span><kbd class="palette-kbd">#</kbd> headings</span>
        <span><kbd class="palette-kbd">@</kbd> annotations</span>
        <span><kbd class="palette-kbd">?</kbd> shortcuts</span>
        <span><kbd class="palette-kbd">&gt;</kbd> commands</span>
      </div>
    </div>
  </div>
{/if}

<style>
  /* Keycap chip — bundle recipe (the thicker bottom border reads as a key
     edge). Shared by the input-row Esc hint and the footer prefix hints. */
  .palette-kbd {
    display: inline-block;
    padding: 1px 5px;
    background: var(--tandem-surface);
    border: 1px solid var(--tandem-border);
    border-bottom-width: 2px;
    border-radius: var(--tandem-r-1);
    font-family: var(--tandem-font-mono);
    font-size: var(--tandem-text-2xs);
    color: var(--tandem-fg-muted);
  }

  /* C1 — fuzzy-match highlight for command labels + heading text (not
     annotation/shortcut rows; see the score-derivation comments above). A
     plain span, not <mark>, so we control the fill via a semantic token
     instead of the browser's default yellow. */
  .palette-match {
    background: var(--tandem-accent-bg);
    border-radius: var(--tandem-r-1);
  }

  /* A11 (#798) — palette entrance. The scrim and modal mount once under
     {#if open}, so a CSS animation fires once per open and never replays while
     filtering (only the results <ul> re-renders per keystroke). The `animation`
     MUST live here in <style>, not in an inline style= — Svelte rewrites the
     hashed @keyframes name only in the compiled <style> block. The `to` frames
     land on the resting defaults (opacity:1; transform:none) with default
     fill-mode, so nothing freezes off-state after the run. */
  .palette-scrim {
    animation: tandem-palette-scrim-in 200ms var(--tandem-ease-out);
  }
  /* NOTE: this transform makes .palette-modal a containing block — any future
     position:fixed descendant would anchor here, not the viewport (the #840
     portal-trap lesson). Portal such children to <body>. */
  .palette-modal {
    transform-origin: top center;
    animation: tandem-palette-modal-in 260ms var(--tandem-ease-out);
  }

  /* Row selection tint. The `background` itself stays inline (it is driven by
     `isSelected`); only the cross-fade moved here, so the reduce-motion guard
     can beat it on source order instead of needing `!important` against the
     inline shorthand. Arrow-keying a list is state feedback — under reduced
     motion the highlight simply lands. */
  .palette-item {
    transition: background 80ms;
  }
  :global(body.tandem-reduce-motion) .palette-item {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .palette-item {
      transition: none;
    }
  }

  @keyframes tandem-palette-scrim-in {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }
  @keyframes tandem-palette-modal-in {
    from {
      opacity: 0;
      transform: translateY(-8px) scale(0.96);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  /* No app-wide reduced-motion catch-all exists — guard both mechanisms, and
     keep these AFTER the base rules (equal specificity → source order wins). */
  @media (prefers-reduced-motion: reduce) {
    .palette-scrim,
    .palette-modal {
      animation: none;
    }
  }
  :global(body.tandem-reduce-motion) .palette-scrim,
  :global(body.tandem-reduce-motion) .palette-modal {
    animation: none;
  }
</style>
