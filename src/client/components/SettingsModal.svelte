<script lang="ts" module>
// The one import path for callers, pages and tests. The definitions live in
// `src/client/settings/`, which the pages can import without a cycle.
export {
  SETTINGS_TAB_IDS,
  type SettingsTab,
  type SettingsTabContext,
  type SettingsTabId,
} from "../settings/ids";
</script>

<script lang="ts">
import { onMount, tick, untrack } from "svelte";
import { ACP_ENABLED } from "../../shared/acp/contract";
import { scrollFade } from "../actions/scrollFade.svelte";
import { isTauriRuntime } from "../cowork/cowork-helpers";
import { createAppInfo } from "../hooks/useAppInfo.svelte";
import type { TandemSettings } from "../hooks/useTandemSettings.svelte";
import {
  SETTINGS_SECTIONS,
  type SettingsSectionId,
  type SettingsTarget,
  sectionExists,
} from "../settings/destinations";
import { createHelpActions } from "../settings/help-actions.svelte";
import type { SettingsTab, SettingsTabContext } from "../settings/ids";
import { provideSettingsNav } from "../settings/nav";
import { createSectionJump } from "../settings/section-jump";
import { DEFAULT_SETTINGS_TABS } from "../settings/tabs";
import { modalDialogOpen } from "../utils/escape-owner";
import { focusablesWithin, trapTab } from "../utils/focus-trap";
import { activationKeydown } from "../utils/keyboard-activate";
import LiveRegion from "./LiveRegion.svelte";
import SettingsReadonlyBanner from "./SettingsReadonlyBanner.svelte";
import SettingsSidebar, { SYNC_TEXT } from "./SettingsSidebar.svelte";

const HEADING_ID = "tandem-settings-modal-heading";

interface Props {
  open: boolean;
  onClose: () => void;
  settings: TandemSettings;
  onUpdate: (partial: Partial<TandemSettings>) => void;
  returnFocusEl?: HTMLElement | null;
  /**
   * Trigger element to exempt from click-outside dismissal. The modal
   * container is exempted automatically.
   */
  triggerEl?: HTMLElement | null;
  connected?: boolean;
  reconnectAttempts?: number;
  /**
   * Optional override for the tabs list. Defaults to `DEFAULT_SETTINGS_TABS`.
   * Wave 2 lands additional tabs additively via this prop.
   */
  tabs?: SettingsTab[];
  /**
   * Optional initial tab id. The modal applies this once on open transition
   * (closed → open) so subsequent re-opens with a new value swap tabs.
   * Unknown ids are ignored.
   */
  initialTabId?: string | null;
  /** The section of `initialTabId` to land on, applied with it. */
  initialSectionId?: SettingsSectionId | null;
  /**
   * Push a transient toast notification, forwarded to every tab via
   * `SettingsTabContext.notify`. Default is a noop so existing callers
   * (and unit-test mounts) keep working without rewiring.
   */
  notify?: (severity: "info" | "warning" | "error", message: string) => void;
  /**
   * Re-arm the getting-started checklist for replay (clears the completed flag
   * and every tick). Wired to `useTutorial().restartTutorial` in App.svelte. The
   * "Replay tutorial" button calls this AFTER `POST /api/replay-tutorial` has
   * restored the welcome text and reset the seeds (#2605), passing the reset
   * seed ids, then closes the modal so the (now-active) checklist strip is visible.
   */
  onReplayTutorial?: (resetSeedIds: readonly string[]) => void;
}

let {
  open,
  onClose,
  settings,
  onUpdate,
  returnFocusEl = null,
  triggerEl = null,
  connected = false,
  reconnectAttempts = 0,
  tabs = DEFAULT_SETTINGS_TABS,
  initialTabId = null,
  initialSectionId = null,
  notify = () => {},
  onReplayTutorial,
}: Props = $props();

