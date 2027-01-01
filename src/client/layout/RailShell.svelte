<script lang="ts">
/**
 * One side rail's frame: the width-animated shell, the floating shadow, the
 * full layer with its edge-click collapse strip, and the drag strip that sits
 * between the rail and the editor. It holds no state and runs no effect: App
 * owns the pin and resize state, `rail-float.svelte.ts` the hover-float state,
 * all passed in as props, and the panel content
 * and the peek layer arrive as snippets, so elements App writes there keep its
 * style scope (child components keep their own). Everything here that names a class also has its rule in this file's
 * style block; that is why the shell, the full layer, the edge strip and the
 * drag strip are one component and not four.
 */
import type { Snippet } from "svelte";
import { isHoverPointer } from "../editor/proximity";
import type { DragResizeState } from "../hooks/useDragResize.svelte";
import { PANEL_MAX_WIDTH, PANEL_MIN_WIDTH } from "../panel-layout";

let {
  side,
  label,
  visible,
  animating,
  floating,
  floatClosing,
  pinSnap,
  drag,
  showEdge = true,
  onToggle,
  onEnter,
  onLeave,
  onFocusIn,
  onFocusOut,
  onTransitionEnd,
  children,
  peek,
}: {
  side: "left" | "right";
  /** The landmark's accessible name. */
  label: string;
  /** Pinned open. False is the 14px collapsed sliver. */
  visible: boolean;
  animating: boolean;
  /** Painted over the editor: hover reveal, or the right rail's chat reveal. */
  floating: boolean;
  floatClosing: boolean;
  pinSnap: boolean;
  /** Read through the object in the markup, never destructured: its fields are live. */
  drag: DragResizeState;
  /** The edge-click collapse strip. The Console theme's left rail has none. */
  showEdge?: boolean;
  onToggle: () => void;
  onEnter: () => void;
  onLeave: () => void;
  onFocusIn: () => void;
  onFocusOut: (e: FocusEvent) => void;
  onTransitionEnd: (e: TransitionEvent) => void;
  /** The panel content, inside the full layer. */
  children: Snippet;
  /** The peek layer, after the full layer. */
  peek: Snippet;
} = $props();

const STEP = 16;
const BIG_STEP = 80;
/** A finger that taps can still move the strip this much. */
const TAP_SLOP_PX = 3;

/** A finger can't hover: its tap opens the panel, and a hover reveal on top of that would
    open it twice. Leaving stays a mouse event, because a tap elsewhere sends one. */
function onPointerEnter(e: PointerEvent) {
  if (isHoverPointer(e.pointerType)) onEnter();
}

/** For a finger the strip also lies over the document's side padding, where a heading's
    fold arrow can hang. A tap there is for the arrow; only a drag is for the strip.
    Looked up where the finger came down: Chromium moves a tap's click some px, toward
    the middle of what it takes as its target, and that can be off the arrow. The press
    says what pointer it was: in WebKit the click may not. */
const pressed = { x: 0, y: 0, travel: 0, byFinger: false };
function onHandlePointerDown(e: PointerEvent) {
  drag.handleResizeStart(e);
  if (!e.isPrimary || e.button !== 0) return;
  pressed.x = e.clientX;
  pressed.y = e.clientY;
  pressed.travel = 0;
  pressed.byFinger = !isHoverPointer(e.pointerType);
}
/** Not the panel's width, which stands still at its widest and narrowest. */
function onHandlePointerMove(e: PointerEvent) {
  if (e.isPrimary) pressed.travel = Math.max(pressed.travel, Math.abs(e.clientX - pressed.x));
}
function onHandleClick() {
  if (!pressed.byFinger || pressed.travel > TAP_SLOP_PX) return;
  const [, ...beneath] = document.elementsFromPoint(pressed.x, pressed.y);
  beneath[0]?.closest("button")?.click();
}

