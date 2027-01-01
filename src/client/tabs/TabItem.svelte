<script lang="ts">
import type * as Y from "yjs";
import {
  Y_MAP_DIRTY,
  Y_MAP_DOCUMENT_META,
  Y_MAP_SAVED_AT_VERSION,
} from "../../shared/constants.js";
import { lastPressWasTouch } from "../input-mode.js";
import { ownerGlyph } from "../ownership/owner-glyph.js";
import type { BadgeView } from "../ownership/owner-view.js";
import { isRenamable, type OpenTab } from "../types.js";
import TabRenameInput from "./TabRenameInput.svelte";
// A30 (tab reorder drag): --a30-lift / --a30-shadow / --a30-lift-shadow, plus
// the reduced-motion token-zeroing. Imported here as well as in DocumentTabs
// because an undefined custom property inside the `transition` shorthand below
// invalidates the WHOLE declaration — the pill's background/color/border
// transitions would go with it.
import "./tabDragMotion.css";

interface Props {
  tab: OpenTab;
  isActive: boolean;
  onswitch: (id: string) => void;
  onclose: (id: string) => void;
  onpointerdown: (e: PointerEvent, id: string) => void;
  dropIndicator: "left" | "right" | null;
  /**
   * A30: this tab is the one being dragged and the transform layer is live.
   * Mutually exclusive with `dropIndicator` by construction — DocumentTabs
   * renders the indicator only in degraded mode, where nothing lifts and
   * nothing parts, so the two feedback languages never overlap.
   */
  lifted?: boolean;
  onkeydown: (e: KeyboardEvent, id: string) => void;
  /** True when THIS tab is in inline-rename mode (#1017). Container-owned. */
  isRenaming?: boolean;
  /** Request to enter rename mode for this tab (double-click on the name). */
  onstartrename?: (id: string) => void;
  /** Commit a rename: new basename for this tab. */
  onrename?: (id: string, newName: string) => void;
  /** Cancel rename mode (Escape / blur). */
  onrenamecancel?: () => void;
  /**
   * #2358 PR 5b: the owner badge, or null when it is not shown (always null
   * while ownership is off: a dark server publishes no owner fields).
   */
  ownerBadge?: BadgeView | null;
  /**
   * #2665: the mark's short tag, set only when another holder of the same
   * display kind holds an open document too (two terminals), else undefined.
   */
  ownerTag?: string;
  /** The badge's popover is open for this tab. */
  ownerOpen?: boolean;
  /** Open (or close) the badge's popover, hung from `anchor`. */
  onowneropen?: (id: string, anchor: HTMLElement) => void;
}

const {
  tab,
  isActive,
  onswitch,
  onclose,
  onpointerdown,
  dropIndicator,
  lifted = false,
  onkeydown,
  isRenaming = false,
  onstartrename,
  onrename,
  onrenamecancel,
  ownerBadge = null,
  ownerTag,
  ownerOpen = false,
  onowneropen,
}: Props = $props();

// Only real on-disk files are renamable; scratchpads/uploads use Save As, and
// read-only docs — the changelog, and since #1798 every .html — can't be
// renamed. Mirrors the server gate.
const canRename = $derived(isRenamable(tab));
/** The last press on this tab was on its ×. */
let pressedClose = false;

// ---- useTabDirty logic inlined (hooks can't be imported into Svelte) ----
let dirty = $state(false);
// Doesn't drive UI; plain let keeps it non-reactive.
let baseline: number | null = null;

