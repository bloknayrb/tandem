<script lang="ts">
import { onDestroy, untrack } from "svelte";
import type { ActivityItem } from "../hooks/useNotifications.svelte";
import { emptyUnfold, rowEnter, rowOut } from "../panels/cardMotion.js";
import { escapeIsClaimed, modalDialogOpen } from "../utils/escape-owner";
import "../panels/morphTiming.css";
import { resolveActivityAction } from "./activityActions.js";
import { formatActivityMessage, relativeTime, SEVERITY_GLYPHS } from "./activityCenter.js";

interface Props {
  items: ActivityItem[];
  open: boolean;
  onToggle: () => void;
  onDismiss: (id: string) => void;
  onClear: () => void;
  // Required (AppDialogs is the only consumer): a row's action button is shown when
  // resolveActivityAction(item) is non-null, so an optional/forgotten handler
  // would render a silently-dead button.
  onAction: (item: ActivityItem) => void;
  // JS transitions escape BOTH the CSS `@media (prefers-reduced-motion)` query and
  // the `body.tandem-reduce-motion` class, so the setting has to be threaded in and
  // handed to `motionOff()` — the same contract every other cardMotion consumer uses.
  reduceMotion: boolean;
}

let { items, open, onToggle, onDismiss, onClear, onAction, reduceMotion }: Props = $props();

let shellEl = $state<HTMLDivElement | null>(null);
let pillEl = $state<HTMLButtonElement | null>(null);