let modalEl: HTMLDivElement | undefined = $state();
let scrollerEl: HTMLDivElement | undefined = $state();
let pageNameEl: HTMLHeadingElement | undefined = $state();
let hamburgerEl: HTMLButtonElement | undefined = $state();
let sidebar: SettingsSidebar | undefined = $state();
let contentEl: HTMLElement | undefined = $state();
const appInfo = createAppInfo(() => open);
const help = createHelpActions({
  appInfo,
  page: () => (open ? activeTabId : null),
  onClose: () => onClose(),
  notifyError: (message) => notify("error", message),
  onReplayTutorial: () => onReplayTutorial,
});
// W9: narrow-viewport sidebar drawer. At <860px the sidebar collapses out
// of the grid into a drawer below the top bar, toggled by its sections button.
// Reset to closed each time the modal opens.
let narrowSidebarOpen = $state(false);
$effect(() => {
  if (open) narrowSidebarOpen = false;
});

const jump = createSectionJump({ dialog: () => modalEl, scroller: () => scrollerEl });
let requestedSection = $state<SettingsSectionId | null>(null);

/**
 * The section to look for, or `null` when the page in use cannot hold it: a
 * caller's own component under a stock id has none of the stock headings.
 */
function sectionOn(tab: SettingsTab, section: SettingsTarget["section"]) {
  if (!section || SETTINGS_SECTIONS[section].page !== tab.id) return null;
  const stock = DEFAULT_SETTINGS_TABS.find((t) => t.id === tab.id);
  return stock?.component === tab.component ? section : null;
}

/** Whether a link to the section would land on it. */
function canReach(section: SettingsSectionId): boolean {
  const tab = resolvedTabs.find((t) => t.id === SETTINGS_SECTIONS[section].page);
  if (!tab || !sectionOn(tab, section)) return false;
  return sectionExists(section, {
    desktop: isTauriRuntime(),
    consoleTheme: settings.theme === "console",
    managedAgents: ACP_ENABLED,
  });
}
provideSettingsNav({ goTo: (target) => void goTo(target), canReach });

/** Every move inside the dialog: the sidebar, a link, an outside request. */
function goTo(target: SettingsTarget, onMissing?: () => void): boolean {
  const tab = resolvedTabs.find((t) => t.id === target.page);
  if (!tab) return false;
  const section = sectionOn(tab, target.section);
  const changesPage = tab.id !== activeTabId;
  jump.cancel();
  activeTabId = tab.id;
  requestedSection = section;
  narrowSidebarOpen = false;
  if (section) void jump.to(section, onMissing);
  else if (changesPage) {
    // In a short window the whole content pane scrolls instead of the body.
    for (const el of [scrollerEl, contentEl]) if (el) el.scrollTop = 0;
  }
  return section !== null;
}

/** A sidebar click. A closing drawer takes its button away, so focus moves on. */
function goToPage(id: string): void {
  const drawerCloses = isNarrow && narrowSidebarOpen;
  goTo({ page: id });
  if (drawerCloses) void tick().then(() => pageNameEl?.focus({ preventScroll: true }));
}

/** Opening the drawer hands focus to the current page's entry in it. */
function toggleDrawer(): void {
  narrowSidebarOpen = !narrowSidebarOpen;
  if (narrowSidebarOpen) void tick().then(() => narrowSidebarOpen && sidebar?.focusCurrent());
}

// Track the 860px breakpoint via matchMedia so we can mark the closed drawer
// `inert` — without that, the off-canvas nav buttons remain in the tab order
// and a11y tree, dropping focus off-screen at narrow widths.
let isNarrow = $state(false);
$effect(() => {
  if (typeof window === "undefined" || !window.matchMedia) return;
  const mql = window.matchMedia("(max-width: 860px)");
  isNarrow = mql.matches;
  const onChange = (e: MediaQueryListEvent) => {
    isNarrow = e.matches;
    // Left open, it would come back over the page the next time the window narrows.
    if (!e.matches) narrowSidebarOpen = false;
  };
  mql.addEventListener("change", onChange);
  return () => mql.removeEventListener("change", onChange);
});
// The `change` handler above writes `$state` from a DOM event, which is the
// `state_unsafe_mutation` shape createCoalescingTick exists for — but not the
// hazard. MediaQueryList change events are dispatched from "update the
// rendering", never synchronously out of a Svelte render the way Tiptap
// re-enters through ProseMirror's dispatch, so no reaction can be active. The
// recovery below writes no state at all (focus is a DOM side-effect), so it is
// doubly out of scope.