$effect(() => {
  // Track tab.ydoc and tab.readOnly
  const { ydoc, readOnly } = tab;

  if (readOnly) {
    dirty = false;
    return;
  }

  const fragment = ydoc.getXmlFragment("default");
  const meta = ydoc.getMap(Y_MAP_DOCUMENT_META);

  let armed = false;
  const armTimer = setTimeout(() => {
    armed = true;
    baseline = (meta.get(Y_MAP_SAVED_AT_VERSION) as number) ?? 0;
    // #1447: the arm-time baseline is the SERVER's authoritative unsaved flag,
    // not a hardcoded false. The reset itself is still required — without it the
    // initial CRDT sync reads as a user edit and every tab opens dirty — but
    // resetting to a literal made a pre-attach MCP edit indistinguishable from a
    // clean load, because to the client they are the same bytes in the same
    // sync. An absent key (no dirty observer, scratchpad, older server) reads as
    // clean, i.e. exactly the pre-#1447 behaviour.
    dirty = meta.get(Y_MAP_DIRTY) === true;
  }, 500);

  const onFragmentChange = (_events: Y.YEvent<Y.AbstractType<unknown>>[], tx: Y.Transaction) => {
    if (!armed) return;
    // A change from the server (the first sync of a slow start, Claude's edit)
    // comes with the server's own flag, which `onMetaChange` follows. Guessing
    // here marked every tab unsaved when the first sync landed after the arm
    // timer. Without the flag (scratchpad, older server) a change still counts.
    if (!tx.local && typeof meta.get(Y_MAP_DIRTY) === "boolean") return;
    dirty = true;
  };
  fragment.observeDeep(onFragmentChange);

  const onMetaChange = (event: Y.YMapEvent<unknown>) => {
    if (!armed) return;

    // #1447: the server owns Y_MAP_DIRTY, so follow it in BOTH directions — but
    // only when THIS transaction actually wrote the key. documentMeta carries
    // several unrelated keys (externalConflict, readOnly,
    // fileName/format, openDocuments), and this observer fires on all of them;
    // reading the key as a LEVEL on every meta write would re-assert a stale
    // value and latch the tab. `keysChanged` makes it an edge, matching the
    // sibling observer in hooks/yjsSync.svelte.ts.
    //
    // Following the `false` edge is NOT unconditionally safe, and the window is
    // accepted rather than closed: autosave completes and publishes `false`;
    // before it arrives the user types and `onFragmentChange` sets `dirty = true`;
    // the in-flight `false` then lands and blanks the dot over a genuinely
    // unsaved keystroke. It self-corrects when that keystroke reaches the server
    // and republishes `true` — bounded by one loopback round trip — and the
    // server's own markCleanIfUnchanged guard already covers edits that arrive
    // before the write finishes, so nothing is lost, only briefly mis-drawn.
    // Suppressing it would mean tracking "has the fragment observer fired since
    // the last mirror event", which is more state than a sub-RTT blip warrants.
    // Going one-directional instead is worse: it leaves a stale mirror
    // unclearable and latches every scratchpad tab permanently dirty.
    if (event.keysChanged.has(Y_MAP_DIRTY)) {
      const mirrored = meta.get(Y_MAP_DIRTY);
      if (typeof mirrored === "boolean") dirty = mirrored;
    }

    const saved = meta.get(Y_MAP_SAVED_AT_VERSION) as number | undefined;
    if (saved !== undefined && saved !== baseline) {
      // Always re-baseline, but clear only if the server agrees the doc is
      // clean. `saveDocumentToDisk` writes savedAtVersion BEFORE calling
      // markCleanIfUnchanged, and that call keeps the doc dirty when a body edit
      // landed during the async write — so an unconditional clear here shows a
      // clean tab over unpersisted edits. An absent key is `undefined !== true`,
      // so a server without the mirror clears exactly as it did before.
      baseline = saved;
      if (meta.get(Y_MAP_DIRTY) !== true) dirty = false;
    }
  };
  meta.observe(onMetaChange);

  return () => {
    clearTimeout(armTimer);
    fragment.unobserveDeep(onFragmentChange);
    meta.unobserve(onMetaChange);
  };
});