// Dismiss the non-modal tray on the earliest pointer signal so an outside
// target still receives its own click. The shell contains both the expanded
// body and its pill, which prevents the pill's pointerdown from closing and
// its subsequent click from immediately reopening the tray.
$effect(() => {
  if (!open) return;
  const handlePointerDown = (event: PointerEvent): void => {
    const target = event.target;
    if (!(target instanceof Node) || shellEl?.contains(target)) return;
    onToggle();
  };
  const handleKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape") return;
    // Yield to a modal dialog: a keyboard-opened Settings (Ctrl+,) leaves the
    // tray open beneath it, and swallowing Escape here closed the hidden tray
    // instead of the dialog on screen (see escape-owner.ts).
    if (modalDialogOpen() || escapeIsClaimed(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    onToggle();
    queueMicrotask(() => pillEl?.focus());
  };
  document.addEventListener("pointerdown", handlePointerDown, true);
  window.addEventListener("keydown", handleKeyDown, true);
  return () => {
    document.removeEventListener("pointerdown", handlePointerDown, true);
    window.removeEventListener("keydown", handleKeyDown, true);
  };
});

const total = $derived(items.length);
// Newest-first (A14): the store APPENDS (`[...activity, item]`), so reverse at the
// render boundary. Reversing in the store instead would invert cap eviction
// (`next.shift()` drops the oldest) and `loadActivity`'s `.slice(-CAP)`.
const rows = $derived([...items].reverse());
// Highest-severity-wins: error outranks warning outranks info, else idle.
// Drives the shell tint + LED state (was `pillClass` pre-A23 single-shell morph).
// MUST stay `$derived.by` — a plain const would freeze at mount and the LED
// would never re-color as severities change.
const shellSeverity = $derived.by(() => {
  if (items.some((i) => i.severity === "error")) return "has-error";
  if (items.some((i) => i.severity === "warning")) return "has-warning";
  if (items.some((i) => i.severity === "info")) return "has-info";
  return "idle";
});

// Relative-time clock: tick every 30s so row labels age without a fresh event.
let now = $state(Date.now());
const clock = setInterval(() => {
  now = Date.now();
}, 30_000);

// Cascade-on-open (A23). `.tray-inner` is conditionally rendered, so the rows mount
// fresh on every open and the rowSlideUp @keyframes fire on mount.
//
// The cascade is anchored to a SNAPSHOT of the ids present at the moment `open`
// flips, not to `:nth-child` as it was before A14. Two reasons, both of which the
// old selector got wrong the instant rows could arrive or leave mid-window:
//   1. A row mounting during the window inherited a delay of up to 1090ms measured
//      from ITS OWN mount, so it sat at opacity:0 (`both` fill) for over a second.
//   2. Newest-first insertion puts a new row at index 0 and shifts every sibling's
//      :nth-child — and outroing rows are still counted by those selectors.
// A row absent from the snapshot gets no `.cascade-row`, so it takes `in:rowEnter`
// instead. That separation also keeps the CSS animation and Svelte's WAAPI
// transition off the same element: both drive opacity/transform, the script-side
// one wins while it runs, and its `animation.cancel()` at the end would hand the
// element back to a still-delayed rowSlideUp holding opacity:0 — fade in, blink
// out, slide in again.
const CASCADE_SLIDE_Y = [240, 160, 84, 16, 8, 6];
// The 540ms lead is `--morph-p1` (340) + `--morph-cascade` (200), declared at
// morphTiming.css:32-34: rows start once the shell has finished widening and the body
// has revealed. This array hardcodes that sum rather than reading the tokens back —
// nothing here calls getComputedStyle, unlike DocumentTabs' morphCollapseMs(). So
// retuning P1 desyncs this silently; the two have to be changed together.
const CASCADE_DELAY_MS = [540, 650, 760, 870, 980, 1090];
const cascadeStep = (i: number) => Math.min(i, CASCADE_SLIDE_Y.length - 1);

let cascadeOrder = $state<string[]>([]);
let prevOpen = false; // plain latch — NOT $state (read+write in the effect would self-trigger)
let cascadeTimer: ReturnType<typeof setTimeout> | undefined;

// Badge-pop gating. `.tray-inner` (and everything below it, including the
// `{#each}`) is destroyed and recreated every time the tray closes/reopens —
// that structure is load-bearing for the row-level `in:`/`out:` transitions
// (see the `.tray-list` comment below) and is NOT something this fix touches.
// But it means the badge span for an already-coalesced row (count > 1) gets a
// fresh DOM node on every reopen too, and a CSS animation that's unconditional
// on mount would replay every time — a false "this just happened" signal for a
// row that hasn't changed since the user last looked.
//
// This Map is declared at component-instance scope, NOT inside the `{#each}`,
// so it survives the tray-body remount: AppDialogs.svelte mounts `<ActivityTray>`
// unconditionally (only `open` toggles which markup renders inside it), so
// this same Map instance lives across every close/reopen. Keyed by item id,
// which `coalesceActivity` (useNotifications.svelte.ts) keeps stable across a
// row's whole coalesced life, not just across mounts.
const lastPoppedCount = new Map<string, number>();

// True only the FIRST time this (id, count) pair is observed — i.e. a genuine
// coalesce bump. Re-renders/remounts with an unchanged count (tray reopen,
// unrelated state churn) return false. Called from a `{@const}` inside the
// per-row `{#key item.count}` block, so it runs once per block instantiation;
// idempotent for a stable pair, so re-evaluating it is harmless.
function shouldPopBadge(id: string, count: number): boolean {
  if (lastPoppedCount.get(id) === count) return false;
  lastPoppedCount.set(id, count);
  return true;
}

// `$effect.pre`, not `$effect`: a post-render effect would land after the rows have
// already painted, so the inline --slide-y / animation-delay would be missing on
// frame 1 and the cascade would start a frame late.
$effect.pre(() => {
  if (open && !prevOpen) {
    // untrack: the snapshot must not re-run when items change, only on the open edge.
    cascadeOrder = untrack(() => rows.map((r) => r.id));
    if (cascadeTimer) clearTimeout(cascadeTimer);
    cascadeTimer = setTimeout(() => {
      cascadeOrder = [];
    }, 1800); // last row lands ~1510ms; window covers it
  } else if (!open && prevOpen) {
    cascadeOrder = [];
    if (cascadeTimer) {
      clearTimeout(cascadeTimer);
      cascadeTimer = undefined;
    }
  }
  prevOpen = open;
});

// Prune popped-count bookkeeping for ids no longer in the activity list
// (dismissed row / clear-all) so `lastPoppedCount` doesn't grow across a
// session's full coalesce history. Runs regardless of `open` — `items` is
// live at component-instance scope.
$effect(() => {
  const liveIds = new Set(items.map((i) => i.id));
  for (const id of lastPoppedCount.keys()) {
    if (!liveIds.has(id)) lastPoppedCount.delete(id);
  }
});

onDestroy(() => {
  clearInterval(clock);
  if (cascadeTimer) clearTimeout(cascadeTimer);
});
</script>

<div class="activity-anchor">
  <div bind:this={shellEl} class="activity-shell {shellSeverity}" class:open>
    <div class="tray-wrap">
      {#if open}
        <div class="tray-inner" id="activity-tray" role="region" aria-label="Activity" data-testid="activity-tray">
          <div class="tray-head">
            <span class="label">Activity</span>
            <span class="num">{total === 0 ? "No events" : `${total} event${total === 1 ? "" : "s"}`}</span>
            <span class="spacer"></span>
            {#if total > 0}
              <button type="button" data-testid="activity-clear-all" onclick={onClear}>Clear all</button>
            {/if}
          </div>
          <!--
            `.tray-list` is UNCONDITIONAL, and the empty state is a sibling rather
            than its `{:else}`. That is what makes the row lifecycle work at all: a
            branch swap tears down the `{#each}` block, and a local `out:` is not
            collected when an ANCESTOR block is destroyed — so with an `{:else}`,
            clear-all and dismissing the last row snapped instead of animating.
            Symmetrically, a local `in:` is skipped while its block is initializing,
            so re-creating the each block on 0→1 items ate the first arrival's
            entrance. Keeping the block alive fixes all three at once.
          -->
          <div class="tray-list">
            {#each rows as item (item.id)}
              {@const action = resolveActivityAction(item)}
              {@const ci = cascadeOrder.indexOf(item.id)}
              <div
                class="toast-row {item.severity}"
                class:cascade-row={ci >= 0}
                style:--slide-y={ci >= 0 ? `${CASCADE_SLIDE_Y[cascadeStep(ci)]}px` : null}
                style:animation-delay={ci >= 0 ? `${CASCADE_DELAY_MS[cascadeStep(ci)]}ms` : null}
                data-testid={`activity-row-${item.id}`}
                in:rowEnter={{ reduceMotion }}
                out:rowOut={{ reduceMotion }}
              >
                <span class="glyph">
                  <span class="console-event-label" hidden>{item.severity === "info" ? "Notice" : item.severity}</span>
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.7"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    {#each SEVERITY_GLYPHS[item.severity] as d (d)}
                      <path {d} />
                    {/each}
                  </svg>
                </span>
                <div class="body">
                  <div class="msg-row">
                    <span class="msg">{formatActivityMessage(item)}</span>
                    {#if item.count > 1}
                      <!--
                        `{#key}` so the badge REMOUNTS on each increment. Coalescing
                        keeps the row's id and slot, so the keyed each preserves node
                        identity and nothing else about a repeat event moves — without
                        a remount the pop keyframe could only ever play once (on the
                        1→2 mount) and every later increment would be a silent text swap.

                        The remount alone is not sufficient to gate the pop, though:
                        `.tray-inner` (and this whole `{#each}`) also remounts on every
                        tray close/reopen, with `item.count` unchanged. The `.pop` class
                        is the actual trigger — `shouldPopBadge` (component-scoped, so it
                        survives that remount) only returns true the first time THIS
                        (id, count) pair is seen, so a reopen with no new coalesce mounts
                        a fresh node without `.pop` and plays no animation.
                      -->
                      {#key item.count}
                        {@const pop = shouldPopBadge(item.id, item.count)}
                        <span class="badge" class:pop>×{item.count}</span>
                      {/key}
                    {/if}
                    <span class="ts">{relativeTime(item.timestamp, now)}</span>
                  </div>
                  {#if action}
                    <button
                      type="button"
                      class="action"
                      data-testid={`activity-action-${item.id}`}
                      onclick={() => onAction(item)}
                    >
                      <svg
                        width="11"
                        height="11"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M21 12a9 9 0 1 1-3-7" />
                        <path d="M21 4v5h-5" />
                      </svg>
                      {action.label}
                    </button>
                  {/if}
                </div>
                <button
                  type="button"
                  class="dismiss"
                  data-testid={`activity-dismiss-${item.id}`}
                  onclick={() => onDismiss(item.id)}
                  aria-label="Dismiss activity item"
                >
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M6 6l12 12" />
                    <path d="M6 18L18 6" />
                  </svg>
                </button>
              </div>
            {/each}
          </div>
          {#if total === 0}
            <div class="tray-empty" data-testid="activity-empty" in:emptyUnfold={{ reduceMotion }}>
              Nothing to report.
              <div class="sub">Saves, errors, and integration events appear here.</div>
            </div>
          {/if}
        </div>
      {/if}
    </div>

    <!--
      The pill row is the shell's always-visible bottom handle AND the toggle.
      No focus-return effect (unlike the M3 new-tab morph): this is a non-modal
      `role="region"`, toggled by this persistent button which is the close
      control and therefore already holds focus at close time. Adding focus
      management here would be dead code or would fight the natural focus.

      No aria-label: the name comes from the visible text ("No activity" /
      "Activity 3") and aria-expanded carries open/closed. An "Open activity
      tray" label omits the visible words, which fails WCAG 2.5.3 Label in Name
      (axe `label-content-name-mismatch`, on by default since axe-core 4.14).
    -->
    <button
      bind:this={pillEl}
      type="button"
      class="pill-row"
      data-testid="activity-pill"
      onclick={onToggle}
      aria-expanded={open}
      aria-controls={open ? "activity-tray" : undefined}
    >
      <span class="led"></span>
      {#if total === 0}
        <span>No activity</span>
      {:else}
        <span>Activity</span>
        <span class="count">{total}</span>
      {/if}
      <span class="spacer"></span>
      <span class="chev">
        <svg
          width="10"
          height="10"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </span>
    </button>
  </div>
</div>

<style>
  /* ════════════════════════════════════════════════════════
     ACTIVITY TRAY — single-shell morph (A23, #798 Phase 4)
     `.activity-shell` is the ONE element. `.tray-wrap` (the morphing body)
     sits ABOVE `.pill-row` (always-visible bottom handle / toggle). The shell
     is bottom-pinned absolute, so growing it taller makes the tray unfurl
     UPWARD while the pill stays put. Two-phase open: width+radius lead (P1),
     then max-height unfurls (P2, delayed P1). Close reverses the phase order.
     Timing tokens come from morphTiming.css, which also zeroes them under
     reduced motion — but that covers ONLY declarations whose timing is ENTIRELY
     `var(--morph-*)`, i.e. `.tray-wrap` and `.activity-shell.open .tray-wrap`.
     Every other transition in this file uses literal durations (or mixes
     literals into a token-driven shorthand, which token-zeroing covers only
     partly) and therefore carries its own dual reduced-motion guard —
     `:global(body.tandem-reduce-motion)` + `@media (prefers-reduced-motion)` —
     placed immediately after the rule it guards. The guard block at the BOTTOM
     of this file is an `animation` guard for three unrelated selectors; it is
     not transition coverage for anything. (#1530)
     ════════════════════════════════════════════════════════ */
  .activity-anchor {
    position: fixed;
    bottom: var(--tandem-space-3);
    right: var(--tandem-space-4);
    z-index: var(--tandem-z-popover);
    pointer-events: none;
  }

  .activity-shell {
    pointer-events: auto;
    position: absolute;
    bottom: 0;
    right: 0;
    /* Fixed pixel width closed so width transitions smoothly to 340. */
    width: 144px;
    background: var(--tandem-surface);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-pill);
    box-shadow: var(--c7-pill-shadow);
    /* No backdrop-filter: --tandem-surface (the background above) is opaque, so
       a blur behind it never shows. Mirrors the .tandem-floating-pill recipe. */
    display: flex;
    flex-direction: column;
    /* clip (not hidden) so it's not a scroll container (lesson #765). The clip
       edge must stay at the border box (no clip-margin): the full-width, square
       `.pill-row` hover background and the body content otherwise bleed past the
       rounded shell — clip-margin == part of the radius reads as corners poking
       out of the pill / a shaved open-tray corner. No focusable control here
       carries an edge-hugging outline ring to bleed past it. */
    overflow: clip;
    overflow-clip-margin: 0;
    transform-origin: bottom right;
    /* OPEN: width + radius lead; box-shadow trails by P1. */
    transition:
      width var(--morph-p1) var(--tandem-ease-out),
      border-radius var(--morph-p1) var(--tandem-ease-out),
      box-shadow var(--morph-p2) var(--tandem-ease-out) var(--morph-p1),
      border-color 280ms ease;
  }
  /* Reduced motion — MIXED shorthand. The width / border-radius / box-shadow
     terms are token-driven (morphTiming.css zeroes --morph-p1/--morph-p2), but
     `border-color 280ms ease` is a literal duration token-zeroing cannot reach.
     Guarding the WHOLE `transition` as `none` is the simplest correct fix: the
     token terms are already zero under reduced motion, so declaring the whole
     property `none` changes nothing for them. No `!important` — the guard
     repeats the target's selector verbatim and sits immediately after it, so it
     wins on source order. (When closed, the higher-specificity
     `.activity-shell:not(.open)` rule below governs; it carries its own guard.) */
  :global(body.tandem-reduce-motion) .activity-shell {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .activity-shell {
      transition: none;
    }
  }
  .activity-shell.open {
    width: 340px;
    border-radius: var(--tandem-r-5);
    box-shadow: var(--c7-pill-shadow), 0 12px 32px -10px rgba(0, 0, 0, 0.18);
    border-color: var(--tandem-border-strong);
  }
  /* CLOSE: max-height collapses first (.tray-wrap), THEN width + radius (delay P2). */
  .activity-shell:not(.open) {
    transition:
      width var(--morph-p1) var(--tandem-ease-out) var(--morph-p2),
      border-radius var(--morph-p1) var(--tandem-ease-out) var(--morph-p2),
      box-shadow 440ms ease-in,
      border-color 280ms ease var(--morph-p2);
  }
  /* Reduced motion — MIXED shorthand, and the worse half: `box-shadow 440ms`
     and `border-color 280ms` are literal DURATIONS. Zeroing --morph-p2 only
     zeroes their DELAY, not the duration. Whole `transition` to `none` for the
     same reason as above. The guard repeats the `:not(.open)` selector verbatim
     — a bare `.activity-shell` guard is (0,1,0) and would lose to this (0,2,0)
     rule. No `!important`: equal specificity, later in source order. */
  :global(body.tandem-reduce-motion) .activity-shell:not(.open) {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .activity-shell:not(.open) {
      transition: none;
    }
  }

  /* ── Pill row — always-on bottom edge of the shell + the toggle. ── */
  .pill-row {
    height: 26px;
    padding: 0 12px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    background: transparent;
    border: none;
    border-top: 1px solid transparent;
    font-family: var(--tandem-font-sans);
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg);
    cursor: pointer;
    transition: background 100ms ease, border-color 200ms ease 200ms;
    white-space: nowrap;
  }
  /* Reduced motion — literal durations; nothing zeroes them. No `!important`:
     a plain guard placed after its target wins on source order. */
  :global(body.tandem-reduce-motion) .pill-row {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .pill-row {
      transition: none;
    }
  }
  .activity-shell.open .pill-row {
    border-top-color: var(--tandem-border);
  }
  .pill-row:hover {
    background: var(--tandem-surface-sunk);
  }
  .pill-row:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: -2px;
  }
  .activity-shell.idle .pill-row {
    color: var(--tandem-fg-subtle);
    font-family: var(--tandem-font-mono);
  }
  .pill-row .led {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--tandem-fg-faint);
    transition: background 200ms ease;
    flex-shrink: 0;
  }
  /* Reduced motion — TRANSITION guard. The `animation` guard block at the
     bottom of this file also names `.pill-row .led`, but it guards `animation`
     only; this literal-duration `transition` is untouched by it. */
  :global(body.tandem-reduce-motion) .pill-row .led {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .pill-row .led {
      transition: none;
    }
  }
  .activity-shell.has-info .pill-row .led {
    background: var(--tandem-info);
  }
  .activity-shell.has-warning .pill-row .led {
    background: var(--tandem-warning);
    animation: ledpulse 1.6s ease-in-out infinite;
  }
  .activity-shell.has-error .pill-row .led {
    background: var(--tandem-error);
    animation: ledpulse 1.4s ease-in-out infinite;
  }
  @keyframes ledpulse {
    0%,
    100% {
      opacity: 1;
    }
    50% {
      opacity: 0.4;
    }
  }
  .pill-row .count {
    font-family: var(--tandem-font-mono);
    font-size: var(--tandem-text-2xs);
    font-weight: 600;
    padding: 1px 6px;
    border-radius: var(--tandem-r-pill);
    background: var(--tandem-surface-sunk);
    color: var(--tandem-fg-muted);
    border: 1px solid var(--tandem-border);
  }
  .activity-shell.has-error .pill-row .count {
    background: var(--tandem-error-bg);
    color: var(--tandem-error-fg-strong);
    border-color: var(--tandem-error-border);
  }
  .activity-shell.has-warning .pill-row .count {
    background: var(--tandem-warning-bg);
    color: var(--tandem-warning-fg-strong);
    border-color: var(--tandem-warning-border);
  }
  .pill-row .spacer {
    flex: 1;
    min-width: 8px;
  }
  .pill-row .chev {
    width: 14px;
    height: 14px;
    color: var(--tandem-fg-faint);
    transition: transform 220ms var(--tandem-ease-out);
    display: inline-grid;
    place-items: center;
    margin-left: 2px;
  }
  /* Reduced motion — `var(--tandem-ease-out)` is an EASING token, not a
     duration token: nothing zeroes the literal 220ms. */
  :global(body.tandem-reduce-motion) .pill-row .chev {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .pill-row .chev {
      transition: none;
    }
  }
  .activity-shell.open .pill-row .chev {
    transform: rotate(180deg);
  }

  /* ── Tray body — grows above the pill row. max-height drives Phase 2. ── */
  .tray-wrap {
    max-height: 0;
    overflow: clip;
    overflow-clip-margin: var(--tandem-space-2);
    transition: max-height var(--morph-p2) cubic-bezier(0.4, 0, 0.6, 1);
  }
  .activity-shell.open .tray-wrap {
    max-height: 400px;
    transition: max-height var(--morph-p2) var(--tandem-ease-out) var(--morph-p1);
  }
  .tray-inner {
    display: flex;
    flex-direction: column;
  }

  .tray-head {
    display: flex;
    align-items: center;
    padding: 10px 12px 8px;
    gap: 8px;
  }
  .tray-head .label {
    font-family: var(--tandem-font-mono);
    font-size: var(--tandem-text-2xs);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--tandem-fg-faint);
  }
  .tray-head .num {
    font-family: var(--tandem-font-mono);
    font-size: var(--tandem-text-2xs);
    color: var(--tandem-fg-muted);
  }
  .tray-head .spacer {
    flex: 1;
  }
  .tray-head button {
    font-family: var(--tandem-font-sans);
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg-muted);
    background: transparent;
    border: none;
    border-radius: var(--tandem-r-2);
    padding: 2px 8px;
    cursor: pointer;
    transition: background 100ms, color 100ms;
  }
  /* Reduced motion — literal durations. */
  :global(body.tandem-reduce-motion) .tray-head button {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .tray-head button {
      transition: none;
    }
  }
  .tray-head button:hover {
    background: var(--tandem-surface-sunk);
    color: var(--tandem-fg);
  }
  .tray-head button:focus-visible,
  .toast-row .action:focus-visible,
  .toast-row .dismiss:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }

  .tray-list {
    max-height: 288px;
    overflow-y: auto;
    /* `overflow-y: auto` alone leaves overflow-x computing to `auto`, and rowOut's
       8px rightward swipe exceeds the 6px right padding below — which would make
     the list horizontally scrollable without showing a scrollbar. */
    overflow-x: clip;
    -webkit-mask-image: linear-gradient(
      to bottom,
      transparent 0,
      black 12px,
      black calc(100% - 12px),
      transparent 100%
    );
    mask-image: linear-gradient(
      to bottom,
      transparent 0,
      black 12px,
      black calc(100% - 12px),
      transparent 100%
    );
    padding: 4px 6px 8px;
  }
  .tray-list::-webkit-scrollbar {
    display: none;
  }
  /* The list is always rendered now (see the markup comment), so collapse its
     padding when it holds nothing — otherwise 12px of dead space sits above the
     empty state. `:empty` stops matching while rows are outroing, which is what
     we want: the padding holds until they are actually gone. */
  .tray-list:empty {
    padding: 0;
  }

  /* Cascade-on-open: rows rise from the pill into their stacked positions. The top
     row (farthest from the bottom-anchored pill, and after A14 the NEWEST) travels
     furthest and lands first, each next ~110ms later. `--slide-y` and the delay are
     written inline from a snapshot index taken when the tray opens — NOT from
     :nth-child, which mis-assigned both as soon as rows could arrive or leave
     mid-window (see the script). `--slide-y` is read inside the @keyframes (we
     animate `transform`, not the property itself), so no @property registration
     is needed. */
  .toast-row.cascade-row {
    animation: rowSlideUp 420ms var(--tandem-ease-out) both;
  }
  @keyframes rowSlideUp {
    from {
      opacity: 0;
      transform: translateY(var(--slide-y, 24px));
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }

  .tray-empty {
    padding: 20px 14px 24px;
    text-align: center;
    font-family: var(--tandem-font-sans);
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg-subtle);
  }
  .tray-empty .sub {
    font-family: var(--tandem-font-sans);
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg-faint);
    margin-top: 4px;
  }

  .toast-row {
    display: flex;
    gap: 10px;
    padding: 10px 10px 10px 8px;
    border-radius: var(--tandem-r-4);
    position: relative;
    transition: background 120ms ease;
  }
  /* Reduced motion — literal duration. */
  :global(body.tandem-reduce-motion) .toast-row {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .toast-row {
      transition: none;
    }
  }
  .toast-row:hover {
    background: var(--tandem-surface-sunk);
  }
  /* Gap on the row ITSELF, not `.toast-row + .toast-row { margin-top }`. An
     adjacent-sibling rule puts a leaving row's gap on the row that FOLLOWS it — a
     node the exit transition cannot style — so the 2px snapped back at splice time,
     and under newest-first every arrival (always a top insert) hit that case. Owning
     its own bottom margin means the gap collapses with the row, and no sibling's
     margin ever changes. `geometry()` already measures marginBottom, so `rowEnter`/
     `rowOut` animate it for free. The trailing 2px on the last row is absorbed by
     `.tray-list`'s 8px bottom padding. */
  .toast-row {
    margin-bottom: 2px;
  }
  .toast-row .glyph {
    flex: 0 0 auto;
    width: 22px;
    height: 22px;
    border-radius: var(--tandem-r-3);
    display: inline-grid;
    place-items: center;
  }
  .toast-row.info .glyph {
    background: color-mix(in srgb, var(--tandem-info) 14%, transparent);
    color: var(--tandem-info);
  }
  .toast-row.warning .glyph {
    background: color-mix(in srgb, var(--tandem-warning) 18%, transparent);
    color: var(--tandem-warning);
  }
  .toast-row.error .glyph {
    background: color-mix(in srgb, var(--tandem-error) 18%, transparent);
    color: var(--tandem-error);
  }
  .toast-row .body {
    flex: 1;
    min-width: 0;
  }
  .toast-row .msg-row {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    font-family: var(--tandem-font-sans);
    font-size: var(--tandem-text-sm);
    line-height: 1.4;
    color: var(--tandem-fg);
  }
  /* `min-width: 0` lets this flex item shrink below its min-content width, but on
     its own that only permits the SHRINK — it grants the text no place to break.
     Activity messages routinely end in a filesystem path
     ("Claude restarting in C:\Users\…\com.tandem.editor\sample"), which is one
     unbroken word: no space, and `\` is not a break opportunity. So the line
     rendered at its full min-content width and spilled out of the row, where the
     shell's `overflow: clip` sheared it mid-character (#1269).

     `anywhere` rather than `break-word` because the two differ exactly where it
     matters here: `anywhere` also shrinks the min-content contribution, so the
     row can never demand more width than the 340px shell has, while `break-word`
     leaves the intrinsic size at the unbroken word and only relocates the
     overflow. Standard property alone — lightningcss owns any prefixing (see the
     two-pipeline rule in CLAUDE.md). */
  .toast-row .msg {
    font-weight: 500;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .toast-row .action {
    margin-top: 6px;
    font-family: var(--tandem-font-sans);
    font-size: var(--tandem-text-xs);
    font-weight: 500;
    height: 22px;
    padding: 0 10px;
    border-radius: var(--tandem-r-pill);
    background: transparent;
    border: 1px solid var(--tandem-border-strong);
    color: var(--tandem-fg);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    transition: background 100ms, border-color 100ms;
  }
  /* Reduced motion — literal durations. */
  :global(body.tandem-reduce-motion) .toast-row .action {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .toast-row .action {
      transition: none;
    }
  }
  .toast-row .action:hover {
    background: var(--tandem-surface-sunk);
    border-color: var(--tandem-fg-faint);
  }
  .toast-row .ts {
    margin-left: auto;
    font-family: var(--tandem-font-mono);
    font-size: var(--tandem-text-2xs);
    color: var(--tandem-fg-faint);
    white-space: nowrap;
    padding-top: 1px;
    align-self: flex-start;
  }
  /* Coalescing keeps the row's id and slot, so a repeat event moves nothing — the
     ×N badge is the only place it can register. Remounted per increment via
     `{#key item.count}` so this replays instead of firing once on the 1→2 mount.
     The animation itself lives on the `.pop` modifier, NOT the base class: the
     badge span also remounts on every tray close/reopen (ancestor teardown, see
     the markup comment), and `.pop` is only applied by the script when
     `shouldPopBadge` confirms this is a genuinely new count — a reopen with no
     new coalesce mounts a plain `.badge` with no animation. */
  .toast-row .badge {
    font-family: var(--tandem-font-mono);
    font-size: var(--tandem-text-2xs);
    font-weight: 600;
    padding: 1px 6px;
    border-radius: var(--tandem-r-pill);
    border: 1px solid transparent;
  }
  .toast-row .badge.pop {
    animation: badgePop 240ms var(--tandem-ease-out);
  }
  @keyframes badgePop {
    0% {
      transform: scale(1);
    }
    40% {
      transform: scale(1.18);
    }
    100% {
      transform: scale(1);
    }
  }
  .toast-row.info .badge {
    background: var(--tandem-info-bg);
    color: var(--tandem-info-fg-strong);
    border-color: var(--tandem-info-border);
  }
  .toast-row.warning .badge {
    background: var(--tandem-warning-bg);
    color: var(--tandem-warning-fg-strong);
    border-color: var(--tandem-warning-border);
  }
  .toast-row.error .badge {
    background: var(--tandem-error-bg);
    color: var(--tandem-error-fg-strong);
    border-color: var(--tandem-error-border);
  }
  .toast-row .dismiss {
    align-self: flex-start;
    width: 18px;
    height: 18px;
    border-radius: var(--tandem-r-2);
    background: transparent;
    border: none;
    color: var(--tandem-fg-faint);
    cursor: pointer;
    display: inline-grid;
    place-items: center;
    opacity: 0;
    transition: opacity 100ms, background 100ms, color 100ms;
  }
  /* Reduced motion — literal durations. */
  :global(body.tandem-reduce-motion) .toast-row .dismiss {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .toast-row .dismiss {
      transition: none;
    }
  }
  .toast-row:hover .dismiss,
  .toast-row .dismiss:focus-visible {
    opacity: 0.9;
  }
  .toast-row .dismiss:hover {
    background: var(--tandem-surface-sunk);
    color: var(--tandem-fg);
    opacity: 1;
  }

  /* Reduced motion — ANIMATION guard only. This block covers the three
     @keyframes animations below and nothing else; transitions are guarded
     per-rule, each immediately after the rule it guards (see the header
     comment). Dual guard (OS pref + in-app body class).
     `!important` is required: the LED's `animation` lives on the 4-class severity
     selector `.activity-shell.has-error .pill-row .led`, which outranks any guard
     selector on specificity — so we must force it (matches the bundle's
     d1-toasts.css reduce-motion rule). Without it the LED keeps pulsing under
     reduced-motion (WCAG 2.2.2). */
  @media (prefers-reduced-motion: reduce) {
    .pill-row .led,
    .toast-row.cascade-row,
    .toast-row .badge {
      animation: none !important;
    }
  }
  :global(body.tandem-reduce-motion) .pill-row .led,
  :global(body.tandem-reduce-motion) .toast-row.cascade-row,
  :global(body.tandem-reduce-motion) .toast-row .badge {
    animation: none !important;
  }
</style>