// Last element that held focus *inside* the dialog. Maintained from a
// document-level `focusin` so it survives the blur we are about to detect —
// `document.activeElement` is already `<body>` by then.
let lastFocusedInside: HTMLElement | null = null;
$effect(() => {
  if (!open) return;
  lastFocusedInside = null;
  const onFocusIn = (e: FocusEvent) => {
    const target = e.target;
    lastFocusedInside =
      target instanceof HTMLElement && modalEl?.contains(target) ? target : null;
  };
  document.addEventListener("focusin", onFocusIn);
  return () => document.removeEventListener("focusin", onFocusIn);
});

/**
 * Re-home focus that the dialog itself dropped on `<body>`.
 *
 * Four reachable paths strand focus here, and none of them re-renders the
 * dialog in a way we could hook:
 *   - wide → narrow marks the sidebar `inert` (closed drawer), and the UA is
 *     required to blur inert content — same for closing the drawer from a nav
 *     click or Escape;
 *   - narrow → wide flips the hamburger to `display: none`;
 *   - Changelog / Read license terms / Replay tutorial `disabled` the button that was just
 *     activated, and on the error branch the dialog stays open around it;
 *   - a delete-confirm button removes the row it lives in, and
 *     `{#key activeTab.id}` destroys the whole tab body.
 * Until the next Tab press the dialog then held no focus at all: a keyboard or
 * screen-reader user had lost their place, and the next Tab restarted from the
 * top of the dialog. (Escape no longer depends on this — its handler acts
 * wherever focus is, because this recovery is not total: a control that
 * disables itself only briefly, such as working-directory Save during its
 * POST, is focusable again by the time the frame below runs, so it reads as
 * "not stranded" and focus stays on `<body>`.)
 *
 * The trigger is the *event that means this*, not a list of the paths above:
 * a `focusout` carrying no `relatedTarget` is the UA saying focus went
 * nowhere. Enumerating instead (the first cut keyed an `$effect` on `isNarrow`
 * / `narrowSidebarOpen`) covered the two reflow paths and silently missed the
 * other two, and every future path would have to remember to join the list.
 *
 * The test is DOM state, not a before/after sample: the element that last held
 * focus in here is no longer focusable. A user who moved focus away themselves
 * either landed on a real element (non-null `relatedTarget`, so we never even
 * run) or leaves `lastFocusedInside` still focusable, so we never steal focus
 * back from the page. Deliberately NOT gated on focus already sitting on
 * `<body>`: whether the UA has run its fixup yet is engine timing (Blink defers
 * it to a posted task), and the outcome is the same either way.
 */
function rehomeStrandedFocus(): void {
  if (!open || !modalEl) return;
  const stranded = lastFocusedInside;
  // The dialog container is a legitimate focus holder — it is `tabindex="-1"`,
  // it takes focus on open, and no restyle can make it unfocusable. But it can
  // never appear in `focusablesWithin(modalEl)` (a `querySelectorAll` of its
  // own descendants, and `[tabindex="-1"]` is excluded anyway), so without this
  // it reads as permanently stranded and we yank focus off the `aria-modal`
  // element one frame after every open.
  if (!stranded || stranded === modalEl) return;
  // Nor can the page's name or a section heading: `tabindex="-1"` again, and
  // focused on purpose. One that was hidden or removed is still stranded.
  if (
    stranded.matches("[data-settings-heading], [data-settings-page-name]") &&
    stranded.isConnected &&
    stranded.offsetParent !== null &&
    !stranded.closest("[inert]")
  ) {
    return;
  }
  // A DETACHED former child is still ours to recover — that is the
  // removed-row / destroyed-tab-body case, and `contains` is false for it.
  // A live element outside the dialog is not ours; leave it alone.
  if (stranded.isConnected && !modalEl.contains(stranded)) return;
  // Reads `offsetParent`, which forces a synchronous style/layout flush, so
  // this sees the post-restyle truth rather than the pre-resize one.
  const focusables = focusablesWithin(modalEl);
  if (focusables.includes(stranded)) return;
  const active = document.activeElement;
  // Focus already landed somewhere real inside the dialog — leave it there.
  if (active instanceof Node && active !== stranded && modalEl.contains(active)) return;
  // Semantic successor of whatever went away: at narrow widths the hamburger
  // owns the (now off-canvas) section list; at wide widths the section list is
  // back and the current tab is its live entry.
  const preferred = isNarrow ? hamburgerEl : sidebar?.currentButton();
  const target =
    preferred && focusables.includes(preferred) ? preferred : (focusables[0] ?? modalEl);
  target.focus();
}