// ---- A2 save-confirmation flash (#798) ----
// On a dirty→clean transition (a save), briefly mount a check mark. Mount-gating
// the check span ({#if justSaved}) re-fires its CSS animation on every save. The
// clear runs UNCONDITIONALLY on every non-save edge — including an edit, AND the
// coalesced case where a dirty→clean edge is batched away — so a stale check can
// never strand (the A9 stranding class). A coalesced save's flash is skipped
// (invisible) rather than stranding a stuck check (a visible bug).
const SAVE_CONFIRM_MS = 600;
let justSaved = $state(false);
// Mirrors `dirty`'s initial value; plain let (effect-internal edge bookkeeping,
// must not be reactive). Initialized literally to avoid reading the rune here.
let prevDirty = false;

$effect(() => {
  const was = prevDirty;
  prevDirty = dirty;
  if (!dirty && was) {
    justSaved = true;
    const t = setTimeout(() => {
      justSaved = false;
    }, SAVE_CONFIRM_MS);
    return () => clearTimeout(t);
  }
  justSaved = false;
});

// Derived styles. v7 floating chrome (Wave 4b minimal): drop the rectangular
// tab + accent-underline pattern in favor of a soft pill. Active tab gets a
// surface fill + subtle border; inactive tabs use an opaque muted surface so
// editor content never shows through while a tab is dragged or displaced. Drop-indicator
// borders are kept on left/right only (vertical wedges) — bottom underline
// removed since the pill no longer reads as a "tab attached to a strip".
const tabStyle = $derived(
  [
    "position: relative",
    "display: flex",
    "align-items: center",
    "gap: 4px",
    // #2665: the owner mark sits in a 4px left padding; the right 12px is the
    // save indicator's box, which the hover-revealed close button covers.
    `padding: ${ownerBadge ? "0 12px 0 4px" : "0 12px"}`,
    "height: 26px",
    "font-size: var(--tandem-text-sm)",
    "cursor: pointer",
    // Published so the close button's fade can end in the pill's own colour.
    // forced-colors overrides it with `!important` (see the style block).
    `--tab-bg: ${isActive ? "var(--tandem-surface)" : "var(--tandem-surface-muted)"}`,
    "background: var(--tab-bg)",
    `color: ${isActive ? "var(--tandem-fg)" : "var(--tandem-fg-subtle)"}`,
    `border: 1px solid ${isActive ? "var(--tandem-border)" : "transparent"}`,
    `border-left: ${dropIndicator === "left" ? "2px solid var(--tandem-accent)" : isActive ? "1px solid var(--tandem-border)" : "2px solid transparent"}`,
    `border-right: ${dropIndicator === "right" ? "2px solid var(--tandem-accent)" : isActive ? "1px solid var(--tandem-border)" : "2px solid transparent"}`,
    "border-radius: var(--tandem-r-pill)",
    // A30 lift. The pill carries the lift; the `.tab-flip` wrapper outside it
    // carries the translateX that tracks the pointer. Two elements, two
    // transforms — the wrapper's has to stay on the FLIP host (that is what
    // makes `animate:flip` measure the tab mid-air and settle it for free), and
    // multiplying the lift into it would make the tab grow as it travelled.
    `transform: ${lifted ? "translateY(-5px) scale(1.04)" : "none"}`,
    `box-shadow: ${
      lifted
        ? "var(--a30-lift-shadow)"
        : isActive
          ? "var(--tandem-shadow-1)"
          : "0 1px 3px rgba(0, 0, 0, 0.08)"
    }`,
    "user-select: none",
    // A swipe scrolls the strip; a hold lifts the tab (tab-press.ts).
    "touch-action: pan-x",
    "white-space: nowrap",
    // The target state owns the transition (the A29 convention): picking up
    // runs at --a30-lift, putting down at --a30-settle. Reduced motion zeroes
    // those two and --a30-chrome, but NOT --a30-shadow, so the tab and its
    // chrome both arrive instantly while the shadow keeps its crossfade.
    //
    // Every duration here is a token for a reason (#1530): this is one inline
    // shorthand, so a `body.tandem-reduce-motion` rule could only replace it
    // wholesale with `!important` — which would zero the shadow crossfade
    // tabDragMotion.css deliberately keeps. Zeroing the tokens is the only way
    // to reach some terms and not others.
    `transition: background var(--a30-chrome), color var(--a30-chrome), border-color var(--a30-chrome), box-shadow var(--a30-shadow) var(--tandem-ease-out), transform ${
      lifted ? "var(--a30-lift)" : "var(--a30-settle)"
    } var(--tandem-ease-out)`,
    // Shrinkable so a crowded strip narrows its tabs before it starts scrolling.
    // `min-width: 0` is required: left at `auto` this pill's minimum would be
    // its own min-content — which includes the name span's full text width — and
    // a long-named tab could never give a pixel back. The compression floor
    // deliberately lives one level up on `.tab-flip` in DocumentTabs, because a
    // floor here would be shrunk past by that wrapper and the pill would overflow
    // it. See the `.tab-flip` comment for the full rule.
    // `flex-grow: 1` fills the `.tab-flip` wrapper. It matters wherever the
    // wrapper is wider than this pill's content — under `uniformTabWidth` every
    // tab is pinned to 142px, so a short name ("todo.md") would otherwise sit
    // inside its slot leaving a ragged gap before the next tab.
    "flex: 1 1 auto",
    "min-width: 0",
  ].join("; "),
);