function onHandleKeydown(e: KeyboardEvent) {
  let delta: number | null = null;
  if (e.key === "ArrowRight" || e.key === "ArrowUp") delta = STEP;
  else if (e.key === "ArrowLeft" || e.key === "ArrowDown") delta = -STEP;
  else if (e.key === "PageUp") delta = BIG_STEP;
  else if (e.key === "PageDown") delta = -BIG_STEP;
  else if (e.key === "Home") delta = PANEL_MIN_WIDTH - drag.width;
  else if (e.key === "End") delta = PANEL_MAX_WIDTH - drag.width;
  if (delta !== null) {
    e.preventDefault();
    e.stopPropagation();
    // No keyup counterpart: handleResizeStep persists the width on each step.
    drag.handleResizeStep(delta);
  }
}
</script>

<!-- The drag strip is a sibling of the shell, on the editor's side of it: before
     the right rail, after the left one. It exists only while the rail is pinned. -->
{#if side === "right" && visible}{@render resizeHandle()}{/if}
<!-- svelte-ignore a11y_no_static_element_interactions -->
<!-- The mouse/focus handlers are a pointer-only reveal enhancement; the
     real controls (peek strip, edge-collapse, panel contents) are
     focusable buttons, and keyboard users pin via Alt+Shift+Arrow. -->
<div
  class="rail-shell rail-shell-{side}"
  role="complementary"
  aria-label={label}
  class:collapsed={!visible}
  class:animating
  class:dragging={drag.dragging}
  class:rail-floating-chrome={floating || floatClosing}
  class:floating={floating}
  class:float-closing={floatClosing}
  class:pin-snap={pinSnap}
  data-testid={floating ? (side === "left" ? "rail-float-left" : "rail-float-right") : undefined}
  style={visible ? `width: ${drag.width}px;` : ""}
  onpointerenter={onPointerEnter}
  onmouseleave={onLeave}
  onfocusin={onFocusIn}
  onfocusout={onFocusOut}
  ontransitionend={onTransitionEnd}
>
  {#if floating || floatClosing}
    <div
      class="rail-float-shadow rail-float-shadow-{side}"
      style={`width: ${drag.width}px;`}
      aria-hidden="true"
    ></div>
  {/if}
  <div
    data-testid={side === "left" ? "left-outline-rail" : undefined}
    class="rail-full rail-full-{side}"
    style={`width: ${drag.width}px;`}
  >
    <!-- The strip comes first in the right rail and last in the left one. -->
    {#if showEdge && side === "right"}{@render edgeCollapse()}{/if}
    {@render children()}
    {#if showEdge && side === "left"}{@render edgeCollapse()}{/if}
  </div>
  {@render peek()}
</div>
{#if side === "left" && visible}{@render resizeHandle()}{/if}

{#snippet resizeHandle()}
  <!-- The cancelled mousedown keeps the focus where it was. Cancelling the pointerdown
       instead would drop the mousedown that closes an open menu. -->
  <div
    data-testid={side === "left" ? "left-panel-resize-handle" : "panel-resize-handle"}
    class="rail-resize-handle"
    role="slider"
    aria-orientation="horizontal"
    aria-label={side === "left" ? "Resize left panel" : "Resize right panel"}
    aria-valuenow={Math.round(((drag.width - PANEL_MIN_WIDTH) / (PANEL_MAX_WIDTH - PANEL_MIN_WIDTH)) * 100)}
    aria-valuemin={0}
    aria-valuemax={100}
    tabindex="0"
    onpointerdown={onHandlePointerDown}
    onpointermove={onHandlePointerMove}
    onmousedown={(e) => e.preventDefault()}
    onclick={onHandleClick}
    onkeydown={onHandleKeydown}
  ></div>
{/snippet}

<!-- Edge-click collapse zone: full-height 12px strip at the outer edge of
     the rail. Both rails run edge-to-edge top-to-bottom; the grip bar inside
     is vertically centered. The right rail's scrollbar shares the outer edge
     — a known minor conflict; the strip stays narrow so a Windows scrollbar
     (~17px) remains grabbable from the inside half. Sibling of panel content
     (not a parent) so descendant clicks never bubble in. -->
{#snippet edgeCollapse()}
  <!-- Not in the Tab sequence: keyboard users have Alt+Shift+Arrow for
       the same action, and tab-reachable edge zones would push other
       focusable elements past the tab-traversal budget. -->
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    class={`panel-edge-collapse panel-edge-collapse-${side}`}
    data-testid={`panel-edge-collapse-${side}`}
    role="button"
    tabindex="-1"
    aria-label={side === "left" ? "Hide left panel" : "Hide right panel"}
    onclick={onToggle}
  ></div>
{/snippet}

<style>
  /* #1396: the editor row's vertical clearance, declared ONCE for the rail
     shell AND for the drag strip that sits beside it. Both are flex items of
     the same row, which declares no `align-items` and so stretches them (the
     initial `normal` resolves to stretch — don't go looking for the keyword,
     and note that adding one explicitly would change this rule's premise).
     Under stretch an item's margins inset its stretched cross size, so while
     only the shell carried these two margins, the 4px strip stretched the FULL
     row height and its hover tint painted well past the rail at both ends.

     One rule, two consumers, deliberately: the bottom inset is
     density-dependent, so a hardcoded copy on the strip would desync at two
     densities out of three, and any second declaration desyncs the moment
     either token moves. A third consumer may join this selector list; it must
     never get its own copy.
     Pinned by tests/design-system-impl/rail-clearance-contract.test.ts. */
  .rail-shell,
  .rail-resize-handle {
    margin-top: var(--tandem-rail-top-clearance, 0);
    margin-bottom: var(--tandem-status-clearance-total, 60px);
  }
  /* Always-mounted dual-layer rail. The shell owns width + chrome (bg, inner
     radius, side shadow) + the hover-grow; its two children (`.rail-full` via
     the data-testid divs in markup, and `.rail-peek` via PeekStrip) are
     absolute layers display-toggled by the `collapsed` class. Expanded width
     is set inline (`width: <dragWidth>px`); the collapsed width + hover-grow
     live here so the CSS `:hover` rule can win (an inline width would not be
     overridable). overflow:hidden clips the 28px peek button to a 14px sliver
     at rest. Its vertical extent comes from the shared rule above, not here. */
  .rail-shell {
    position: relative;
    flex-shrink: 0;
    overflow: hidden;
    background: var(--tandem-surface-muted);
    /* #798: ease the open/close width + the side shadow. The collapse-side
       display:none of `.rail-full` is deferred by the `.animating` flag (JS)
       so the content clips away with the width instead of popping. */
    transition:
      width 360ms cubic-bezier(0.22, 1, 0.36, 1),
      box-shadow 280ms cubic-bezier(0.22, 1, 0.36, 1);
  }
  /* The drag strip between a rail and the editor. Everything here used to be an
     inline `style` attribute plus two inline JS handlers for the hover tint;
     both moved into the stylesheet for #1396, because the clearance the strip
     was missing has to come from the shared rule above and a clearance copied
     into a string literal is precisely the desync that rule exists to prevent.
     So: vertical extent from the shared rule, horizontal box + chrome here.
     Declared BEFORE the reduce-motion blocks on purpose (see their comment).

     On a 4px strip the `:focus-visible` FILL is the focus indicator and the
     outline is the redundant half, not the other way round: a 2px inset outline
     on a 4px element degenerates to a fill anyway, and the outward half of an
     outset one can be over-painted on the right — that strip precedes
     `.rail-shell-right` in DOM at the same z-index, so the rail's opaque
     background and side shadow win. The accent fill is unconditionally visible
     and distinct from the border-strong hover tint. */
  .rail-resize-handle {
    position: relative;
    z-index: var(--tandem-z-base);
    flex-shrink: 0;
    width: 4px;
    background: transparent;
    cursor: col-resize;
    /* A finger or a pen on the strip drags it and never scrolls. */
    touch-action: none;
    transition: background 0.15s;
  }
  /* A finger needs more than 4px. While one is in use (`data-finger`, input-mode.ts) the
     strip reaches over the editor's side padding, and never over its own panel, whose
     buttons start at the edge in the Console theme. A mouse gets that padding back with
     its first move: the scroll bar, the wheel and text selection all need it. The level
     is above the Pages view that covers the text (2), and below a floating panel. */
  :global(html[data-finger]) .rail-resize-handle {
    z-index: 3;
  }
  :global(html[data-finger]) .rail-resize-handle::before {
    content: "";
    position: absolute;
    inset: 0 0 0 calc(-1 * min(var(--tandem-space-5), 20px));
  }
  :global(html[data-finger]) .rail-shell-left + .rail-resize-handle::before {
    inset: 0 calc(-1 * min(var(--tandem-space-5), 20px)) 0 0;
  }
  .rail-resize-handle:hover {
    background: var(--tandem-border-strong);
  }
  .rail-resize-handle:focus-visible {
    background: var(--tandem-accent);
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }
  /* Reduce motion: snap (the JS path likewise skips the `animating` flag so
     `.rail-full` drops to display:none synchronously). The :global body class
     mirrors the OS query but also honours the in-app reduceMotion setting; the
     media-query rule wins by SOURCE ORDER (equal specificity to the base), the
     body-class rule by added specificity — both override the base transition.
     The drag strip's colour crossfade is guarded here too (#1396): it shipped
     unguarded only because an inline style was structurally unreachable by
     these rules, not because it was meant to ignore the setting. */
  @media (prefers-reduced-motion: reduce) {
    .rail-shell,
    .rail-resize-handle {
      transition: none;
    }
  }
  :global(body.tandem-reduce-motion) .rail-shell,
  :global(body.tandem-reduce-motion) .rail-resize-handle {
    transition: none;
  }
  /* z-index lifts the pinned rail above the editor column. Both rails are
     z:auto flex items of the same row as the editor-scroll, and the editor is
     later in DOM — so without this its opaque background paints OVER the rail's
     outset side-shadow, clipping it dead at the panel's inside edge ("cut off
     by the editor"). The floating state bumps to --tandem-z-rail-float (5); this
     is the pinned/collapsed baseline, shared by both rails. */
  .rail-shell-left,
  .rail-shell-right {
    /* Same token as .rail-resize-handle, deliberately: the strip's
       :focus-visible comment reasons from the two being EQUAL (so DOM order
       decides the paint). A literal here would make that a coincidence between
       two values authored 80 lines apart. */
    z-index: var(--tandem-z-base);
  }
  .rail-shell-left {
    border-radius: 0 var(--tandem-rail-inner-radius, 14px) var(--tandem-rail-inner-radius, 14px) 0;
    box-shadow: var(--tandem-rail-shadow-left);
  }
  .rail-shell-right {
    border-radius: var(--tandem-rail-inner-radius, 14px) 0 0 var(--tandem-rail-inner-radius, 14px);
    box-shadow: var(--tandem-rail-shadow-right);
  }
  .rail-shell.collapsed {
    width: 14px;
    cursor: pointer;
  }
  /* Float→pin: snap the shell to the floated width for the commit frame so the
     panel stays put instead of replaying the 14→full open from collapsed. */
  .rail-shell.pin-snap {
    transition: none;
  }
  /* #1426: the drag writes `width` continuously, and the 360ms ease above animates
     every one of those writes — so the rendered width trails the width the drag set
     (measured: inline 375px against an offsetWidth of 325, converging only ~360ms
     after release), and the strip slides out from under the pointer. #798's ease is
     for open/close, not for direct manipulation.

     NOTE on the reduce-motion guards above: this rule OUTRANKS the `@media` one
     (two classes to its one) but LOSES to `:global(body.tandem-reduce-motion)
     .rail-shell`, which adds an element to two classes. So neither source order nor
     specificity is what keeps reduce-motion users safe here — all three rules simply
     declare the same value. Anything other than `transition: none` on this rule would
     silently override the `@media` guard. */
  .rail-shell.dragging {
    transition: none;
  }
  /* Width-grow is :hover ONLY — never :focus-within. The peek strip is
     tabindex="-1", so its only focus path is the inert restoration focus that
     focusToggleTarget() applies after a keyboard collapse (preserving Tab
     position). Per #859 that restoration focus must be visually inert; a
     :focus-within widen would silently expand the sliver 14→28px on collapse
     with no user hover — the exact bug #859 fixed. The PeekStrip's own
     affordances (chevron/label/tick reveal) are likewise scoped to :hover.
     Gated off when hover-reveal is on: there, hovering floats the full panel
     instead, and a 14→28px in-flow grow would nudge the editor first. */
  :global(body:not(.tandem-rail-hover-reveal)) .rail-shell.collapsed:hover {
    width: 28px;
  }
  /* The full layer fills the shell, anchored to the shell's inside edge (left
     rail → right side, right rail → left side). Only the expanded width is
     dynamic (set inline); the static box + the display:none-when-collapsed
     (load-bearing: kills the scroll-pop + drops children from the Tab order)
     live here, driven by the `collapsed` class already on the shell. */
  .rail-full {
    position: absolute;
    inset-block: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .rail-full-left {
    right: 0;
  }
  .rail-full-right {
    left: 0;
  }
  .rail-shell.collapsed .rail-full {
    display: none;
  }
  /* Collapse animation: keep `.rail-full` displayed while the width transition
     runs so it clips away smoothly; the JS clears `animating` on transitionend,
     restoring the at-rest display:none. (0,4,0) beats the display:none above. */
  .rail-shell.collapsed.animating .rail-full {
    display: flex;
  }
  /* Hover-reveal float: the shell stays 14px in flow (editor unmoved), but it
     stops clipping so its `.rail-full` paints OVER the editor at the real drag
     width. The anchor flips to the window edge and the panel extends inward.
     `.rail-floating-chrome` is present for BOTH the open (`.floating`) and the
     retreat (`.float-closing`) phases — same chrome, reverse slide — so every
     structural rule below keys on it; only the animation rules distinguish the
     two phases. */
  .rail-shell.rail-floating-chrome {
    overflow: visible;
    z-index: var(--tandem-z-rail-float);
  }
  /* `display: flex` here has the SAME specificity as the `.collapsed .rail-full`
     display:none above and wins by SOURCE ORDER — this rule must stay AFTER it.
     (The `.collapsed.animating` rule outranks both on specificity.) */
  /* The shell normally owns the panel background, but when floating it stays a
     14px sliver — so the full-width floating panel must paint its OWN opaque
     surface, or the 14px collapsed shell shows through as a minimized-rail strip
     down the edge (and the editor shows behind the rest). Matches the shell bg.
     overflow:hidden (inherited from the base `.rail-full`) is KEPT so panel
     content clips to the rounded corner — the directional drop shadow is cast by
     a separate `.rail-float-shadow` layer instead, because an outset box-shadow
     on this element would be clipped by that same overflow on the rounded side. */
  .rail-shell.rail-floating-chrome .rail-full {
    display: flex;
    background: var(--tandem-surface-muted);
  }
  /* Drop-shadow layer for the floating panel: an empty, transparent, content-free
     sibling painted BEHIND `.rail-full` (earlier in DOM) at the same bounds. It
     carries the directional box-shadow so the shadow renders unclipped (it has no
     overflow:hidden of its own and nothing to clip), while `.rail-full` keeps its
     overflow clip for the rounded content. Grows with the panel via the same
     reveal keyframe; pointer-transparent so it never eats clicks. */
  .rail-float-shadow {
    position: absolute;
    inset-block: 0;
    pointer-events: none;
  }
  .rail-shell-left.rail-floating-chrome .rail-float-shadow-left {
    left: 0;
    border-radius: 0 var(--tandem-rail-inner-radius, 14px) var(--tandem-rail-inner-radius, 14px) 0;
    box-shadow: var(--tandem-rail-shadow-left);
  }
  .rail-shell-right.rail-floating-chrome .rail-float-shadow-right {
    right: 0;
    border-radius: var(--tandem-rail-inner-radius, 14px) 0 0 var(--tandem-rail-inner-radius, 14px);
    box-shadow: var(--tandem-rail-shadow-right);
  }
  /* Floating panels must read as the same rail, not a square overlay: match the
     extended shell's rounded inner corner and slide out from the window edge with
     the shell's open easing/duration (#798), per-side because each slides toward
     the editor from its own edge. */
  .rail-shell-left.rail-floating-chrome .rail-full-left {
    right: auto;
    left: 0;
    border-radius: 0 var(--tandem-rail-inner-radius, 14px) var(--tandem-rail-inner-radius, 14px) 0;
  }
  .rail-shell-right.rail-floating-chrome .rail-full-right {
    left: auto;
    right: 0;
    border-radius: var(--tandem-rail-inner-radius, 14px) 0 0 var(--tandem-rail-inner-radius, 14px);
  }
  /* Slide IN on float, OUT on retreat — the panel and its shadow move together.
     The leaving slide uses `forwards` so the panel holds off-screen at the end
     instead of snapping back to translateX(0) for the frames before the JS drops
     the `float-closing` flag (which then returns `.rail-full` to display:none). */
  .rail-shell-left.floating .rail-full-left,
  .rail-shell-left.floating .rail-float-shadow-left {
    animation: tandem-rail-float-slide-left 360ms cubic-bezier(0.22, 1, 0.36, 1);
  }
  .rail-shell-right.floating .rail-full-right,
  .rail-shell-right.floating .rail-float-shadow-right {
    animation: tandem-rail-float-slide-right 360ms cubic-bezier(0.22, 1, 0.36, 1);
  }
  .rail-shell-left.float-closing .rail-full-left,
  .rail-shell-left.float-closing .rail-float-shadow-left {
    animation: tandem-rail-float-slide-out-left 300ms cubic-bezier(0.64, 0, 0.78, 0) forwards;
  }
  .rail-shell-right.float-closing .rail-full-right,
  .rail-shell-right.float-closing .rail-float-shadow-right {
    animation: tandem-rail-float-slide-out-right 300ms cubic-bezier(0.64, 0, 0.78, 0) forwards;
  }
  /* The 14px peek sliver would otherwise poke through the floating panel's
     inside edge (PeekStrip paints after `.rail-full` in DOM). */
  .rail-shell.rail-floating-chrome :global(.peek-strip) {
    display: none;
  }
  /* Hide the edge-collapse grab handle while floating: its 1.5px accent bar
     reads as a stray minimized-rail sliver against the editor, and "collapse"
     is the wrong verb for a floated panel (clicking the zone PINS). The 12px
     hit zone stays clickable — only the visual bar + hover tint are dropped. */
  .rail-shell.rail-floating-chrome .panel-edge-collapse::before {
    display: none;
  }
  .rail-shell.rail-floating-chrome .panel-edge-collapse:hover {
    background: transparent;
  }
  /* Slide the floating panel out from the window edge, as if the collapsed
     sliver itself slid open: the panel translates in as a rigid body from behind
     its own edge (the left rail from the left, the right rail from the right)
     rather than wiping open in place. The leading edge carries the drop shadow
     with it, and the row's overflow:hidden clips the still-tucked portion so it
     reads as emerging from the edge. translateX (unlike the old clip-path wipe)
     never clips the box-shadow, so no inset padding is needed. */
  @keyframes tandem-rail-float-slide-left {
    from {
      transform: translateX(-100%);
    }
    to {
      transform: translateX(0);
    }
  }
  @keyframes tandem-rail-float-slide-right {
    from {
      transform: translateX(100%);
    }
    to {
      transform: translateX(0);
    }
  }
  /* Retreat: the reverse of the open slide — the panel tucks back behind its own
     edge. `forwards` (on the rule) holds it there until the JS drops the flag. */
  @keyframes tandem-rail-float-slide-out-left {
    from {
      transform: translateX(0);
    }
    to {
      transform: translateX(-100%);
    }
  }
  @keyframes tandem-rail-float-slide-out-right {
    from {
      transform: translateX(0);
    }
    to {
      transform: translateX(100%);
    }
  }
  /* Reduced motion: no slide either way. The JS retreat path is already gated on
     the in-app reduceMotion setting (it never enters `float-closing`); these
     cover the OS-level query independently as defense in depth. */
  @media (prefers-reduced-motion: reduce) {
    .rail-shell.rail-floating-chrome .rail-full,
    .rail-shell.rail-floating-chrome .rail-float-shadow {
      animation: none;
    }
  }
  :global(body.tandem-reduce-motion) .rail-shell.rail-floating-chrome .rail-full,
  :global(body.tandem-reduce-motion) .rail-shell.rail-floating-chrome .rail-float-shadow {
    animation: none;
  }

  .panel-edge-collapse {
    position: absolute;
    width: 12px;
    top: 0;
    bottom: 0;
    cursor: pointer;
    z-index: 1;
    background: transparent;
    transition: background 140ms ease;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .panel-edge-collapse::before {
    content: "";
    width: 1.5px;
    height: 28px;
    background: var(--tandem-border-strong);
    border-radius: 1px;
    opacity: 0.55;
    transition: opacity 140ms ease, height 140ms ease, background 140ms ease;
  }
  .panel-edge-collapse:hover::before {
    opacity: 1;
    height: 36px;
    background: var(--tandem-accent);
  }
  .panel-edge-collapse-left {
    left: 0;
  }
  .panel-edge-collapse-right {
    right: 0;
  }
  .panel-edge-collapse:hover {
    background: var(--tandem-accent-bg);
  }
  /* tabindex="-1": never reachable via Tab, so the only focus paths are the
     keyboard-toggle restoration helper (focusToggleTarget) and a mouse click
     — neither warrants a keyboard-style focus ring. The restoration focus
     follows a keydown, so :focus-visible matches and would draw a lingering
     blue ring after Alt+Shift+Arrow toggles (#859). Suppress the ring; the
     :hover background still signals the zone on pointer interaction. */
  .panel-edge-collapse:focus-visible {
    outline: none;
  }
  /* Reduce motion (#1425): both `.panel-edge-collapse` and its `::before` bar
     were unguarded. `::before`'s `height` change is real motion, not a colour
     crossfade — the stronger obligation of the two (it's why the issue named
     it specifically). Grouped in one block, matching this file's own
     `.rail-shell, .rail-resize-handle` pairing above — that grouping is the
     precedent, NOT ScrollPill.svelte: it guards `.scroll-pill-thumb::before`
     alone, because its base `.scroll-pill-thumb` deliberately declares no
     transition at all (opacity/transform are written there every frame — see
     its own comment). Both halves genuinely carry one here, so both are named.
     Same specificity-vs-source-order shape as `.rail-tab`
     (RailTab.svelte): `.panel-edge-collapse:hover::before` (above) is higher-specificity
     but declares no `transition` of its own today, so it isn't racing this
     guard — it would need to join both halves below if that ever changes. */
  @media (prefers-reduced-motion: reduce) {
    .panel-edge-collapse,
    .panel-edge-collapse::before {
      transition: none;
    }
  }
  :global(body.tandem-reduce-motion) .panel-edge-collapse,
  :global(body.tandem-reduce-motion) .panel-edge-collapse::before {
    transition: none;
  }
</style>