let rehomeFrame: number | null = null;
$effect(() => {
  if (!open) return;
  // `modalEl` is deliberately not read at effect-evaluation time (that would
  // reopen the $state + bind:this loop) — the handler reads it untracked.
  // `focusout` bubbles, so a document listener sees every strand inside the
  // dialog, including one dispatched at an element the DOM has already
  // detached (verified in Chromium for inert, display:none, disabled and
  // removal — all four reach `document` with a null `relatedTarget`).
  const onFocusOut = (e: FocusEvent) => {
    if (e.relatedTarget) return; // focus went to a real element; nothing lost
    if (!lastFocusedInside) return; // focus was never ours to lose
    if (rehomeFrame !== null) return; // one recovery per burst
    // rAF, not a timeout, so a whole reflow's worth of blurs coalesces into a
    // single recovery inside the same frame budget. It is NOT what makes the
    // read post-restyle — animation-frame callbacks run *before* style and
    // layout; the `offsetParent` read inside `focusablesWithin` is what forces
    // that flush. What the frame does buy is letting the UA's own deferred
    // focus fixup land first.
    rehomeFrame = requestAnimationFrame(() => {
      rehomeFrame = null;
      rehomeStrandedFocus();
    });
  };
  document.addEventListener("focusout", onFocusOut);
  return () => {
    document.removeEventListener("focusout", onFocusOut);
    if (rehomeFrame !== null) {
      cancelAnimationFrame(rehomeFrame);
      rehomeFrame = null;
    }
  };
});

const resolvedTabs = $derived(tabs.length > 0 ? tabs : DEFAULT_SETTINGS_TABS);
// Kept as `$state` (not `$derived`) because user clicks must mutate it
// (see the nav button's `onclick` below). The default-seed only matters
// when the caller passes a custom `tabs` prop whose first id differs from
// "general"; the snap-effect below realigns activeTabId on every change
// to `activeTab.id` so the initial divergence flagged in PR #671 review
// can't surface — see comment above the $effect.
let activeTabId = $state<string>(DEFAULT_SETTINGS_TABS[0].id);
// Always settle on a tab that exists in the current registry — handles the
// case where a caller passes a tabs prop that omits the previously active id.
const activeTab = $derived(
  resolvedTabs.find((t) => t.id === activeTabId) ?? resolvedTabs[0],
);
const activeTabLabel = $derived(activeTab.label);

const syncState = $derived(
  connected ? "connected" : reconnectAttempts > 0 ? "reconnecting" : "disconnected",
);

// Forward-compat read-only: derived once here, threaded to every tab via
// the context. The hook's silent no-op in `updateSettings` is the
// load-bearing guard; `readOnly` exists so tabs can disable their write
// controls for honest affordance (see SettingsTabContext.readOnly).
const readOnly = $derived(settings._readOnly === true);

const tabContext = $derived<SettingsTabContext>({
  open,
  settings,
  onUpdate,
  connected,
  reconnectAttempts,
  readOnly,
  notify,
  help,
  requestedSection,
});