// Double-click the name to rename. Handled on the pill, not the name span: with
// two or more tabs the drag gesture's `setPointerCapture` on the pill
// (DocumentTabs' `handleTabPointerDown`) retargets the dblclick to the pill, so a
// handler on the span never ran. Accept the event's own target (no capture,
// one tab) or, when capture retargeted it, the element under the point.
let nameEl: HTMLSpanElement | undefined = $state();
function handleDblClick(e: MouseEvent) {
  if (!canRename || !nameEl) return;
  const within = (n: unknown) => n instanceof Node && nameEl!.contains(n);
  if (!within(e.target) && !within(document.elementFromPoint(e.clientX, e.clientY))) return;
  e.stopPropagation();
  onstartrename?.(tab.id);
}

// The visible tag, and so the start of both labels (visible order).
const tagPrefix = $derived(ownerBadge && ownerTag ? `${ownerTag} ` : "");
</script>

<!--
  The WAI-ARIA APG closable tabs pattern places the close button inside role="tab".
  axe's nested-interactive rule fires on this pattern; it is suppressed in the a11y spec
  with justification (see tests/e2e/accessibility.spec.ts).
-->
<!-- The tab's label leads with what is visible, in visible order (axe's
     label-content-name-mismatch, and speech input): the owner mark's tag when it
     shows one, then the filename. The holder's description follows, since the
     mark itself shows only a glyph (#2665). -->
<!-- svelte-ignore a11y_interactive_supports_focus -->
<div
  class="tab-pill"
  data-testid={`tab-${tab.id}`}
  data-active={isActive}
  data-lifted={lifted}
  data-renaming={isRenaming}
  role="tab"
  tabindex={0}
  aria-selected={isActive}
  aria-label={`${tagPrefix}${tab.fileName}${ownerBadge ? `, ${ownerBadge.text}` : ""}${tab.readOnly ? ", read-only" : ""}${dirty ? ", unsaved changes" : ""}`}
  style={tabStyle}
  onclick={() => onswitch(tab.id)}
  onpointerdown={(e) => {
    pressedClose = false;
    onpointerdown(e, tab.id);
  }}
  onkeydown={(e) => onkeydown(e, tab.id)}
  ondblclick={handleDblClick}
>
  {#if ownerBadge}
    <!-- #2358 PR 5b, #2665: who works on this document (ownership design
         §10.2), as a fixed-size mark at the pill's left edge. It never moves:
         the close button appears at the OTHER end, so a pointer aimed at the
         mark can never land on close, and the popover's anchor stays put. A
         second control inside role="tab", like the close button. -->
    <button
      type="button"
      class="tab-owner-badge"
      data-testid="tab-owner-badge"
      data-kind={ownerBadge.displayKind ?? "unowned"}
      data-stale={ownerBadge.stale ?? undefined}
      data-hint={ownerBadge.hint ?? undefined}
      title={ownerBadge.detail}
      aria-haspopup="dialog"
      aria-expanded={ownerOpen}
      aria-label={`${tagPrefix}${ownerBadge.text}: who works on ${tab.fileName}. ${ownerBadge.detail}`}
      onclick={(e) => {
        e.stopPropagation();
        onowneropen?.(tab.id, e.currentTarget);
      }}
      onpointerdown={(e) => e.stopPropagation()}
    >
      <!-- No keydown stopPropagation, like the close button: focus comes back
           here whenever the popover closes, and stopping keydown would swallow
           every window-level shortcut (save, close, the palette, tab cycling)
           while the mark holds focus. -->
      <svg
        class="owner-glyph"
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        {#each ownerGlyph(ownerBadge.displayKind) as d}
          <path {d} />
        {/each}
      </svg>
      {#if ownerTag}<span class="owner-tag">{ownerTag}</span>{/if}
    </button>
  {/if}

  {#if isRenaming}
    <TabRenameInput
      initial={tab.fileName}
      testId={`tab-rename-input-${tab.id}`}
      oncommit={(value) => onrename?.(tab.id, value)}
      oncancel={() => onrenamecancel?.()}
    />
  {:else}
    <!-- Double-click the name to rename (file docs only; `handleDblClick`, on
         the pill). The wrapper is a presentational span; dblclick (not a
         focusable control) carries the affordance, mirroring the editor's
         double-click-to-select-word idiom. -->
    <!-- `min-width: 0` is what lets a crowded strip compress: it drops this
         span's min-content contribution to zero so `.tab-flip`'s floor (not the
         filename) decides how small a tab can get, and the name ellipsizes on
         the way down. That floor is also what preserves the ~80px of readable
         filename this span's own `min-width` used to be credited with — don't
         reintroduce one here, it would re-pin long tabs at their full text
         width. It is also precisely why the adaptive floor has to be MEASURED
         in DocumentTabs: with a zero minimum, this filename never reaches the
         wrapper's min-content, so no CSS can express "floor at my own natural
         width". `max-width` is the opposite end: the most filename a tab shows
         when the strip has width to spare (unreachable under `uniformTabWidth`,
         which pins every tab to the floor).

         `flex-grow` belongs on that prohibited list too, and is the tempting
         one: adding it here would neatly absorb the slack a short name leaves
         inside a uniform-mode pill (#1736) — and would silently collapse
         ADAPTIVE mode into uniform, because `measureTabFloor` reads this
         span's natural width as `scrollWidth`, which reports a grown BOX.
         `tab-floor.ts` states the mechanism in full at that read. The slack is
         absorbed by this span's own auto inline margins instead (#2665), which
         centre the name in the room right of the owner mark (or in the whole
         pill when there is none). Auto margins resolve AFTER flex sizing and
         count as 0 for intrinsic sizing, so `measureTabFloor` cannot see them:
         at the adaptive floor they collapse to ~0. -->
    <span
      data-testid={`tab-name-${tab.id}`}
      title={canRename
        ? `${tab.filePath} — double-click or F2 to rename`
        : tab.readOnly
          ? `${tab.filePath} (read-only)`
          : tab.filePath}
      style={`font-weight: ${isActive ? 500 : 400}; min-width: 0; max-width: 240px; margin-inline: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;`}
      bind:this={nameEl}
    >
      {tab.fileName}
    </span>
  {/if}

  <!-- #2665: the three right-edge layers are all `position: absolute` in the
       pill's right padding, so none of them takes flex room or shifts the name,
       and `measureTabFloor` skips them. At rest the unsaved dot (or the A2
       save check, #798) shows; under the pointer or keyboard focus it fades out
       and the close button fades in over the end of the name, behind a fade
       strip in the pill's own colour. -->
  <span data-testid={`unsaved-indicator-${tab.id}`} class="save-indicator" aria-hidden="true">
    {#if dirty}
      <span class="dot" data-testid="unsaved-dot" aria-hidden="true">●</span>
    {:else if justSaved}
      <span class="saved-check" aria-hidden="true">✓</span>
    {/if}
  </span>
  <!-- A separate element, not a pseudo-element of the close button, so it takes
       `pointer-events: none`: a click on the name's faded end never closes. -->
  <span class="tab-close-fade" data-testid="tab-close-fade" aria-hidden="true"></span>
  <button
    type="button"
    class="tab-close"
    onclick={(e) => {
      // A tap makes its tab hovered first, which uncovers this under the finger. Or it
      // was beside this (below).
      if (e.detail > 0 && lastPressWasTouch() && !pressedClose) return;
      e.stopPropagation();
      onclose(tab.id);
    }}
    onpointerdown={(e) => {
      // The browser moves a tap to the nearest small button, and the end of the name is
      // near. Where the finger really is: on this, or on the tab, which takes it then.
      const beside = document.elementFromPoint(e.clientX, e.clientY) !== e.currentTarget;
      if (lastPressWasTouch() && beside) return;
      e.stopPropagation();
      pressedClose = true;
    }}
    title="Close document"
    aria-label={`Close ${tab.fileName}`}
  >
    ×
  </button>
</div>

<style>
  /* #2358 PR 5b, #2665: the owner mark. A fixed-size pill holding the
     holder's glyph (and a short tag only when two holders share a kind), so it
     reads the same at every tab width and `measureTabFloor` counts its real
     width. Every state has a non-colour cue: the glyph, dashes, the dot. */
  .tab-owner-badge {
    position: relative;
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 2px;
    box-sizing: border-box;
    min-width: 22px;
    height: 18px;
    padding: 0 4px;
    font: inherit;
    color: var(--tandem-fg-muted);
    background: var(--tandem-surface);
    border: 1px solid var(--tandem-border-strong);
    border-radius: var(--tandem-r-pill);
    cursor: pointer;
  }
  /* Hit area to 24×24 without growing the drawn mark. */
  .tab-owner-badge::before {
    content: "";
    position: absolute;
    inset: -4px -2px;
  }
  .owner-glyph {
    flex: none;
    display: block;
  }
  .owner-tag {
    font-family: var(--tandem-font-mono);
    font-size: var(--tandem-text-2xs);
    line-height: 1;
  }
  .tab-owner-badge[data-kind="Tandem's Claude"],
  .tab-owner-badge[data-kind="OpenCode"],
  .tab-owner-badge[data-kind="Tandem's Codex"] {
    color: var(--tandem-author-claude-fg-strong);
    background: var(--tandem-author-claude-bg);
    border-color: var(--tandem-author-claude-border);
  }
  /* Stale: dashed in the full warning colour. The lighter
     --tandem-warning-border falls under 3:1 on light and warm. */
  .tab-owner-badge[data-stale],
  .tab-owner-badge[data-hint] {
    color: var(--tandem-warning-fg-strong);
    background: var(--tandem-warning-bg);
    border-color: var(--tandem-warning);
  }
  .tab-owner-badge[data-stale] {
    border-style: dashed;
  }
  /* Hint: a dot on the mark's corner, ringed in the pill's own colour. */
  .tab-owner-badge[data-hint]::after {
    content: "";
    position: absolute;
    top: -3px;
    right: -3px;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--tandem-warning);
    box-shadow: 0 0 0 1.5px var(--tab-bg);
  }

  /* #2665: the close button, revealed only under the pointer or keyboard
     focus. Hidden with opacity and pointer-events, never display/visibility,
     so it stays in the accessibility tree and the tab order. */
  .tab-close {
    position: absolute;
    top: 50%;
    right: 3px;
    width: 20px;
    height: 18px;
    margin-top: -9px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: none;
    border: none;
    border-radius: var(--tandem-r-1);
    cursor: pointer;
    font: inherit;
    font-size: var(--tandem-text-md);
    line-height: 1;
    color: var(--tandem-fg-muted);
  }
  .tab-close::after {
    content: "";
    position: absolute;
    inset: -3px -2px;
  }
  .tab-close:hover {
    color: var(--tandem-error);
  }
  .tab-close-fade {
    position: absolute;
    top: 0;
    bottom: 0;
    right: 23px;
    width: 12px;
    background: linear-gradient(to right, transparent, var(--tab-bg));
    pointer-events: none;
  }
  /* Reveal (close + fade in, indicator out): one state on the pill, read by
     each layer. Not :focus-within: a mouse click focuses the pill, which would
     pin the close open on every tab you have clicked. (The pill's own
     :focus-visible does follow a drag cancelled with Escape, below: that tab
     is then keyboard-focused, and shows its close like any other.) A tab
     being dragged or renamed never reveals: the close would sit over the
     rename input's end and take a click meant for the caret. Siblings of a
     dragged tab need no rule, since the drag holds pointer capture and hover
     follows the capture target. */
  .tab-pill:not([data-lifted="true"], [data-renaming="true"]):is(
      :hover,
      :focus-visible,
      :has(button:focus-visible)
    ) {
    --tab-reveal: 1;
    --tab-close-events: auto;
  }
  /* No hover to reveal it with (touch): the close shows all the time, and the
     unsaved dot moves beside it, over the fade, rather than being hidden. The
     same rules twice, as a media query and a selector can't share one. */
  @media (hover: none) {
    .tab-pill:not([data-lifted="true"], [data-renaming="true"]) {
      --tab-reveal: 1;
      --tab-close-events: auto;
    }
    /* Through the pill, to outrank the base rules that come later. */
    .tab-pill .save-indicator {
      right: 23px;
      z-index: 1;
      opacity: 1;
    }
  }
  :global(html[data-finger]) .tab-pill:not([data-lifted="true"], [data-renaming="true"]) {
    --tab-reveal: 1;
    --tab-close-events: auto;
  }
  :global(html[data-finger]) .tab-pill .save-indicator {
    right: 23px;
    z-index: 1;
    opacity: 1;
  }
  .tab-close,
  .tab-close-fade,
  .save-indicator {
    transition: opacity var(--a30-chrome) var(--tandem-ease-out);
  }
  .tab-close,
  .tab-close-fade {
    opacity: var(--tab-reveal, 0);
  }
  .tab-close {
    pointer-events: var(--tab-close-events, none);
  }
  .save-indicator {
    opacity: calc(1 - var(--tab-reveal, 0));
  }
  /* The pill had no app-level focus style, so a keyboard interaction fell
     through to Chromium's default ring — a heavy black outline that reads as an
     error state on this surface. A30 made that visible: pointerdown focuses the
     tab, and cancelling the drag with Escape flips :focus-visible on, so the
     ring lands on the tab you just watched fly home.

     Deliberately far quieter than the house ring, and quieter than the `+` pill
     beside it (DocumentTabs `.tab-add-pill`, which uses the full
     `--tandem-accent`): a tab is chrome you look past, not a control you aim
     at, and the ring's most common trigger is cancelling a drag — a moment
     where a loud outline reads as an error report on an action that succeeded.
     Picked from four rendered candidates (accent / accent-border / border /
     1px accent-border) rather than chosen on paper.

     TWO KNOWN TRADES, both made deliberately with the alternatives on screen
     (Bryan, 2026-07-31) — do not "fix" either without asking:

     1. CONTRAST. `--tandem-border` is the *quietest* of the four and sits well
        under the 3:1 WCAG 1.4.11 asks of a focus indicator. `--tandem-accent`
        (~4:1) is the conformant value; `--tandem-accent-border` (~1.4:1) is the
        middle option. The E2E below pins whichever token is in force, so moving
        between them is one line here and one there.
        Narrower than it looks, though: `index.html`'s `forced-colors: active`
        block remaps `--tandem-border` to `CanvasText`, so under Windows High
        Contrast this ring is the maximum-contrast foreground automatically. The
        quiet version reaches only users who have NOT asked the OS for high
        contrast — which is why the token indirection matters here and a
        hardcoded colour would have been the wrong shape even at the same hue.
     2. SHARED COLOUR WITH THE ACTIVE TAB. This is the same token the active
        pill uses for its own border (see `tabStyle` above), so a focused
        inactive tab and the active tab are close in colour. They stay
        separable by geometry rather than hue: this is 2px at a 1px OFFSET
        (outside the pill), the active border is 1px ON it.

     What it must NOT become: `outline: none`, or a blur() on the Escape path.
     Both were tried — blurring leaves activeElement on BODY (measured, not
     assumed), stripping the indicator at the exact moment the user reached for
     the keyboard and taking Alt+Arrow reorder with it.

     The 1px offset is a constraint, not taste: 3px total reach against the
     scroller's 6px padding clears the pill without meeting the
     `overflow-y: hidden` edge that clips the drag lift's shadow. */
  [role="tab"]:focus-visible {
    outline: 2px solid var(--tandem-border);
    outline-offset: 1px;
  }

  @media (forced-colors: active) {
    .tab-pill {
      forced-color-adjust: auto;
      --tab-bg: Canvas !important;
      background: Canvas !important;
      border-color: ButtonText !important;
    }
    .tab-pill[data-active="true"] {
      --tab-bg: ButtonFace !important;
      background: ButtonFace !important;
      outline: 2px solid Highlight;
      outline-offset: 0;
    }
    .tab-pill:focus-visible {
      outline-color: Highlight;
      outline-offset: 1px;
    }
    /* #2665: the hint dot is a fill, which forcing would repaint as Canvas and
       erase; paint it in the forced text colour instead. */
    .tab-owner-badge[data-hint]::after {
      forced-color-adjust: none;
      background: CanvasText;
    }
    /* Forcing drops the fade's gradient, so the close carries the pill's own
       colour and the × never draws over the name's last glyphs. */
    .tab-close {
      background: var(--tab-bg);
    }
  }

  /* A2 (#798): the indicator never shifts the tab as it swaps between the
     unsaved dot, the save-confirm check, and empty. Since #2665 it is
     absolutely placed in the pill's 12px right padding rather than a flex
     slot, and the hover-revealed close button takes its place. */
  .save-indicator {
    position: absolute;
    top: 0;
    bottom: 0;
    right: 0;
    width: 12px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    line-height: 1;
    pointer-events: none;
  }
  .save-indicator .dot {
    color: var(--tandem-warning);
  }
  .save-indicator .saved-check {
    color: var(--tandem-success);
    font-size: 11px;
    /* Class-referenced keyframe — Svelte rewrites both names under scoping, so
       no :global needed here (unlike an inline-style animation reference). */
    animation: tab-save-confirm 600ms var(--tandem-ease-out);
  }
  @keyframes tab-save-confirm {
    0% {
      opacity: 0;
      transform: scale(0.4);
    }
    30% {
      opacity: 1;
      transform: scale(1);
    }
    70% {
      opacity: 1;
      transform: scale(1);
    }
    100% {
      opacity: 0;
      transform: scale(0.9);
    }
  }
  /* Dual reduced-motion guard: OS-level media query AND the in-app body class
     (the body class MUST be :global — a scoped body selector gets hashed and
     silently fails, the A9 bite). */
  @media (prefers-reduced-motion: reduce) {
    .save-indicator .saved-check {
      animation: none;
    }
  }
  :global(body.tandem-reduce-motion) .save-indicator .saved-check {
    animation: none;
  }
</style>