// Keep `activeTabId` in sync with the resolved tab. Two cases matter:
//   1. Initial mount with a custom `tabs` prop whose first id isn't
//      "general" — without this, `activeTabId` ("general") and
//      `activeTab.id` (first custom tab) diverge until the user clicks.
//   2. The caller swaps the `tabs` prop and the previously active id is
//      no longer present — `activeTab` falls back to `resolvedTabs[0]`;
//      this effect realigns `activeTabId` so `aria-current` matches.
// Guarded with an inequality check to avoid an infinite reactive loop.
$effect(() => {
  if (activeTab && activeTab.id !== activeTabId) {
    activeTabId = activeTab.id;
  }
});

// Focus management lives in the open-watching $effect below: Svelte runs
// effects on mount and again on every dependency change, so the same effect
// handles mount-with-open=true, every subsequent false→true transition, and
// the returnFocusEl?.focus() cleanup. modalEl is read inside untrack() to
// avoid the $state + bind:this + $effect reactive loop
// (feedback_svelte_state_bind_this_loop). The onMount block further down
// only owns the document-level Escape listener.

// Derived, so a parent re-supplying `open: true` is not a new opening: this
// effect moves focus and changes page.
const isOpen = $derived(open);
$effect(() => {
  if (!isOpen) return;
  // Reading modalEl inside untrack() avoids the reactive loop while still
  // letting us focus on each open->true transition. The initial target is read
  // here too, and only here: a later change to those props must not yank the
  // user off the page they went to. With a section to land on, its heading is
  // the only thing that takes focus; the container is the fallback.
  untrack(() => {
    const focusDialog = () => modalEl?.focus();
    const target = initialTabId ? { page: initialTabId, section: initialSectionId } : null;
    if (!target || !goTo(target, focusDialog)) focusDialog();
  });
  return () => {
    jump.cancel();
    requestedSection = null;
    returnFocusEl?.focus();
  };
});

// Click-outside dismissal. Exempts BOTH the trigger element AND the modal
// container (feedback_click_outside_exempt_menu). Using .contains() is safe
// here because the modal is rendered inline (no portal); if a future caller
// portals it, swap to `.closest()` per feedback_portal_breaks_contains.
$effect(() => {
  if (!open) return;
  const handler = (e: PointerEvent) => {
    const target = e.target as Node | null;
    if (!target) return;
    if (triggerEl?.contains(target)) return;
    // Toasts paint ABOVE modals (#2257), so a click on one lands outside this
    // dialog. Dismissing "Working folder saved." must not close Settings.
    if (target instanceof Element && target.closest("[data-testid='toast-container']")) return;
    if (modalEl && !modalEl.contains(target)) {
      onClose();
    }
  };
  // Defer to next tick so the click that opened the modal doesn't immediately
  // close it.
  const timer = setTimeout(() => document.addEventListener("pointerdown", handler), 0);
  return () => {
    clearTimeout(timer);
    document.removeEventListener("pointerdown", handler);
  };
});

// Escape close — registered once via onMount with a `document` listener so we
// stop propagation BEFORE window-level bubble handlers (App's annotation
// deselect, the shortcut dispatcher) react to the same Escape. The handler
// reads `open`, `modalEl`, and `onClose` through the closure (they're tracked
// $state / props), so we don't need to re-register on open changes.
// Specifically NOT wired via `$effect` with prop-reading cleanup — that's the
// v0.11.2 freeze pattern (feedback_svelte_prop_in_effect_cleanup) where
// reading a prop in cleanup gets the CURRENT value, causing null.off() retry
// storms.
//
// Escape closes Settings wherever focus is. It used to act only when the
// event target was inside the dialog, which made every way of stranding focus
// on `<body>` a way of making Escape do nothing — and `rehomeStrandedFocus`
// cannot catch them all: working-directory Save disables itself for the
// length of its POST, Blink blurs it to `<body>`, and on a fast POST the
// button is enabled again by the recovery frame, which then reads "nothing
// was lost". The page under the scrim is not a competing owner: it takes no
// pointer input (a pointerdown outside closes Settings) and the Tab trap
// keeps keyboard focus in here. The two page surfaces that listen for Escape
// in the window capture phase — and so ran first and swallowed it, with focus
// inside this dialog — the selection popup and the activity tray, yield
// while any modal is open (`modalDialogOpen`).
//
// What Settings does yield to is a layer ABOVE it, which owns Escape:
//   - an app-level modal opened over Settings (Help via its shortcut, which
//     is not gated on Settings), the file-open dialog (nor is Ctrl+O), or
//     the nested ModelEditModal. Help, the command palette and the file-open
//     dialog win by listening in the window capture phase and stopping the
//     event; ModelEditModal stops it on its own element. The check here is
//     the second line of defence for a layer that stops nothing but is still
//     in the DOM when this listener runs. (The integration wizard never
//     stacks: opening it closes Settings.) `modalDialogOpen`
//     (utils/escape-owner.ts) has why "another aria-modal is open" means
//     "something is above Settings", and the rule a layer must follow;
//   - a native `<select>` popup. The browser closes it on Escape and focus
//     stays on the select inside this dialog, so whether the engine also
//     dispatches the keydown to the page is the same question it was under
//     the old focus-inside rule; this change does not alter it;
//   - an in-dialog control that stops propagation for its own Escape
//     (ShortcutEditorList while recording), exactly as before.
// Toasts sit below the scrim (z 1100 vs 100000) and are not a layer above.
onMount(() => {
  const escapeHandler = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    if (!open || !modalEl) return;
    // Escape during IME composition cancels the composition, not the dialog.
    if (e.isComposing) return;
    // Not ours: leave the event untouched for the layer above.
    if (modalDialogOpen(modalEl)) return;
    e.stopPropagation();
    // W9: at narrow widths, Escape closes the drawer first instead of
    // killing the whole modal — matches drawer UX expectations.
    if (isNarrow && narrowSidebarOpen) {
      narrowSidebarOpen = false;
      return;
    }
    onClose();
  };
  document.addEventListener("keydown", escapeHandler);
  return () => document.removeEventListener("keydown", escapeHandler);
});

// Tab focus-trap — open-gated because focus wrap-around only matters while
// the modal is mounted and visible. Delegated to the shared helper, which
// re-queries on every Tab press and excludes both of the ways this dialog
// makes a control unfocusable: the closed narrow drawer is `inert` (it stays
// laid out, so a selector match alone would hand back a button whose `.focus()`
// is a silent no-op) and the hamburger is `display: none` at wide widths.
// The 860px breakpoint is what changes the focusable set — 640px only narrows
// the drawer (see the media queries below).
// The owner bail (#1778) is load-bearing here, not consistency dressing. This
// is the OUTER dialog in both reachable stacks — ModelEditModal renders inside
// this subtree, and the always-mounted CommandPalette opens over Settings via a
// `toggle-palette` dispatch that carries no `settingsModalOpen` gate — and it
// registers FIRST. `trapTab`'s recover branch fires whenever focus is outside
// ITS container, with no `defaultPrevented` check, so without this Settings
// yanks focus back on every Tab while the inner dialog dutifully defers.
$effect(() => {
  if (!open) return;
  const handler = (e: KeyboardEvent) => {
    const owner = (document.activeElement as Element | null)?.closest('[aria-modal="true"]');
    if (owner && owner !== modalEl && !modalEl?.contains(owner)) return;
    trapTab(e, modalEl ?? null);
  };
  window.addEventListener("keydown", handler);
  return () => window.removeEventListener("keydown", handler);
});

// Clear stale view-changelog / view-license / replay-tutorial errors when tab changes.
$effect(() => {
  activeTabId;
  untrack(() => help.clearErrors());
});
</script>

{#if open}
  <!--
    Scrim a11y: role="button" + tabindex="-1" + aria-label gives svelte-check
    a path it can verify without firing the noninteractive-click rule, while
    Escape (in the onMount handler above) covers the keyboard dismiss case.
    tabindex="-1" keeps the scrim out of the tab order so the focus trap
    inside .settings-modal still works correctly. Per PR #671 review.
  -->
  <div
    role="button"
    tabindex="-1"
    aria-label="Close settings"
    onclick={onClose}
    onkeydown={activationKeydown(onClose)}
    data-testid="settings-modal-scrim"
    style="position: fixed; inset: 0; background: color-mix(in srgb, var(--tandem-bg) 70%, transparent); z-index: var(--tandem-z-above-titlebar);"
  ></div>
  <div
    bind:this={modalEl}
    data-testid="settings-modal"
    role="dialog"
    aria-modal="true"
    aria-labelledby={HEADING_ID}
    tabindex={-1}
    class="settings-modal"
    data-narrow-sidebar-open={narrowSidebarOpen ? "true" : "false"}
  >
    <!-- Before both columns, so the drawer opens under it and never covers it.
         Not a <header>: inside a dialog that is a second banner landmark. -->
    <div class="settings-modal-bar">
      <button
        bind:this={hamburgerEl}
        type="button"
        class="settings-modal-narrow-hamburger"
        data-testid="settings-modal-narrow-hamburger"
        aria-label="Settings pages"
        aria-expanded={narrowSidebarOpen}
        onclick={toggleDrawer}
      >
        <svg
          aria-hidden="true"
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
        >
          <line x1="4" y1="7" x2="20" y2="7" />
          <line x1="4" y1="12" x2="20" y2="12" />
          <line x1="4" y1="17" x2="20" y2="17" />
        </svg>
      </button>
      <div id={HEADING_ID} class="settings-modal-sidebar-title">Settings</div>
      <button
        type="button"
        onclick={onClose}
        data-testid="settings-modal-close-btn"
        class="settings-modal-close"
        aria-label="Close settings"
      >
        ×
      </button>
    </div>
    <!-- Out here because the closed drawer is inert, which would silence it.
         The visible status in the drawer is therefore not a live region. -->
    <LiveRegion srOnly message={SYNC_TEXT[syncState]} data-testid="settings-modal-sync-announcer" />

    <div class="settings-modal-panes">
    <SettingsSidebar
      bind:this={sidebar}
      pages={resolvedTabs}
      currentId={activeTabId}
      onPick={goToPage}
      drawer={isNarrow}
      drawerOpen={narrowSidebarOpen}
      {syncState}
      version={appInfo.info?.version}
    />
    <section
      bind:this={contentEl}
      class="settings-modal-content"
      data-testid="settings-modal-content"
      inert={isNarrow && narrowSidebarOpen}
    >
      <h2
        bind:this={pageNameEl}
        class="settings-modal-content-title"
        tabindex="-1"
        data-settings-page-name
      >
        {activeTabLabel}
      </h2>

      {#if readOnly}
        <!-- Non-flexing row between the page name and the scroll body so every
             page shows it. -->
        <SettingsReadonlyBanner />
      {/if}

      <div
        bind:this={scrollerEl}
        class="settings-modal-content-body tandem-scroll-fade-y"
        use:scrollFade={"y"}
      >
        <div class="settings-modal-content-inner">
          {#key activeTab.id}
            <activeTab.component {...tabContext} />
          {/key}
        </div>
      </div>
    </section>
    </div>
  </div>
{/if}

<style>
  .settings-modal {
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: min(900px, calc(100vw - 32px));
    height: min(680px, calc(100vh - 32px));
    background: var(--tandem-surface);
    color: var(--tandem-fg);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-5);
    box-shadow: var(--tandem-shadow-3);
    /* One above the scrim's --tandem-z-above-titlebar so the dialog sits over
       its own backdrop. The above-titlebar tier clears the title bar's
       --tandem-z-titlebar lift (tauri-plugin-decorum's overlay); without it the
       title bar's tab strip would intercept clicks on the modal content. */
    z-index: calc(var(--tandem-z-above-titlebar) + 1);
    display: flex;
    flex-direction: column;
    outline: none;
    overflow: hidden;
  }

  .settings-modal-bar {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-3);
    flex-shrink: 0;
    min-height: 48px;
    padding: 0 var(--tandem-space-4) 0 var(--tandem-space-5);
    border-bottom: 1px solid var(--tandem-border);
  }

  /* Holds the drawer below the bar. */
  .settings-modal-panes {
    position: relative;
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: 220px minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
    overflow: hidden;
  }

  .settings-modal-sidebar-title {
    margin-right: auto;
    font-size: 16px;
    font-weight: 700;
    color: var(--tandem-fg);
  }

  .settings-modal-content {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }

  .settings-modal-content-title {
    flex-shrink: 0;
    margin: 0;
    padding: var(--tandem-space-4) var(--tandem-space-5) 0;
    font-size: 18px;
    font-weight: 700;
    color: var(--tandem-fg);
  }

  .settings-modal-content-title:focus {
    outline: none;
  }

  .settings-modal-content-title:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: -2px;
  }

  .settings-modal-close {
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

  .settings-modal-close:hover {
    color: var(--tandem-fg);
    background: var(--tandem-surface-sunk);
  }

  .settings-modal-close:focus-visible {
    color: var(--tandem-fg);
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }

  .settings-modal-content-body {
    flex: 1;
    overflow-y: auto;
    padding: var(--tandem-space-4) var(--tandem-space-5) var(--tandem-space-5);
  }

  .settings-modal-content-inner {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-5);
    max-width: 620px;
  }

  /* The quieter label pages use below a section's own heading
     (SettingsSection). `:global` so the class survives the scoping transform
     applied to page components. It sits on headings too, hence the full
     margin. */
  :global(.settings-section-label) {
    font-size: 11px;
    font-weight: 600;
    color: var(--tandem-fg);
    margin: 0 0 6px;
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }

  /* Shared helper-text style for tab bodies — pulls inline 10px hints out of
     individual tabs into a single typographic recipe matching the bundle's
     `.settings-hint` (11px / fg-subtle / line-height 1.4). Consumers keep any
     positional margins (margin-top/-bottom) inline since they vary by row. */
  :global(.settings-hint) {
    font-size: 11px;
    line-height: 1.4;
    color: var(--tandem-fg-subtle);
  }

  /* Buttons and links that act rather than set something. */
  :global(.settings-action) {
    display: inline-block;
    padding: 6px 12px;
    font: inherit;
    font-size: 13px;
    color: var(--tandem-fg);
    text-decoration: none;
    background: var(--tandem-surface-muted);
    border: 1px solid var(--tandem-border-strong);
    border-radius: var(--tandem-r-2);
    cursor: pointer;
  }
  :global(.settings-action:hover:not(:disabled)) {
    background: var(--tandem-surface-sunk);
  }
  :global(.settings-action:focus-visible) {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }
  :global(.settings-action:disabled) {
    opacity: 0.6;
    cursor: not-allowed;
  }
  :global(.settings-action-error) {
    margin: var(--tandem-space-1) 0;
    font-size: 11px;
    color: var(--tandem-error-fg-strong);
  }

  /* W9: narrow viewports collapse the persistent sidebar grid column into a
     slide-in drawer toggled by the sections button. The drawer is
     absolutely positioned so it overlays the content rather than pushing
     it; the hamburger button is hidden by default and shown here. */
  .settings-modal-narrow-hamburger {
    display: none;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    background: none;
    border: none;
    color: var(--tandem-fg-muted);
    cursor: pointer;
    border-radius: var(--tandem-r-3);
  }
  .settings-modal-narrow-hamburger:hover {
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg);
  }
  .settings-modal-narrow-hamburger:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }

  @media (max-width: 860px) {
    .settings-modal-panes {
      grid-template-columns: minmax(0, 1fr);
    }

    .settings-modal-narrow-hamburger {
      display: inline-flex;
    }

  }

  /* A short dialog has no height to spare for a fixed page name and read-only
     notice, so they scroll away with the page. */
  @media (max-height: 512px) {
    .settings-modal-content {
      overflow-y: auto;
    }
    .settings-modal-content-body {
      flex: none;
      overflow-y: visible;
    }
  }
</style>
