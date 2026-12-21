<script lang="ts">
/**
 * Unified onboarding wizard modal (detection-led, progressive disclosure).
 *
 * MAIN view: the MCP connect machine driven by `createIntegrationWizard()`
 * (detection → card selection → optional Advanced token → applying → done /
 * error), with a "More integrations" section below it surfacing Cowork
 * (opt-in, Windows-only) and an "AI models" row (Set up, which opens
 * Settings → Models; a "coming soon" line only with `BYO_MODELS_ENABLED` false).
 *
 * COWORK sub-view (`view === "cowork"`): a minimal enable screen lifted from
 * CoworkSettings — the firewall/UAC warning renders first and
 * `cowork-enable-confirm-btn` is the SOLE trigger of enable. The `{#if view}`
 * swap lives INSIDE the stable dialog shell (the node carrying
 * `bind:this={dialogEl}`); header/footer/scrim never churn, so the focus
 * trap is preserved across the toggle.
 *
 * App.svelte mounts via `{#if shouldShowWizard}` so closing unmounts the
 * component — that unmount (not `reset()`) is what restores freshness on
 * reopen, including firing the Cowork poller's `onDestroy`.
 *
 * Chrome follows the onboarding-modal family (FirstRun/ModelEdit): a single
 * padded card with flowing content — header, body, and actions stack with no
 * internal divider bars, and the whole card scrolls when a tall state
 * overflows. Shares the cluster-3.2 modal shell (color-mix scrim at
 * --tandem-z-above-titlebar, r-5 + shadow-3) and a Tab focus trap re-queried
 * per keypress (the Advanced <details> changes the focusable set while open).
 */
import { tick, untrack } from "svelte";
import { BYO_MODELS_ENABLED, COWORK_ENABLED } from "../../shared/constants.js";
import type { ApplyItemResult, ExistingMcpInstall } from "../../shared/integrations/contract.js";
import {
  COWORK_PREFLIGHT_CHECKING,
  COWORK_PREFLIGHT_FAILED,
  coworkSettingsVariant,
  formatCoworkError,
  isTauriRuntime,
  undetectedDetail,
} from "../cowork/cowork-helpers.js";
import { coworkToggleIntegration, type InvokeFn, loadInvoke } from "../cowork/cowork-invoke.js";
import { picksSomethingNew } from "../hooks/integration-wizard-merge.js";
import type { AiRemedy } from "../hooks/useAiReadiness.svelte.js";
import {
  autostartWizardDefault,
  createAutostart,
  readAutostartDecided,
  writeAutostartDecided,
} from "../hooks/useAutostart.svelte.js";
import { createClaudeCliStatus } from "../hooks/useClaudeCliStatus.svelte.js";
import { createSubnetPreflight } from "../hooks/useCoworkPreflight.svelte.js";
import { createCoworkStatus } from "../hooks/useCoworkStatus.svelte.js";
import {
  createIntegrationWizard,
  isSelectable,
  type PickedIntegration,
} from "../hooks/useIntegrationWizard.svelte.js";
import {
  createReachabilityCheck,
  type ReachabilityStatus,
  type ReachabilityTarget,
} from "../hooks/useReachabilityCheck.svelte.js";
import { MCP_BASE_URL } from "../utils/backend-ports.js";
import { resyncCheckbox } from "../utils/checkbox-sync.js";
import { closeReasonOf, type WizardCloseReason } from "../utils/model-first-run.js";
import IntegrationTargetCard from "./IntegrationTargetCard.svelte";
import {
  computeDoneHeaderState,
  type PushSupportNote,
  pushSupportNote,
  type TandemClaudeLive,
  tandemClaudeDoneCopy,
  tandemClaudeIsStartingOrRunning,
  tandemClaudeNeedsSignIn,
} from "./integration-wizard-helpers.js";
import LiveRegion from "./LiveRegion.svelte";
import OpencodeInstallHint from "./OpencodeInstallHint.svelte";
import PushRoutesInfo from "./PushRoutesInfo.svelte";
import SettingsTandemClaudeSection from "./settings-tabs/SettingsTandemClaudeSection.svelte";

interface Props {
  open: boolean;
  /**
   * The wizard closed. `reason` says whether Claude was set up in it (#1123:
   * App offers the first-run local-model window only after that); it is
   * computed in `close()` before `wizard.reset()` clears what it reads. A call
   * with no reason reads as "other".
   */
  onClose: (reason?: WizardCloseReason) => void;
  /**
   * Close the wizard and open the Models settings path. Wired by App.svelte to
   * `openModelsSettings`. Only invoked from the "AI models" row, which renders
   * only while `BYO_MODELS_ENABLED` is true (on since 0.32) — so with the flag
   * false this stays unused (and undefined-safe via `?.`).
   */
  onSetupModels?: () => void;
  /**
   * Tandem's own Claude as the launcher status shows it now (#2197): refines
   * the apply's `tandemClaude` answer on the done screen, so a start that has
   * since failed or come up is reported as it is. App passes readiness; a mount
   * without it shows the apply's answer alone.
   */
  tandemClaudeLive?: TandemClaudeLive | null;
  /**
   * The server version the v1.0 walkthrough is owed on (#2198), or null when
   * none is. While set, the wizard offers **Keep this setup** (or "Continue
   * without connecting" when nothing is set up), shows the start choice, and
   * tells the user it comes back until they keep or connect.
   */
  walkthroughVersion?: string | null;
  /** Keep succeeded: the walkthrough is done (App also stops the first-run
   * rule from reopening the wizard). Called before the wizard closes. */
  onWalkthroughKept?: () => void;
  /** Opened from the chat panel's offer (#2199): bring the Claude Code offer
   * into view and focus its button, when it is shown. */
  focusClaudeCodeOffer?: boolean;
  /** Runs a launcher remedy through App's one dispatcher (`AI_CTA[...]
   * .action`) — the done screen's Check sign-in (#2199). */
  onLauncherRemedy?: (remedy: AiRemedy) => void;
}

let {
  open,
  onClose,
  onSetupModels,
  tandemClaudeLive = null,
  walkthroughVersion = null,
  onWalkthroughKept,
  focusClaudeCodeOffer = false,
  onLauncherRemedy,
}: Props = $props();

// Absolute base URL because the Vite dev server does not proxy /api/* —
// other client modules (yjsSync, useNotifications, fileUpload) follow the
// same pattern of pointing directly at the backend port.
const wizard = createIntegrationWizard({ baseUrl: MCP_BASE_URL });

// Single Cowork source of truth (feeds both the "More integrations" row and
// the Cowork sub-view). `getActive` is a PURE runtime check — it must never
// read coworkStatus.status/.loading, or the hook's own $effect (which writes
// them) would self-trigger `effect_update_depth_exceeded`. In the browser
// getActive() is false → the hook's effect early-returns, no interval ever
// starts; on Tauri the poller lives only while this component is mounted.
// Same early return while Cowork ships dark (ADR-055).
const coworkStatus = createCoworkStatus(() => COWORK_ENABLED && isTauriRuntime());

/* Start at login (#1463 step 3). A MITIGATION, not a fix: it reduces how often
   a user reaches Claude Code with Tandem down, and closes nothing — it is
   desktop-only, and covers neither a crash, a deliberate quit, nor anyone who
   already finished the wizard. The real fix is the skill's absent-tools rule.

   Same hook as Settings → Network, so the OS stays the single source of truth
   and no `tandem:settings` field appears (see `useAutostart.svelte.ts` — do not
   add one). Gated on the `done` step rather than `open`, so a user who never
   finishes setup is never registered. */
const wizardAutostart = createAutostart(() => open && isTauriRuntime() && wizard.step === "done");
const wizardAutostartStatus = $derived(wizardAutostart.status);
const wizardAutostartBlocked = $derived(
  wizardAutostartStatus !== null && !wizardAutostartStatus.trayAvailable,
);

/* "Checked by default" is implemented as an actual enable on first render, not
   a pre-ticked box that does nothing until the wizard closes. A box reading
   checked while the OS registration is absent is a lie, and the honest
   alternative is worse: applying inside `close()` would swallow the failure at
   exactly the moment the surface that would report it is unmounting.

   **It defaults on only for someone who has never chosen.** `readAutostartDecided()`
   is the whole reason that sentence can be written: the OS reports `enabled:
   false` identically for "never set up" and "deliberately turned off", so
   without it the wizard cannot tell a default from an override, and re-running
   setup would silently switch start-at-login back on for someone who had
   turned it off. Any toggle on either surface records the decision, so this
   fires at most once in an install's life.

   Three further guards, each load-bearing: the latch keeps a re-render from
   re-firing it, `trayAvailable` keeps it from registering a hidden startup with
   no way to reach the app, and `st.enabled` keeps it from writing a value the
   OS already holds. */
let autostartDefaultApplied = $state(false);
$effect(() => {
  if (!open || wizard.step !== "done") return;
  const decision = autostartWizardDefault(wizardAutostartStatus, readAutostartDecided());
  if (!decision.enable && !decision.record) return;
  if (untrack(() => autostartDefaultApplied)) return;
  autostartDefaultApplied = true;
  // `toggle()` records the decision itself, so `record` is only ever set on the
  // arm that does not enable.
  if (decision.record) writeAutostartDecided();
  if (decision.enable) void wizardAutostart.toggle(true);
});

/**
 * `resyncCheckbox` because `checked={wizardAutostartStatus.enabled}` cannot
 * repair itself, exactly as in `NetworkSettings.svelte` — see that helper for
 * the mechanism. It is not optional here just because this is a setup screen:
 * `autostart_set_enabled` returns `io-error` / `readback-mismatch` WITHOUT
 * rejecting, so `toggle()`'s catch never fires, `status.enabled` is unchanged,
 * the expression re-computes to the value Svelte last wrote, the DOM write is
 * skipped, and the box latches where the user clicked over a setting that never
 * moved. Resyncing from the status THIS call returned, so there is no stale-read
 * hazard.
 */
async function toggleWizardAutostart(box: HTMLInputElement): Promise<void> {
  await wizardAutostart.toggle(box.checked);
  resyncCheckbox(box, wizardAutostart.status?.enabled ?? false);
}
// Render subscriptions (NOT effect reads) — safe.
const coworkVariant = $derived(coworkSettingsVariant(coworkStatus.status));

// Claude CLI binary probe for the empty state's one-click install. `getActive`
// reads only externals (`open`, `wizard.step`) — never cliStatus' own state —
// so the hook's fetch $effect can't self-trigger.
const cliStatus = createClaudeCliStatus(() => open && wizard.step === "connect", MCP_BASE_URL);
// Gate the install CTA on a CONFIRMED NOT_INSTALLED. While presence is null
// (loading) we show the manual-MCP hint, so a user who already has the CLI
// never sees a flash of the install button before the GET resolves.
const showInstallCta = $derived(cliStatus.presence === "NOT_INSTALLED");
const showInstalledNotOnPath = $derived(cliStatus.presence === "INSTALLED_NOT_ON_PATH");
// #1814: the empty state's headline used to be keyed on `wizard.existing.length
// === 0` — i.e. "no target config file/dir has ever been written" — which is a
// claim about whether Claude has been RUN, not whether it is INSTALLED. A user
// who installed Claude Code but never ran it (INSTALLED_ON_PATH) or has it only
// off PATH (INSTALLED_NOT_ON_PATH) landed on "We couldn't find Claude on this
// computer" with "Claude Code is installed…" two lines below it. Key the
// headline on CLI presence instead: null (still probing) reads the same as
// NOT_INSTALLED — the safe default until the GET resolves, matching
// `showInstallCta`'s own loading behavior above.
const emptyStateFoundInstall = $derived(
  cliStatus.presence === "INSTALLED_ON_PATH" || cliStatus.presence === "INSTALLED_NOT_ON_PATH",
);
// Rendered OUTSIDE the "we couldn't find Claude" empty state, unlike the two
// flags above. The affected user — a Windows npm-global install — has almost
// always run `claude` from a terminal once (cmd/PowerShell honor PATHEXT, so
// the shim works there), which writes the config `detectTargets` keys on. They
// land in the NON-empty branch, where the empty state's CLI messaging never
// renders, so gating this on it would reach nearly nobody.
const showShimWarning = $derived(cliStatus.bareNameLaunchable === false);
/** The Claude Code offer (#2199, below): `idle` → the offer itself;
 * `installed` → installed here and its card ticked; `not-detected` →
 * installed, but no Claude Code card appeared yet. Per mount, like the rest. */
let offerPhase = $state<"idle" | "installed" | "not-detected">("idle");

// Post-apply reachability (#1174 gap #1). Once the Done screen shows, verify the
// Tandem MCP server actually answers at the URL we just wrote (HTTP targets =
// Claude Code), and watch live for Claude connecting. stdio targets (Claude
// Desktop) have no running server to probe → rendered not-applicable. Only
// `applied` rows are verified; the join to `config.transport` mirrors
// `resultLabel`'s picked-lookup. `getActive` is PURE; the targets closure is
// snapshotted inside the hook (never read reactively in its effect).
const reachabilityTargets = $derived(
  wizard.applyResults
    .filter((r) => r.status === "applied")
    .map((r) => ({
      id: r.id,
      transport: wizard.picked.find((p) => p.id === r.id)?.config.transport,
    }))
    .filter((t): t is ReachabilityTarget => t.transport === "http" || t.transport === "stdio"),
);
const reachability = createReachabilityCheck(
  () => reachabilityTargets,
  () => open && wizard.step === "done",
  MCP_BASE_URL,
);

function reachabilityStatusFor(id: string): ReachabilityStatus | null {
  return reachability.results.find((r) => r.id === id)?.status ?? null;
}

// `/health.hasSession` counts every MCP session, Tandem's own background
// Claude included (#2197). While the Apply started it (or it was running, or
// its answer timed out — `unknown` — with it running now), a session proves
// nothing about the user's own Claude, so the screen does not claim
// "connected" and keeps the restart-and-/mcp guidance.
// Nor when this wizard just installed the Claude Code it applied (#2199): the
// session it sees is the user's Claude Desktop, never a Claude Code that has
// not signed in.
const installedHereAndApplied = $derived(
  offerPhase === "installed" && wizard.picked.some((p) => p.config.kind === "claude-code"),
);
const userClaudeConnected = $derived(
  reachability.claudeConnected &&
    wizard.tandemClaude !== "starting" &&
    wizard.tandemClaude !== "running" &&
    tandemClaudeLive?.running !== true &&
    !installedHereAndApplied,
);

// Adapt the "what's next" guidance to the reachability outcome.
const whatsNext = $derived.by(
  ():
    | "connected"
    | "unreachable"
    | "stdio-only"
    | "tandem-claude"
    | "installed-here"
    | "default" => {
    const rows = reachability.results;
    const hasHttp = rows.some(
      (r) => r.status === "reachable" || r.status === "unreachable" || r.status === "verifying",
    );
    if (!hasHttp && rows.length > 0) return "stdio-only";
    if (rows.some((r) => r.status === "unreachable")) return "unreachable";
    if (userClaudeConnected) return "connected";
    // Installed here for Tandem's own Claude, which the Apply is starting
    // (#2199): "restart Claude Code and run /mcp" is advice for a terminal
    // session this user never had. Any other answer — a start held, failed
    // or waiting on sign-in, whose own line follows — gets the neutral arm.
    if (installedHereAndApplied) {
      return tandemClaudeIsStartingOrRunning(wizard.tandemClaude, tandemClaudeLive)
        ? "tandem-claude"
        : "installed-here";
    }
    return "default";
  },
);

/**
 * #1432: does a persistent home for the push routes exist for this user?
 *
 * The Settings → AI Assistant section renders on `hasIntegration` — an
 * `integrations.json` entry with `kind === "claude-code"`. Reaching `step ===
 * "done"` implies `POST /api/integrations` returned 200 (a non-ok persist takes
 * the `setError` path), so every picked entry is on disk and this predicate IS
 * that flag, computed one screen earlier. Unconditional the pointer would be a
 * lie for an `other-mcp`-only apply, which reaches this same block.
 */
const pointsAtSettings = $derived(wizard.picked.some((p) => p.config.kind === "claude-code"));

// MAIN ↔ COWORK sub-view toggle. Reset to "main" on (re)open below.
let view = $state<"main" | "cowork">("main");

/**
 * The one live region for all three `loadingDots` progress lines (#1431).
 *
 * Mounted with the dialog, so it predates every message it carries; the
 * conditions mirror the three `{@render loadingDots(...)}` call sites exactly,
 * and the strings are duplicated deliberately rather than lifted into shared
 * constants — the visible copy is `aria-hidden`, so a drift between the two
 * would be invisible rather than wrong, and one grep-able pair per line is the
 * cheaper failure.
 *
 * Honest limit, recorded rather than hacked around: `wizard.detecting` is
 * `$state(true)` at construction and the wizard is a fresh instance per open,
 * so the FIRST "Looking for Claude…" is still present in the region's opening
 * commit and cannot announce. Every later occurrence can — `begin()` sets
 * `detecting = true` again on "Check again" — and buying that one first string
 * would take a frame-crossing timer in a shared primitive that no test here
 * could verify.
 */
const progressAnnouncement = $derived.by(() => {
  if (view === "cowork") return "";
  if (wizard.step === "connect") {
    if (wizard.detecting) return "Looking for Claude on your computer…";
    return cliStatus.installing ? "Installing Claude Code…" : "";
  }
  if (wizard.step === "applying") return "Connecting Claude…";
  if (wizard.step === "done" && reachability.phase === "verifying") {
    return "Verifying Claude can reach Tandem…";
  }
  return "";
});
// Per-mount Cowork enable state — component-local $state so unmount clears it
// and reopen is clean (explicitly NOT a module-level singleton).
let coworkBusy = $state(false);
let coworkError = $state<string | null>(null);
const coworkProbe = createSubnetPreflight();

let dialogEl: HTMLElement | null = $state(null);
let prevFocus: Element | null = null;
// User-entered token text per integration id (cleared after submit).
let secretInputs = $state<Record<string, string>>({});

$effect(() => {
  if (!open) return;
  const el = untrack(() => dialogEl);
  if (!el) return;
  prevFocus = document.activeElement;
  el.focus();
  return () => {
    if (prevFocus instanceof HTMLElement && document.contains(prevFocus)) prevFocus.focus();
  };
});

$effect(() => {
  if (!open) return;
  // Reset to the MAIN view on (re)open. Unconditional (not `if (view ===
  // "cowork")`) so this effect never subscribes to `view` and can't re-fire
  // on a MAIN↔COWORK toggle. Defensive — a fresh mount already inits "main".
  view = "main";
  // Kick off detection on open. begin() is idempotent — calling on re-open
  // refreshes the existing-entries list.
  void wizard.begin();
});

/** Enter the Cowork sub-view and pre-flight subnet detection (#1298).
 *
 *  Unlike the other two Enable surfaces this one has no confirm step — the
 *  button in the footer fires the real enable directly — so the probe hangs off
 *  view entry instead. Same contract as the other two: only a structured
 *  firewall error swaps the button for a retry; a probe that could not run
 *  leaves the button alone rather than blocking an enable that would have
 *  worked — it only says so, and only when the failure was ours (#1436). */
function openCoworkView(): void {
  coworkError = null;
  coworkBusy = false;
  // #1432: no `pluginCopyResult` reset here any more. The copy state moved into
  // `PushRoutesInfo`, and this assignment unmounts that component, so the
  // remount IS the reset — see its declaration comment.
  view = "cowork";
  void coworkProbe.run();
}

/** Leave the sub-view, abandoning any probe still in flight.
 *
 *  Load-bearing, not hygiene: `run()` deliberately does NOT clear `preflight`
 *  (clearing it would unmount the retry button mid-re-probe), so `reset()` is
 *  the only thing that does. Every exit from the sub-view must come through
 *  here or a stale hint paints on re-entry. */
function leaveCoworkView(): void {
  coworkProbe.reset();
  view = "main";
}

/** Enable Cowork. `cowork-enable-confirm-btn` is the SOLE caller — never the
 *  footer, never sub-view mount. On success (or UAC-declined, which the Rust
 *  side leaves fail-closed with enabled:false) we refetch and return to MAIN
 *  so the Cowork row reflects the committed outcome; a thrown firewall error
 *  (incl. adminDeclined) shows inline and keeps the user on the sub-view.
 *
 *  Same hazard as `CoworkSettings.svelte`'s `handleToggleOn`: `refetch()` can
 *  swallow its own failure and return without storing a fresh status. Leaving
 *  the sub-view on a failed read-back would paint `coworkRowDetail` from the
 *  stale pre-enable status on MAIN — "Let a teammate's Claude join…" over an
 *  integration that is actually now connected. Gate the return on the
 *  read-back succeeding; a failed one leaves the user on the sub-view, whose
 *  own copy is accurate, until a retry or the next poll catches up. */
async function enableCowork(): Promise<void> {
  coworkBusy = true;
  coworkError = null;
  try {
    const invoke: InvokeFn = await loadInvoke();
    // Degraded-success warnings (#1438) are not rendered here for the same
    // reason as `CoworkOnboardingStep`: a successful enable leaves this
    // sub-view, so a caveat shown now is discarded unread, and the per-workspace
    // facts behind it return on every status read for the settings panel to
    // show. Discarding the payload is a decision here, not an oversight.
    await coworkToggleIntegration(invoke, true);
    const readBack = await coworkStatus.refetch();
    if (readBack) leaveCoworkView();
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    coworkError = formatCoworkError(raw);
  } finally {
    coworkBusy = false;
  }
}

/** Human-readable state line for the Cowork row in "More integrations". */
const coworkRowDetail = $derived.by(() => {
  if (coworkVariant === "loading") return "Checking…";
  if (coworkVariant === "unsupported") return "Coming soon to macOS & Linux";
  if (coworkVariant === "undetected") {
    // Three honest sub-states (see undetectedDetail): no Claude Desktop at
    // all, Claude present but Cowork never run, or sessions found in a
    // location the path guard rejects (network-redirected / synced AppData).
    const s = coworkStatus.status;
    const detail = s ? undetectedDetail(s) : "noClaude";
    if (detail === "blocked") {
      return "Found in a network-redirected or synced location Tandem can't safely configure";
    }
    if (detail === "noWorkspacesYet") {
      return "Claude Desktop detected — run a Cowork session once, then set up here";
    }
    return "Not detected on this computer";
  }
  const s = coworkStatus.status;
  if (s?.enabled) return "Connected — token provisioned";
  if (s?.uacDeclined) return "Setup didn't complete last time — try again from here";
  return "Let a teammate's Claude join from the Cowork VM";
});

$effect(() => {
  if (!open) return;
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      close();
    }
  };
  window.addEventListener("keydown", onKey);
  return () => window.removeEventListener("keydown", onKey);
});

function close(): void {
  // #1123: read before `reset()` below clears `step`, `picked` and `applyResults`.
  const reason = closeReasonOf(wizard);
  // Delete any keychain secret stored under Advanced but never persisted (the
  // user dismissed before saving). Gated inside the hook on the pre-persist
  // state, so it can never delete a live, file-referenced ref. Must run before
  // reset() clears `picked` — the hook captures the refs synchronously.
  void wizard.cleanupUnsavedSecrets().catch(() => {});
  wizard.reset();
  secretInputs = {};
  onClose(reason);
}

/** Re-run detection from scratch — the open-$effect only fires on the
 *  open transition, so "Try again" / "Check again" must call begin()
 *  explicitly after reset(). Also re-probe binary presence: the cli-status
 *  $effect is keyed on `getActive()`, which doesn't change post-install, so
 *  it won't auto-re-probe. */
function retryDetection(): void {
  // A token entered this session and never saved must not outlive the reset
  // (a saved one is never touched — see the hook).
  void wizard.cleanupUnsavedSecrets().catch(() => {});
  wizard.reset({ keepSession: true });
  secretInputs = {};
  // Same as `openCoworkView` (#1432): `wizard.reset()` sets `step = "connect"`,
  // and the push-routes block gates on `step === "done"` — so leaving "done"
  // unmounts `PushRoutesInfo`, which is what clears its copy state.
  void wizard.begin();
  void cliStatus.refetch();
  // The Cowork poller only refreshes every 30s — "Check again" must reflect a
  // Cowork session the user just started without the wait.
  void coworkStatus.refetch();
}

/** One-click install from the empty state. Branch on the RETURNED presence
 *  (not a post-await getter read — the install resolves in 30–120s, during
 *  which the modal may have closed; the hook's `mounted` guard is the
 *  load-bearing protection). If the CLI advanced past NOT_INSTALLED, re-run
 *  detection — `wizard.begin()` no-ops on a dead wizard. `existing` stays
 *  empty until the user first runs `claude` (which writes ~/.claude.json),
 *  so the INSTALLED_NOT_ON_PATH success banner carries the next step. */
async function onInstallClaude(): Promise<void> {
  const next = await cliStatus.install();
  if (next && next !== "NOT_INSTALLED") {
    void wizard.begin();
  }
}

/**
 * Tab focus trap (ported from SettingsModal). Re-queries focusables on
 * every Tab press because the Advanced <details> disclosure changes the
 * set while the dialog is open.
 */
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

function trapTab(e: KeyboardEvent): void {
  if (e.key !== "Tab" || !dialogEl) return;
  const focusables = Array.from(dialogEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.offsetParent !== null,
  );
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (e.shiftKey && (active === first || active === dialogEl)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}

// Match picked entries by `configPath` — the natural key the `{#each}` (keyed
// on configPath) and `save()` already use. Matching on `(kind, label)` was a
// fragile third identity key: two same-kind installs (classic + MSIX
// claude-desktop) could conflate selection state.
function togglePicked(install: ExistingMcpInstall): void {
  const existingIdx = wizard.picked.findIndex(
    (p) => p.config.configPath === install.target.configPath,
  );
  if (existingIdx >= 0) {
    wizard.setPicked(wizard.picked.filter((_, i) => i !== existingIdx));
    return;
  }
  // From its saved record when it has one (#2198): re-checking a card must not
  // mint a fresh id and drop the record's token, cwd and the rest.
  const next = wizard.pickedForInstall(install);
  if (next) wizard.setPicked([...wizard.picked, next]);
}

function isPicked(install: ExistingMcpInstall): boolean {
  return wizard.picked.some((p) => p.config.configPath === install.target.configPath);
}

async function onSubmitSecret(picked: PickedIntegration): Promise<void> {
  const secret = secretInputs[picked.id] ?? "";
  if (secret.length === 0) return;
  await wizard.submitSecret(picked, secret);
  secretInputs[picked.id] = "";
}

const HTTP_5XX_RE = /HTTP 5\d\d/;
const HTTP_4XX_RE = /HTTP 4\d\d/;
const NETWORK_ERROR_RE = /fetch|network|Failed to/i;

const connectLabel = $derived(
  wizard.picked.length === 1 ? `Connect ${wizard.picked[0].config.label}` : "Connect selected",
);

// --- The v1.0 walkthrough (#2198) -------------------------------------------
const walkthrough = $derived(walkthroughVersion !== null);
const hasClaudeCodeInstall = $derived(wizard.existing.some((i) => i.target.kind === "claude-code"));
/** The start choice is about Tandem's Claude, which only Claude Code runs — and
 * only once a Claude Code card is ticked (#2199: a card that arrives unticked
 * says nothing about the user wanting Tandem's Claude). */
const picksClaudeCode = $derived(wizard.picked.some((p) => p.config.kind === "claude-code"));
/** "Keep" keeps something; with nothing set up it is "Continue without
 * connecting" (Bryan, 2026-10-14) — and then Connect stays the primary action
 * whenever something connectable was found. */
const keepLabel = $derived(
  wizard.step !== "connect"
    ? // After an Apply or a failed read, what was read at open no longer says
      // what is set up: a neutral label for "end the walkthrough as things are".
      "Keep things as they are"
    : wizard.hasSetupToKeep
      ? "Keep this setup"
      : "Continue without connecting",
);
// Connect leads once the user ticks something new (#2199).
const keepIsPrimary = $derived(
  (wizard.hasSetupToKeep && !picksSomethingNew(wizard.picked, wizard.existing)) ||
    !wizard.existing.some(isSelectable),
);

// --- The Claude Code offer for a Claude Desktop setup (#2199) ---------------
let offerEl: HTMLElement | null = $state(null);
/** An install from the offer is running, or re-reading detection after it:
 * `presence` has already moved on, and the block must not unmount under the
 * focused button meanwhile. */
let offerBusy = $state(false);
const hasClaudeDesktopInstall = $derived(
  wizard.existing.some((i) => i.target.kind === "claude-desktop"),
);
/**
 * What the offer block shows, or null for no block:
 *   - `offer` — Claude Desktop, no Claude Code anywhere: the opt-in.
 *   - `missing` — a Claude Code card, but no Claude Code program: Tandem's own
 *     Claude cannot start (the launcher's `cli-unusable`), so the same Install.
 *   - `installed` / `not-detected` — after an install from here.
 *   - `not-detected` also when Claude Code is installed but has never been run
 *     (no card): arriving from the chat panel's offer must not be a dead end.
 */
const offerView = $derived.by((): "offer" | "missing" | "installed" | "not-detected" | null => {
  if (view !== "main" || wizard.step !== "connect" || wizard.detecting) return null;
  if (offerPhase !== "idle") return offerPhase;
  const missing = cliStatus.presence === "NOT_INSTALLED" || offerBusy;
  if (missing) return hasClaudeCodeInstall ? "missing" : hasClaudeDesktopInstall ? "offer" : null;
  // Only when asked for, from the chat panel's offer (#2199 review): unasked,
  // it would be an install prompt for something the user did not raise.
  if (
    focusClaudeCodeOffer &&
    cliStatus.presence !== null &&
    hasClaudeDesktopInstall &&
    !hasClaudeCodeInstall
  ) {
    return "not-detected";
  }
  return null;
});
const showClaudeCodeOffer = $derived(offerView !== null);

/** Re-read detection, ticking a newly found Claude Code card; `fallback` is
 * the phase when none appeared. The button that was clicked unmounts on a
 * phase change, so focus moves to the new note rather than falling to <body>
 * inside the focus-trapped dialog. */
async function refreshAfterInstall(fallback: "not-detected" | null): Promise<void> {
  await wizard.refreshDetected({ pickNewOfKind: "claude-code" });
  const card = wizard.existing.some((i) => i.target.kind === "claude-code");
  const next = card ? "installed" : fallback;
  if (next === null) return;
  offerPhase = next;
  await tick();
  offerEl?.querySelector<HTMLElement>('[data-offer-focus="true"]')?.focus();
}

/** The offer's Install: the click is the opt-in, so the new card arrives
 * ticked (Bryan, 2026-10-14). A failed install shows `cliStatus`'s error and
 * leaves the offer as it was. */
async function installFromOffer(): Promise<void> {
  offerBusy = true;
  try {
    const next = await cliStatus.install();
    if (next === null || next === "NOT_INSTALLED") return;
    await refreshAfterInstall("not-detected");
  } finally {
    offerBusy = false;
  }
}

/** Check again, without starting over: the picks the user made stay. */
async function recheckFromOffer(): Promise<void> {
  void cliStatus.refetch();
  await refreshAfterInstall(null);
}

// Opened from the chat panel's offer: once, when the offer is there to show.
let offerFocusDone = false;
$effect(() => {
  if (offerFocusDone || !focusClaudeCodeOffer || !showClaudeCodeOffer || !offerEl) return;
  offerFocusDone = true;
  offerEl.scrollIntoView({ block: "nearest" });
  offerEl.querySelector<HTMLElement>("button")?.focus();
});
/** A start-mode save in flight: Connect and Keep both ask the launcher to
 * start under the saved mode, so they wait for it. */
let startModeBusy = $state(false);
let keeping = $state(false);

async function keepSetup(): Promise<void> {
  if (walkthroughVersion === null || keeping) return;
  keeping = true;
  const ok = await wizard.keepSetup(walkthroughVersion);
  keeping = false;
  if (!ok) return;
  onWalkthroughKept?.();
  close();
}

/** Friendly name for an apply-result row — results carry integration ids,
 *  so resolve back through `picked` for the human label. */
function resultLabel(result: ApplyItemResult): string {
  return wizard.picked.find((p) => p.id === result.id)?.config.label ?? "Unknown";
}

/** Plain-language sentence for a failed apply result. Falls back to the
 *  server message, which is validated leak-safe (contract.ts). */
function resultErrorText(result: ApplyItemResult): string {
  switch (result.code) {
    case "WRITE_FAILED":
      return "Couldn't write the settings file — check it isn't open in another program, then try again.";
    case "SECRET_MISSING":
      return "The access token wasn't found — re-enter it under Advanced and try again.";
    case "TARGET_NOT_DETECTED":
      return "This assistant's settings file couldn't be found anymore — it may have moved.";
    case "PATH_REJECTED":
      return "The settings file is in an unexpected location, so Tandem left it alone for safety.";
    case "CONFIG_TOO_LARGE":
      // Deliberately no `tandem doctor` pointer: doctor has no size check, so
      // it would report this file as `ok` and send the user in a circle.
      return "Your Claude settings file is too large for Tandem to rewrite safely, so Tandem left it alone.";
    case "CONFIG_MALFORMED":
      // No backup path to offer: since #1802 Tandem refuses rather than
      // copying-then-replacing, so the original file IS the recovery target.
      //
      // "usable JSON", not "valid JSON": the same code also covers a file that
      // parses fine and holds an array, a string or `null` where the object
      // should be, and calling that invalid JSON sends the user looking for a
      // syntax error there is none of.
      return "Your Claude settings file isn't usable — it must be a JSON object. Tandem left it untouched, so fix or restore the file, then try again.";
    case "OTHER_MCP_NOT_APPLICABLE":
      return "Tandem can't auto-configure this app — connect it manually from that app's settings.";
    default:
      return result.message ?? "Something went wrong applying this one.";
  }
}

/** Plain-language lead for the error screen; raw detail stays in the
 *  collapsed Technical details block. */
const errorLead = $derived.by(() => {
  const msg = wizard.errorMessage ?? "";
  if (HTTP_5XX_RE.test(msg)) {
    return "Tandem's helper isn't responding. Make sure Tandem is running, then try again.";
  }
  if (HTTP_4XX_RE.test(msg)) {
    return "Tandem couldn't save the connection. Try again in a moment.";
  }
  if (NETWORK_ERROR_RE.test(msg)) {
    return "Couldn't reach Tandem — is it still running?";
  }
  return null;
});

const anyApplyErrors = $derived(wizard.applyResults.some((r) => r.status === "error"));

// See computeDoneHeaderState — the honesty contract lives in the pure helper
// (unit-tested); this derived just feeds it the two live inputs.
const doneHeaderState = $derived(computeDoneHeaderState(anyApplyErrors, userClaudeConnected));
// The line about Tandem's own background Claude (#2197).
const tandemClaudeLine = $derived(tandemClaudeDoneCopy(wizard.tandemClaude, tandemClaudeLive));

/** Per-row delivery truth, joined the same way `resultLabel` joins the label.
 *  Static (a fact of the target kind), so unlike `reachabilityLine` it needs no
 *  probe and cannot be wrong about a running system. */
function pushSupportNoteFor(id: string): PushSupportNote | null {
  return pushSupportNote(wizard.picked.find((p) => p.id === id)?.config.kind);
}
</script>

{#snippet keepButton(primary: boolean)}
  {#if walkthrough}
  <button
    type="button"
    class="iw-btn {primary ? 'iw-btn-primary' : 'iw-btn-secondary'}"
    onclick={keepSetup}
    disabled={keeping || startModeBusy}
    data-testid="integration-wizard-keep-setup"
  >
    {keeping ? "Saving…" : keepLabel}
  </button>
  {/if}
{/snippet}

{#snippet warningIcon(cls?: string)}
  <svg
    class={cls}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M12 3l9 16H3z" />
    <path d="M12 9v4" />
    <path d="M12 17h.01" />
  </svg>
{/snippet}

{#snippet checkIcon()}
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M5 13l4 4L19 7" />
  </svg>
{/snippet}

{#snippet chevronIcon()}
  <svg
    class="iw-chevron"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M9 6l6 6-6 6" />
  </svg>
{/snippet}

<!-- #1431: no `aria-live` here. This snippet's node is created BY the `{#if}`
     that supplies its label at all three call sites, so the region and its text
     always arrived together and were announced by nothing. The dialog-level
     `integration-wizard-progress-live` announcer below owns these three
     sentences instead; this div is now purely visual, and `aria-hidden` so the
     sentence is not also read a second time. It holds no controls. -->
{#snippet loadingDots(label: string)}
  <div class="iw-loading" aria-hidden="true">
    <span class="iw-dots" aria-hidden="true">
      <span class="iw-dot"></span><span class="iw-dot"></span><span class="iw-dot"></span>
    </span>
    {label}
  </div>
{/snippet}

{#snippet reachabilityLine(id: string)}
  {@const status = reachabilityStatusFor(id)}
  {#if status}
    <span
      class="iw-reachability iw-reachability-{status}"
      data-testid="integration-wizard-reachability-{id}"
      data-reachability-status={status}
    >
      {#if status === "verifying"}
        Checking Tandem is reachable…
      {:else if status === "reachable"}
        {userClaudeConnected
          ? "Claude connected just now"
          : "Server's up — restart Claude and run /mcp to connect it"}
      {:else if status === "unreachable"}
        Config written, but the Tandem MCP server isn't responding — start Tandem, then restart
        Claude.
      {:else}
        Tandem starts when Claude Desktop opens
      {/if}
    </span>
  {/if}
{/snippet}

<!-- Renders ONLY on a structural "nothing can notify this client" (today:
     Claude Desktop). There is deliberately no affirmative counterpart — see
     `pushSupportNote`. -->
{#snippet pushSupportLine(id: string)}
  {@const note = pushSupportNoteFor(id)}
  {#if note}
    <span
      class="iw-push-support"
      data-testid="integration-wizard-push-support-{id}"
      data-push-support="none"
    >
      {note.text}
    </span>
  {/if}
{/snippet}

{#if open}
  <div
    role="presentation"
    class="iw-scrim"
    onclick={(e) => {
      if (e.target === e.currentTarget) close();
    }}
    data-testid="integration-wizard"
  >
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Integration Setup Wizard"
      tabindex="-1"
      bind:this={dialogEl}
      class="iw-dialog"
      onkeydown={(e) => {
        // Handle Escape locally and stop it here so the window-level fallback
        // handler doesn't also fire close() (double-invoke). The early return
        // below skips the shared stopPropagation, so this branch must call it.
        if (e.key === "Escape") {
          e.stopPropagation();
          close();
          return;
        }
        if (e.key === "Tab") {
          trapTab(e);
          return;
        }
        e.stopPropagation();
      }}
    >
      <header class="iw-header">
        <div class="iw-header-text">
          <h2 class="iw-title">
            {view === "cowork" ? "Set up Cowork" : "Connect Claude to Tandem"}
          </h2>
          {#if view === "main" && wizard.step === "connect" && walkthrough}
            <p class="iw-subtitle" data-testid="integration-wizard-walkthrough-intro">
              Tandem 1.0: check how Tandem connects to your AI, then keep it or change it.
            </p>
          {:else if view === "main" && wizard.step === "connect"}
            <p class="iw-subtitle">Connect your AI assistant.</p>
          {:else if view === "cowork"}
            <p class="iw-subtitle">Let a teammate's Claude join from the Cowork VM.</p>
          {/if}
        </div>
        <button
          type="button"
          class="iw-close"
          onclick={close}
          aria-label="Close wizard"
          data-testid="integration-wizard-close"
        >
          ×
        </button>
      </header>

      <!-- Out of flow (`srOnly`), so it is not a flex item of `.iw-dialog` and
           costs none of its `gap`. Sibling of the body rather than inside it,
           so the `{#if view}` swap below can never unmount it. -->
      <LiveRegion
        srOnly
        message={progressAnnouncement}
        data-testid="integration-wizard-progress-live"
      />

      <div class="iw-body">
        <!-- The {#if view} swap nests INSIDE the stable .iw-dialog shell (the
             node carrying bind:this={dialogEl}); only the body content swaps,
             so the focus trap never re-binds. -->
        {#if view === "cowork"}
          <section class="iw-step" data-testid="integration-wizard-cowork-step">
            {#if coworkStatus.status?.enabled}
              <div class="iw-whats-next">
                {@render checkIcon()}
                <span>
                  Cowork is enabled. Manage workspaces in Settings&nbsp;→&nbsp;Network.
                </span>
              </div>
            {:else}
              <div class="iw-banner-warning">
                {@render warningIcon()}
                <span>
                  Tandem registers itself as a plugin in every detected Cowork workspace so Claude
                  in Cowork can reach your open documents. This adds a Windows firewall rule so the
                  Cowork VM can connect back — admin is required once.
                </span>
              </div>
              {#if coworkStatus.status?.vethernetCidr}
                <p class="iw-hint-text" data-testid="cowork-vethernet-cidr">
                  Detected Cowork environment:
                  <code class="iw-code-inline">{coworkStatus.status.vethernetCidr}</code>
                </p>
              {/if}
              {#if coworkStatus.status?.uacDeclined}
                <p class="iw-hint-text">
                  A previous attempt couldn't update Windows Firewall (that needs administrator
                  rights). Enabling writes the workspace plugin entries either way.
                </p>
              {/if}
              <details class="iw-advanced" data-testid="integration-wizard-cowork-explainer">
                <summary>
                  {@render chevronIcon()}
                  What this does &amp; how to verify
                </summary>
                <div class="iw-advanced-body">
                  <p class="iw-hint-text">
                    You don't add a marketplace or run any commands inside Cowork — Tandem writes
                    the plugin entry for you. After enabling, open a Cowork session and ask Claude
                    to open or list your documents; Tandem's tools should appear. If they don't,
                    re-run “Enable Cowork”.
                  </p>
                  <p class="iw-hint-text">
                    Live updates (annotations and chat as they happen) need the Tandem desktop app
                    running; the Cowork connection itself is request-and-response.
                  </p>
                </div>
              </details>
            {/if}
            <!-- #1376: mounted-before-populated, and the two children are
                 additive. `useCoworkPreflight.svelte.ts` explains both and is
                 the one place that should.

                 `display: contents` rather than a box: unlike the other two
                 surfaces, this wrapper's parent (`.iw-step`) is a flex column
                 with a `gap`, and a gap applies between items regardless of
                 their size — so an always-mounted empty wrapper would sit there
                 as a permanent `--tandem-space-4` of dead air.

                 `:empty` and `display: none` are both wrong here. `:empty`
                 because the two `{#if}` blocks compile to two `<!>` anchors on
                 separate source lines, and the WHITESPACE between them is a
                 text node — `:empty` ignores comments but not that, so the
                 wrapper never matches. (Joining the source lines would fix the
                 selector and is not worth the fragility.) `display: none`
                 because it takes a live region back OUT of the accessibility
                 tree, restoring the exact bug at the exact moment content
                 arrives.

                 `display: contents` has its own history of dropping elements
                 from the a11y tree; Chromium has exposed them since 89 and
                 this sub-view is WebView2-only (gated on `isTauriRuntime()`
                 and an `osSupported` Cowork status), so the WebKit path never
                 renders it. Re-check before reusing this on a surface macOS
                 can reach. -->
            <div
              class="iw-preflight-live"
              role="status"
              data-testid="integration-wizard-cowork-preflight-live"
            >
              {#if coworkProbe.preflight?.status === "blocked"}
                <!-- #1298: detection already failed once here; say why rather
                     than leaving an Enable button that repeats it. -->
                <div
                  class="iw-banner-warning"
                  data-testid="integration-wizard-cowork-preflight-blocked"
                >
                  {@render warningIcon()}
                  <span>{coworkProbe.preflight.hint}</span>
                </div>
              {:else if coworkProbe.preflight?.status === "failed"}
                <!-- #1436: see the note in CoworkSettings. `iw-hint-text`
                     rather than `iw-banner-warning` on purpose — the claim is
                     "we don't know", not "this will fail". -->
                <p
                  class="iw-hint-text"
                  data-testid="integration-wizard-cowork-preflight-failed"
                >
                  {COWORK_PREFLIGHT_FAILED}
                </p>
              {/if}
              {#if coworkProbe.probing}
                <p class="iw-hint-text">{COWORK_PREFLIGHT_CHECKING}</p>
              {/if}
            </div>
            {#if coworkError}
              <div
                class="iw-banner-warning"
                role="alert"
                data-testid="integration-wizard-cowork-error"
              >
                {@render warningIcon()}
                <span>{coworkError}</span>
              </div>
            {/if}
          </section>
        {:else}
          {#if wizard.step === "connect"}
            <!-- Testid must stay on this wrapper (rendered for ALL connect
                 sub-states incl. loading/empty) — the E2E spec asserts it
                 visible immediately on open. -->
            <section class="iw-step" data-testid="integration-wizard-step-detect">
            {#if showShimWarning}
              <div
                class="iw-banner-warning"
                role="alert"
                data-testid="integration-wizard-shim-warning"
              >
                {@render warningIcon()}
                <span>
                  The <code>claude</code> on your PATH was installed with npm, which leaves a
                  wrapper Tandem's launcher can't start — it works in a terminal, but Tandem
                  can't start Claude for you. Reinstall Claude Code from
                  <a href="https://claude.com/claude-code" target="_blank" rel="noreferrer"
                    >claude.com/claude-code</a
                  > to fix it — Tandem finds the new install without a restart. Connecting
                  here still works if you launch Claude yourself.
                </span>
              </div>
            {/if}
            {#if wizard.detecting}
              {@render loadingDots("Looking for Claude on your computer…")}
            {:else if wizard.existing.length === 0}
              <div class="iw-empty" data-testid="integration-wizard-empty">
                <p class="iw-empty-title">
                  {emptyStateFoundInstall
                    ? "Claude Code is installed, but hasn't connected to Tandem yet."
                    : "We couldn't find Claude on this computer."}
                </p>
                {#if showInstallCta}
                  <p class="iw-hint-text">
                    Don't have Claude Code yet? Install it now — a small, signed download
                    straight from Anthropic.
                  </p>
                  <button
                    type="button"
                    class="iw-btn iw-btn-primary"
                    onclick={onInstallClaude}
                    disabled={cliStatus.installing}
                    data-testid="integration-wizard-install-claude"
                  >
                    {cliStatus.installing ? "Installing…" : "Install Claude Code"}
                  </button>
                  {#if cliStatus.installError}
                    <div
                      class="iw-banner-warning"
                      role="alert"
                      data-testid="integration-wizard-install-error"
                    >
                      {@render warningIcon()}
                      <span>{cliStatus.installError}</span>
                    </div>
                  {/if}
                {:else if showInstalledNotOnPath}
                  <div class="iw-whats-next" data-testid="integration-wizard-install-success">
                    {@render checkIcon()}
                    <span>
                      Claude Code is installed. Open a new terminal and run <code>claude</code>
                      once, then choose “Check again”.
                    </span>
                  </div>
                {/if}
                <p class="iw-hint-text">
                  If you use Claude Code, Claude Desktop, or OpenCode, open it once, then check
                  again. To connect a different MCP-compatible app manually, point it at:
                </p>
                <code class="iw-code">{MCP_BASE_URL}/mcp</code>
                <OpencodeInstallHint active={open && wizard.step === "connect"} onRecheck={async () => { await wizard.refreshDetected({ pickNewOfKind: "opencode" }); }} />
              </div>
            {:else}
              <p class="iw-intro">
                We'll add a small entry to your AI client's settings file so it can read and edit
                the documents you have open in Tandem. Nothing else is touched, and you can undo
                this any time.
              </p>
              <div class="iw-cards">
                {#each wizard.existing as install (install.target.configPath)}
                  <IntegrationTargetCard {install} selected={isPicked(install)} onToggle={() => togglePicked(install)} />
                {/each}
              </div>

              {#if wizard.picked.length > 0}
                <details class="iw-advanced" data-testid="integration-wizard-advanced">
                  <summary>
                    {@render chevronIcon()}
                    Advanced — set an access token
                  </summary>
                  <div class="iw-advanced-body">
                    <p class="iw-hint-text">
                      Only needed if you've changed Tandem to listen on your network instead of
                      just this computer. Most people can skip this. Tokens are stored in your
                      operating system's secure storage.
                    </p>
                    {#if wizard.keychainUnavailable}
                      <div class="iw-banner-warning" data-testid="integration-wizard-keychain-fallback">
                        {@render warningIcon()}
                        <span>
                          Your operating system's secure storage isn't reachable from this Tandem
                          build, so tokens entered here can't be saved. Set the environment
                          variable <code class="iw-code-inline">TANDEM_INTEGRATION_&lt;id&gt;_TOKEN</code>
                          instead, or add the token in your AI client's own configuration.
                        </span>
                      </div>
                    {/if}
                    {#each wizard.picked as picked (picked.id)}
                      <div class="iw-secret-row">
                        <span class="iw-secret-label">{picked.config.label}</span>
                        {#if picked.hasStoredSecret}
                          <span class="iw-secret-stored">
                            {@render checkIcon()}
                            Token saved
                          </span>
                        {:else if picked.keychainUnavailable}
                          <span class="iw-secret-skipped">Skipped (secure storage unavailable)</span>
                        {:else}
                          <div class="iw-secret-input">
                            <input
                              type="password"
                              placeholder="Paste access token"
                              bind:value={secretInputs[picked.id]}
                              data-testid="integration-wizard-secret-input-{picked.id}"
                            />
                            <button
                              type="button"
                              class="iw-btn iw-btn-secondary"
                              onclick={() => onSubmitSecret(picked)}
                              disabled={!secretInputs[picked.id]}
                              data-testid="integration-wizard-secret-submit-{picked.id}"
                            >
                              Save token
                            </button>
                          </div>
                        {/if}
                      </div>
                    {/each}
                  </div>
                </details>
              {/if}
            {/if}
            {#if showClaudeCodeOffer}
              <!-- #2199: opt-in, never pre-selected. A Claude Desktop setup
                   cannot answer the chat as messages arrive; Tandem's own
                   Claude can, and it runs on Claude Code. -->
              <div
                class="iw-offer"
                bind:this={offerEl}
                data-testid="integration-wizard-claude-code-offer"
                data-offer-phase={offerView}
              >
                {#if offerView === "installed"}
                  <div
                    class="iw-whats-next"
                    tabindex="-1"
                    data-offer-focus="true"
                    data-testid="integration-wizard-claude-code-offer-installed"
                  >
                    {@render checkIcon()}
                    <span>
                      {picksClaudeCode
                        ? "Claude Code is installed and ticked above. Choose Connect, then sign in to it once if it asks."
                        : "Claude Code is installed. Tick Claude Code above, choose Connect, then sign in to it once if it asks."}
                    </span>
                  </div>
                {:else if offerView === "not-detected"}
                  <p class="iw-hint-text" tabindex="-1" data-offer-focus="true">
                    Claude Code is installed. Open a new terminal, run <code>claude</code> once,
                    then choose Check again.
                  </p>
                  <div>
                    <button
                      type="button"
                      class="iw-btn iw-btn-secondary"
                      onclick={recheckFromOffer}
                      data-testid="integration-wizard-claude-code-offer-recheck"
                    >
                      Check again
                    </button>
                  </div>
                {:else}
                  {#if offerView === "missing"}
                    <p class="iw-offer-title">Tandem can't find the Claude Code program</p>
                    <p class="iw-hint-text">
                      So it can't start its own Claude. A copy installed with Homebrew or npm may
                      work in your terminal and still be out of Tandem's sight; installing it here
                      (a small, signed download from Anthropic) puts it where Tandem looks.
                    </p>
                  {:else}
                    <p class="iw-offer-title">Want answers right here in Tandem?</p>
                    <p class="iw-hint-text">
                      Claude Desktop answers only when you ask it something in Claude Desktop.
                      To get answers here as you send them, Tandem can run its own Claude in the
                      background. That needs Claude Code, a separate app from Anthropic.
                      Installing it doesn't change your Claude Desktop setup.
                    </p>
                  {/if}
                  <div>
                    <button
                      type="button"
                      class="iw-btn iw-btn-secondary"
                      onclick={installFromOffer}
                      disabled={cliStatus.installing}
                      data-testid="integration-wizard-claude-code-offer-install"
                    >
                      {cliStatus.installing ? "Installing…" : "Install Claude Code"}
                    </button>
                  </div>
                  {#if cliStatus.installError}
                    <div
                      class="iw-banner-warning"
                      role="alert"
                      data-testid="integration-wizard-claude-code-offer-error"
                    >
                      {@render warningIcon()}
                      <span>{cliStatus.installError}</span>
                    </div>
                  {/if}
                {/if}
              </div>
            {/if}
            <!-- First-run dismissal is persisted per server version, so the
                 wizard never auto-reopens. Tell the user where the way back is
                 before they close it (#1022). -->
            {#if walkthrough && picksClaudeCode && !wizard.detecting}
              <div class="iw-start-mode" data-testid="integration-wizard-start-mode">
                <SettingsTandemClaudeSection
                  startModeOnly
                  onBusyChange={(busy) => (startModeBusy = busy)}
                />
              </div>
            {/if}
            <p
              class="iw-hint-text iw-reopen-hint"
              data-testid="integration-wizard-reopen-hint"
            >
              {#if walkthrough}
                This opens again the next time you start Tandem, until you keep your setup or
                connect.
              {:else}
                Not now? You can reopen this wizard anytime from Settings → AI Assistant.
              {/if}
            </p>
          </section>
        {:else if wizard.step === "applying"}
          <section class="iw-step iw-center" data-testid="integration-wizard-step-applying">
            {@render loadingDots("Connecting Claude…")}
            <p class="iw-hint-text">Updating Claude's settings file. This takes a second.</p>
          </section>
        {:else if wizard.step === "done"}
          <section class="iw-step" data-testid="integration-wizard-step-done">
            <div class="iw-done-header">
              {#if doneHeaderState === "connected"}
                <svg
                  class="iw-done-check"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path class="iw-check-path" d="M4 13l5 5L20 7" />
                </svg>
              {:else if doneHeaderState === "waiting"}
                <svg
                  class="iw-done-waiting"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 7.5V12l3 2" />
                </svg>
              {:else}
                {@render warningIcon("iw-done-waiting")}
              {/if}
              <h3 class="iw-done-title">
                {#if doneHeaderState === "connected"}
                  Claude is connected to Tandem
                {:else if doneHeaderState === "waiting"}
                  Config written — waiting for Claude to connect
                {:else}
                  Partly connected
                {/if}
              </h3>
            </div>
            {#if reachability.phase === "verifying"}
              <div class="iw-verifying" data-testid="integration-wizard-step-verifying">
                {@render loadingDots("Verifying Claude can reach Tandem…")}
              </div>
            {/if}
            {#if wizard.applyResults.length > 0}
              <div class="iw-results">
                {#each wizard.applyResults as result (result.id)}
                  <div
                    class="iw-result iw-result-{result.status}"
                    data-testid="integration-wizard-apply-result-{result.id}"
                  >
                    <span class="iw-result-mark" aria-hidden="true">
                      {#if result.status === "applied"}
                        {@render checkIcon()}
                      {:else if result.status === "skipped"}
                        —
                      {:else}
                        {@render warningIcon()}
                      {/if}
                    </span>
                    <span class="iw-result-text">
                      <span class="iw-result-name">{resultLabel(result)}</span>
                      {#if result.status === "applied"}
                        <span class="iw-result-detail">Connected</span>
                        {@render reachabilityLine(result.id)}
                        {@render pushSupportLine(result.id)}
                      {:else if result.status === "skipped"}
                        <span class="iw-result-detail">
                          Left unchanged (already set up, or couldn't be safely edited)
                        </span>
                      {:else}
                        <span class="iw-result-detail">{resultErrorText(result)}</span>
                      {/if}
                    </span>
                  </div>
                {/each}
              </div>
            {/if}
            <div class="iw-whats-next" data-testid="integration-wizard-whats-next">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="9" />
                <path d="M12 11v5" />
                <path d="M12 8h.01" />
              </svg>
              <span>
                {#if whatsNext === "connected"}
                  Claude is connected and talking to Tandem. Ask it to open a document.
                {:else if whatsNext === "unreachable"}
                  Tandem doesn't seem to be running. Start Tandem, then restart Claude and run
                  <code class="iw-code-inline">/mcp</code>.
                {:else if whatsNext === "stdio-only"}
                  Open Claude Desktop to start using Tandem.
                {:else if whatsNext === "tandem-claude"}
                  Open the chat panel to talk to Tandem's own Claude. Claude Desktop works with
                  Tandem as before.
                {:else if whatsNext === "installed-here"}
                  <!-- Points below only when there is a line there: an Apply
                       whose answer timed out has none. -->
                  Claude Desktop works with Tandem as before.{#if tandemClaudeLine}{" "}The line
                    below says what happened to Tandem's own Claude.{/if}
                {:else}
                  Restart Claude Code, then type <code class="iw-code-inline">/mcp</code> to verify —
                  or just ask Claude to open a document.
                {/if}
              </span>
            </div>
            {#if tandemClaudeLine}
              <p class="iw-hint-text" data-testid="integration-wizard-tandem-claude">
                {tandemClaudeLine}
              </p>
            {/if}
            {#if tandemClaudeNeedsSignIn(wizard.tandemClaude, tandemClaudeLive) && onLauncherRemedy}
              <!-- #2199: only while the status says sign-in, so it never fires a
                   relaunch over the start an Apply just began. Through App's
                   one remedy dispatcher (AI_CTA["sign-in"] → restart). -->
              <div>
                <button
                  type="button"
                  class="iw-btn iw-btn-secondary"
                  onclick={() => onLauncherRemedy("sign-in")}
                  data-testid="integration-wizard-check-sign-in"
                >
                  Check sign-in
                </button>
              </div>
            {/if}
            {#if isTauriRuntime() && wizardAutostartStatus !== null && !wizardAutostartBlocked}
              <label class="iw-autostart" data-testid="integration-wizard-autostart">
                <input
                  type="checkbox"
                  data-testid="integration-wizard-autostart-toggle"
                  checked={wizardAutostartStatus.enabled}
                  disabled={wizardAutostart.loading}
                  onchange={(e) => void toggleWizardAutostart(e.currentTarget)}
                />
                <span>
                  <span class="iw-autostart-title">Start Tandem when my computer starts</span>
                  <span class="iw-autostart-sub">
                    So Tandem is already running when you ask Claude to open a document — if it
                    isn't, Claude starts with no Tandem tools at all. Starts minimized to the
                    tray; your AI assistant isn't launched until you open the window.
                  </span>
                </span>
              </label>
              {#if wizardAutostart.error}
                <div class="iw-autostart-error" data-testid="integration-wizard-autostart-error">
                  {wizardAutostart.error}
                </div>
              {/if}
            {/if}
            {#if wizard.channelRegistered !== null && whatsNext !== "stdio-only"}
              <div
                class="iw-push-mode"
                data-testid="integration-wizard-push-mode"
                data-push-mode={wizard.channelRegistered ? "shim" : "no-shim"}
              >
                <PushRoutesInfo />
                <!-- Route three. Every arm names the CLI flag. Nothing in the app
                     can turn the shim on: the apply route calls
                     `shouldRegisterChannelShim` with no override, and it returns
                     `override ?? false` (`server/integrations/apply.ts`). Its call
                     site says there is deliberately no wizard checkbox, and any docs
                     claiming otherwise are wrong — that claim was in three places
                     until 2026-08-09. The `{:else}` (non-registered) arm was a
                     fourth instance until #1432; the arm above it said "registered
                     HERE", the ambiguity that made the false one read as
                     consistent, so both were rewritten. #1817 split the
                     non-registered arm again on `isTauriRuntime()`: the desktop
                     app has no `tandem` command at all, so the same instruction
                     that works for an npm install dangled for a desktop one — the
                     desktop arm names the npm install step before the setup
                     command. `tests/docs/channel-shim-optin-claims.test.ts` guards
                     the "nothing in the app registers it" shape across all three
                     arms. The npm-package caveat is `doctor.ts`'s and is
                     load-bearing on this surface. -->
                {#if wizard.channelRegistered}
                  <p>
                    The channel shim is already registered for Claude Code, and it is the one
                    route that depends on neither of those gates. Registration alone does not
                    switch it on: start the session with
                    <code class="iw-code-inline"
                      >claude --dangerously-load-development-channels server:tandem-channel</code
                    >.
                  </p>
                {:else if isTauriRuntime()}
                  <!-- #1817: the desktop app has no `tandem` command at all (see
                       `doctor.ts`'s npm-package caveat above), so naming the
                       setup command with no path to running it left a desktop
                       user with a dangling instruction. Name the npm install
                       step first, in one line, before the command that needs it. -->
                  <p>
                    If Claude reports no Monitor tool at all, the channel shim is the one route
                    that depends on neither gate. This wizard cannot register it, and the desktop
                    app doesn't include the <code class="iw-code-inline">tandem</code> command needed
                    to — install it with
                    <code class="iw-code-inline">npm install -g tandem-editor@latest</code>, then run
                    <code class="iw-code-inline">tandem setup --apply --with-channel-shim</code>
                    from a terminal, then start each session with
                    <code class="iw-code-inline"
                      >claude --dangerously-load-development-channels server:tandem-channel</code
                    >. (Keep the global installed — the shim entry runs from it.)
                  </p>
                {:else}
                  <p>
                    If Claude reports no Monitor tool at all, the channel shim is the one route
                    that depends on neither gate. This wizard cannot register it — run
                    <code class="iw-code-inline">tandem setup --apply --with-channel-shim</code>
                    from a terminal (that flag is its only opt-in), then start each session with
                    <code class="iw-code-inline"
                      >claude --dangerously-load-development-channels server:tandem-channel</code
                    >.
                  </p>
                {/if}
                {#if pointsAtSettings}
                  <p data-testid="integration-wizard-settings-pointer">
                    These stay available in Settings&nbsp;→&nbsp;AI Assistant.
                  </p>
                {/if}
              </div>
            {/if}
          </section>
        {:else if wizard.step === "error"}
          <section class="iw-step iw-center" data-testid="integration-wizard-step-error">
            {@render warningIcon("iw-error-icon")}
            <h3 class="iw-error-title">Something went wrong while connecting</h3>
            {#if errorLead}
              <p class="iw-hint-text">{errorLead}</p>
            {/if}
            {#if wizard.errorMessage}
              <details class="iw-tech-details">
                <summary>
                  {@render chevronIcon()}
                  Technical details
                </summary>
                <pre class="iw-tech-text">{wizard.errorMessage}</pre>
              </details>
            {/if}
          </section>
          {/if}

          {#if wizard.step === "connect" || wizard.step === "done"}
            <section class="iw-more" data-testid="integration-wizard-more">
              <div class="iw-more-label">More integrations</div>
              {#if COWORK_ENABLED && isTauriRuntime()}
                <div class="iw-more-row">
                  <div class="iw-more-row-text">
                    <span class="iw-more-row-name">Cowork</span>
                    <span class="iw-more-row-detail">{coworkRowDetail}</span>
                  </div>
                  {#if coworkStatus.status?.enabled}
                    <span class="iw-more-badge">
                      {@render checkIcon()}
                      Enabled
                    </span>
                  {:else if coworkVariant === "normal"}
                    <button
                      type="button"
                      class="iw-btn iw-btn-secondary iw-more-btn"
                      onclick={openCoworkView}
                      aria-label="Set up Cowork"
                      data-testid="integration-wizard-cowork-setup"
                    >
                      Set up
                    </button>
                  {/if}
                </div>
              {/if}
              {#if !BYO_MODELS_ENABLED}
                <div class="iw-more-row iw-more-row-disabled">
                  <div class="iw-more-row-text">
                    <span class="iw-more-row-name">AI models</span>
                    <span class="iw-more-row-detail">Bring your own model — coming soon</span>
                  </div>
                </div>
              {:else}
                <div class="iw-more-row">
                  <div class="iw-more-row-text">
                    <span class="iw-more-row-name">AI models</span>
                    <span class="iw-more-row-detail">Set up a local AI model, such as Ollama, LM Studio or llama.cpp</span>
                  </div>
                  <button
                    type="button"
                    class="iw-btn iw-btn-secondary iw-more-btn"
                    onclick={() => {
                      onClose("other");
                      onSetupModels?.();
                    }}
                    aria-label="Set up a local AI model"
                    data-testid="integration-wizard-models-setup"
                  >
                    Set up
                  </button>
                </div>
              {/if}
            </section>
          {/if}
        {/if}
      </div>

      <!-- Above the footer, on every step: Keep is offered on the done and
           error screens too, and a refusal there must not be silent. -->
      {#if walkthrough && view === "main" && wizard.keepError}
        <p role="alert" class="iw-keep-error" data-testid="integration-wizard-keep-error">
          {wizard.keepError}
        </p>
      {/if}

      <footer class="iw-footer">
        {#if view === "cowork"}
          <button
            type="button"
            class="iw-btn iw-btn-secondary"
            onclick={leaveCoworkView}
            data-testid="integration-wizard-cowork-back"
            disabled={coworkBusy}
          >
            Back
          </button>
          {#if coworkStatus.status?.enabled}
            <button type="button" class="iw-btn iw-btn-primary" onclick={leaveCoworkView}>
              Done
            </button>
          {:else if coworkProbe.preflight?.status === "blocked"}
            <button
              type="button"
              class="iw-btn iw-btn-primary"
              onclick={() => void coworkProbe.run()}
              disabled={coworkBusy || coworkProbe.probing}
              data-testid="integration-wizard-cowork-preflight-retry-btn"
            >
              {coworkProbe.probing ? "Checking…" : "Check again"}
            </button>
          {:else}
            <button
              type="button"
              class="iw-btn iw-btn-primary"
              onclick={enableCowork}
              disabled={coworkBusy}
              data-testid="cowork-enable-confirm-btn"
            >
              {coworkBusy ? "Enabling…" : "Enable Cowork"}
            </button>
          {/if}
        {:else if wizard.step === "connect"}
          {#if wizard.detecting}
            <button type="button" class="iw-btn iw-btn-secondary" onclick={close}>Cancel</button>
          {:else if wizard.existing.length === 0}
            <button type="button" class="iw-btn iw-btn-secondary" onclick={close}>Close</button>
            {@render keepButton(false)}
            <button
              type="button"
              class="iw-btn iw-btn-primary"
              onclick={retryDetection}
              data-testid="integration-wizard-check-again"
            >
              Check again
            </button>
          {:else}
            <button type="button" class="iw-btn iw-btn-secondary" onclick={close}>
              Not now
            </button>
            {@render keepButton(keepIsPrimary)}
            <button
              type="button"
              class="iw-btn {walkthrough && keepIsPrimary ? 'iw-btn-secondary' : 'iw-btn-primary'}"
              onclick={() => wizard.save()}
              disabled={wizard.picked.length === 0 || startModeBusy || keeping}
              data-testid="integration-wizard-connect-btn"
            >
              {connectLabel}
            </button>
          {/if}
        {:else if wizard.step === "applying"}
          <button type="button" class="iw-btn iw-btn-secondary" disabled>Connecting…</button>
        {:else if wizard.step === "done"}
          {#if anyApplyErrors}
            <!-- A target that keeps failing must not trap the user in the
                 walkthrough every launch: Keep writes nothing, so it is safe
                 whatever the apply did (#2198). -->
            {@render keepButton(false)}
            <button
              type="button"
              class="iw-btn iw-btn-secondary"
              onclick={retryDetection}
              data-testid="integration-wizard-done-retry"
            >
              Try again
            </button>
          {/if}
          <button
            type="button"
            class="iw-btn iw-btn-primary"
            onclick={close}
            data-testid="integration-wizard-done-close"
          >
            Done
          </button>
        {:else if wizard.step === "error"}
          <button type="button" class="iw-btn iw-btn-secondary" onclick={close}>Close</button>
          {@render keepButton(false)}
          <button
            type="button"
            class="iw-btn iw-btn-primary"
            onclick={retryDetection}
            data-testid="integration-wizard-error-retry"
          >
            Try again
          </button>
        {/if}
      </footer>
    </div>
  </div>
{/if}

<style>
  .iw-scrim {
    position: fixed;
    inset: 0;
    /* Theme-adaptive backdrop (cluster 3.2 modal recipe). */
    background: color-mix(in srgb, var(--tandem-bg) 70%, transparent);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--tandem-space-5);
    z-index: var(--tandem-z-above-titlebar);
  }

  .iw-dialog {
    background-color: var(--tandem-surface);
    color: var(--tandem-fg);
    border: 1px solid var(--tandem-border);
    /* Modal-family signature (cluster 3.2): r-5 corners + shadow-3, matching
       SettingsModal/ModelEdit (FirstRun/palette use shadow-4). Onboarding-card
       chrome — one padded card with flowing content (like FirstRun/ModelEdit),
       not SettingsModal's bordered fixed header/footer bars. */
    border-radius: var(--tandem-r-5);
    box-shadow: var(--tandem-shadow-3);
    width: 560px;
    max-width: calc(100vw - var(--tandem-space-6));
    max-height: min(640px, calc(100vh - var(--tandem-space-6)));
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-3);
    padding: var(--tandem-space-5);
    /* The whole card scrolls when a tall state overflows — header/footer flow
       with content rather than pinning, matching the onboarding-modal family. */
    overflow-y: auto;
    /* One above the scrim (sibling stacking) so the dialog sits over the
       titlebar like SettingsModal. */
    z-index: calc(var(--tandem-z-above-titlebar) + 1);
  }

  .iw-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--tandem-space-3);
    flex-shrink: 0;
  }

  .iw-header-text {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-1);
  }

  .iw-title {
    /* 18px·600 matches FirstRunModelPickerModal — the wizard's closest
       onboarding-modal sibling (text-lg is 17px; the family heading is 18). */
    font-size: 18px;
    font-weight: 600;
    margin: 0;
  }

  .iw-subtitle {
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg-muted);
    margin: 0;
  }

  /* Close button mirrors the cluster-3.2 modal family. */
  .iw-close {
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
    flex-shrink: 0;
  }
  .iw-close:hover,
  .iw-close:focus-visible {
    color: var(--tandem-fg);
    background: var(--tandem-surface-sunk);
    outline: none;
  }

  .iw-body {
    display: flex;
    flex-direction: column;
  }

  .iw-autostart {
    display: flex;
    align-items: flex-start;
    gap: var(--tandem-space-2);
    padding: var(--tandem-space-3);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-2);
    background: var(--tandem-surface-sunk);
    cursor: pointer;
  }
  .iw-autostart input {
    accent-color: var(--tandem-accent);
    margin-top: 2px;
    flex-shrink: 0;
  }
  .iw-autostart-title {
    display: block;
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg);
  }
  .iw-autostart-sub {
    display: block;
    margin-top: 2px;
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg-muted);
  }
  .iw-autostart-error {
    font-size: var(--tandem-text-xs);
    color: var(--tandem-error-fg);
  }
  .iw-step {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-4);
  }

  .iw-center {
    align-items: center;
    text-align: center;
    padding: var(--tandem-space-5) 0;
  }

  .iw-footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: var(--tandem-space-2);
    flex-shrink: 0;
  }

  .iw-btn {
    padding: var(--tandem-space-2) var(--tandem-space-4);
    font-size: var(--tandem-text-base);
    font-weight: 500;
    border-radius: var(--tandem-r-2);
    cursor: pointer;
    transition:
      background 140ms ease,
      border-color 140ms ease;
  }
  .iw-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .iw-btn-primary {
    border: 1px solid transparent;
    background: var(--tandem-accent);
    color: var(--tandem-accent-fg);
  }
  .iw-btn-primary:hover:not(:disabled) {
    background: var(--tandem-accent-hover);
  }
  .iw-btn-primary:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 2px;
  }
  .iw-btn-secondary {
    border: 1px solid var(--tandem-border-strong);
    background: var(--tandem-surface);
    color: var(--tandem-fg);
  }
  .iw-btn-secondary:hover:not(:disabled) {
    background: var(--tandem-surface-sunk);
  }
  .iw-btn-secondary:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 2px;
  }

  /* --- Connect: loading / empty / found --- */

  .iw-loading {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--tandem-space-3);
    padding: var(--tandem-space-5) 0;
    font-size: var(--tandem-text-base);
    color: var(--tandem-fg-muted);
  }

  .iw-dots {
    display: inline-flex;
    gap: 4px;
  }
  .iw-dot {
    width: 6px;
    height: 6px;
    border-radius: var(--tandem-r-circle);
    background: var(--tandem-fg-faint);
    animation: iw-dot-pulse 1.2s ease-in-out infinite;
  }
  .iw-dot:nth-child(2) {
    animation-delay: 0.15s;
  }
  .iw-dot:nth-child(3) {
    animation-delay: 0.3s;
  }
  @keyframes iw-dot-pulse {
    0%,
    80%,
    100% {
      opacity: 0.3;
      transform: scale(0.85);
    }
    40% {
      opacity: 1;
      transform: scale(1);
    }
  }

  .iw-intro {
    font-size: var(--tandem-text-base);
    line-height: 1.55;
    color: var(--tandem-fg);
    margin: 0;
  }

  .iw-cards {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
  }

  .iw-empty {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-3);
    padding: var(--tandem-space-4) 0;
  }
  .iw-empty-title {
    font-size: var(--tandem-text-md);
    font-weight: 600;
    margin: 0;
  }

  .iw-hint-text {
    font-size: var(--tandem-text-sm);
    line-height: 1.5;
    color: var(--tandem-fg-muted);
    margin: 0;
  }

  /* #2199's offer: a quiet block under the cards, not a banner. */
  .iw-offer {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
    padding: var(--tandem-space-3);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-3);
  }
  .iw-offer-title {
    font-size: var(--tandem-text-sm);
    font-weight: 600;
    margin: 0;
  }

  /* The parent .iw-step flex gap provides the spacing; only the tone differs
     from a regular hint (it's an aside, not step guidance). */
  .iw-start-mode {
    margin-top: var(--tandem-space-3);
  }

  .iw-keep-error {
    margin: 0;
    color: var(--tandem-error-fg);
    font-size: var(--tandem-text-sm);
  }

  .iw-reopen-hint {
    color: var(--tandem-fg-subtle);
  }

  .iw-code {
    align-self: flex-start;
    font-family: var(--tandem-font-mono);
    font-size: var(--tandem-text-sm);
    background: var(--tandem-surface-sunk);
    padding: var(--tandem-space-1) var(--tandem-space-2);
    border-radius: var(--tandem-r-2);
  }
  .iw-code-inline {
    font-family: var(--tandem-font-mono);
    font-size: var(--tandem-text-xs);
    background: var(--tandem-surface-sunk);
    padding: 1px 4px;
    border-radius: var(--tandem-r-2);
  }

  /* --- Advanced disclosure --- */

  .iw-advanced summary,
  .iw-tech-details summary {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
    cursor: pointer;
    list-style: none;
    padding: var(--tandem-space-2) 0;
    font-size: var(--tandem-text-sm);
    font-weight: 600;
    color: var(--tandem-fg);
    user-select: none;
  }
  .iw-advanced summary::-webkit-details-marker,
  .iw-tech-details summary::-webkit-details-marker {
    display: none;
  }
  /* Firefox/Safari paint the standard ::marker triangle over the custom
     chevron unless it's blanked too (matches CollapsibleSection). */
  .iw-advanced summary::marker,
  .iw-tech-details summary::marker {
    content: "";
  }

  .iw-chevron {
    width: 16px;
    height: 16px;
    color: var(--tandem-fg-subtle);
    transition: transform 140ms ease;
    flex-shrink: 0;
  }
  details[open] > summary .iw-chevron {
    transform: rotate(90deg);
  }

  .iw-advanced-body {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-3);
    padding: var(--tandem-space-2) 0 0;
  }

  .iw-banner-warning {
    display: flex;
    gap: var(--tandem-space-2);
    align-items: flex-start;
    padding: var(--tandem-space-3);
    background: var(--tandem-warning-bg);
    border: 1px solid var(--tandem-warning-border);
    border-radius: var(--tandem-r-3);
    color: var(--tandem-warning-fg-strong);
    font-size: var(--tandem-text-sm);
    line-height: 1.5;
  }
  .iw-banner-warning svg {
    width: 18px;
    height: 18px;
    flex-shrink: 0;
    margin-top: 1px;
  }
  /* Inherits the banner's warning foreground rather than --tandem-accent (the
     convention in neutral surfaces): accent-on-warning-bg loses the contrast
     the banner's own palette is tuned for. Underline carries the affordance. */
  .iw-banner-warning a {
    color: inherit;
    text-decoration: underline;
  }

  .iw-secret-row {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-1);
  }
  .iw-secret-label {
    /* Field-label recipe shared with .mem-label / .frm-label. */
    font-size: var(--tandem-text-xs);
    font-weight: 600;
    color: var(--tandem-fg);
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  .iw-secret-input {
    display: flex;
    gap: var(--tandem-space-2);
  }
  .iw-secret-input input {
    flex: 1;
    padding: var(--tandem-space-2);
    font-size: var(--tandem-text-base);
    font-family: var(--tandem-font-mono);
    background: var(--tandem-surface);
    color: var(--tandem-fg);
    border: 1px solid var(--tandem-border-strong);
    border-radius: var(--tandem-r-2);
  }
  .iw-secret-input input:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: -1px;
  }
  .iw-secret-stored {
    display: inline-flex;
    align-items: center;
    gap: var(--tandem-space-1);
    font-size: var(--tandem-text-sm);
    color: var(--tandem-success-fg-strong);
  }
  .iw-secret-stored svg {
    width: 14px;
    height: 14px;
  }
  .iw-secret-skipped {
    font-size: var(--tandem-text-sm);
    color: var(--tandem-warning-fg-strong);
  }

  /* --- Done --- */

  .iw-done-header {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-3);
  }
  .iw-done-check {
    width: 28px;
    height: 28px;
    flex-shrink: 0;
    /* Tints the currentColor stroke; matches the .iw-result-applied mark and
       the success badge / secret-stored text. */
    color: var(--tandem-success-fg-strong);
  }
  /* The not-yet-connected / partial header glyph — deliberately NOT green, so a
     "waiting" / "partly connected" headline never sits under a success check. */
  .iw-done-waiting {
    width: 28px;
    height: 28px;
    flex-shrink: 0;
    color: var(--tandem-fg-muted);
  }
  .iw-check-path {
    stroke-dasharray: 24;
    stroke-dashoffset: 0;
    animation: iw-check-draw 260ms ease-out;
  }
  @keyframes iw-check-draw {
    from {
      stroke-dashoffset: 24;
    }
    to {
      stroke-dashoffset: 0;
    }
  }
  .iw-done-title {
    font-size: var(--tandem-text-lg);
    font-weight: 600;
    margin: 0;
  }

  .iw-results {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
  }
  .iw-result {
    display: grid;
    grid-template-columns: 20px 1fr;
    gap: var(--tandem-space-2);
    align-items: start;
    padding: var(--tandem-space-3);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-3);
  }
  .iw-result-mark {
    width: 18px;
    height: 18px;
    display: grid;
    place-items: center;
  }
  .iw-result-mark svg {
    width: 100%;
    height: 100%;
  }
  .iw-result-applied .iw-result-mark {
    color: var(--tandem-success-fg-strong);
  }
  .iw-result-skipped .iw-result-mark {
    color: var(--tandem-fg-faint);
  }
  .iw-result-error {
    background: var(--tandem-error-bg);
    border-color: var(--tandem-error-border);
  }
  .iw-result-error .iw-result-mark {
    color: var(--tandem-error-fg-strong);
  }
  .iw-result-error .iw-result-name {
    color: var(--tandem-error-fg-strong);
  }
  .iw-result-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .iw-result-name {
    font-size: var(--tandem-text-base);
    font-weight: 600;
  }
  .iw-result-detail {
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg-muted);
  }
  .iw-result-error .iw-result-detail {
    color: var(--tandem-error-fg-strong);
  }

  /* Post-apply reachability sub-line under an applied row. */
  .iw-reachability {
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg-muted);
  }
  .iw-reachability-reachable {
    color: var(--tandem-success-fg-strong);
  }
  .iw-reachability-unreachable {
    color: var(--tandem-warning-fg-strong);
  }

  /* Muted, not `warning`. Nothing is broken or misconfigured — this is how the
     client works — and colouring it as a fault would say the opposite of the
     "Connected" line directly above it. Matches the neutral tone of the
     `no-push` send notice, which is `info` for the same reason. */
  .iw-push-support {
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg-muted);
  }

  /* Transient "Verifying…" banner above the result rows. */
  .iw-verifying {
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg-muted);
  }

  .iw-whats-next {
    display: flex;
    gap: var(--tandem-space-2);
    align-items: flex-start;
    padding: var(--tandem-space-3);
    background: var(--tandem-info-bg);
    border: 1px solid var(--tandem-info-border);
    border-radius: var(--tandem-r-3);
    font-size: var(--tandem-text-sm);
    line-height: 1.5;
    color: var(--tandem-info-fg-strong);
  }
  .iw-whats-next svg {
    width: 18px;
    height: 18px;
    flex-shrink: 0;
    margin-top: 1px;
  }

  /* Push-routes readout. ONE treatment for both arms since #1389: the old
     green/grey split tinted "configured" vs "polling", which read as
     configured-vs-degraded, and the unregistered arm is neither — it now leads
     with two push routes that need no shim at all. */
  .iw-push-mode {
    margin-top: var(--tandem-space-2);
    padding: var(--tandem-space-2) var(--tandem-space-3);
    border-radius: var(--tandem-r-3);
    font-size: var(--tandem-text-xs);
    line-height: 1.5;
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg-muted);
  }
  /* The block is now several paragraphs rather than one sentence; scoped so it
     cannot reach the `<p>`s in the Cowork sub-view. */
  .iw-push-mode p {
    margin: 0 0 var(--tandem-space-2);
  }
  .iw-push-mode p:last-child {
    margin-bottom: 0;
  }
  /* See the markup comment: the parent is a gapped flex column, so a box here
     would cost a gap whenever the region is empty — which is most of the time. */
  .iw-preflight-live {
    display: contents;
  }

  /* --- More integrations --- */

  .iw-more {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
    margin-top: var(--tandem-space-4);
    padding-top: var(--tandem-space-4);
    border-top: 1px solid var(--tandem-border);
  }
  .iw-more-label {
    font-size: var(--tandem-text-xs);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: var(--tandem-fg);
  }
  .iw-more-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--tandem-space-3);
    padding: var(--tandem-space-3);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-3);
  }
  .iw-more-row-disabled {
    opacity: 0.6;
  }
  .iw-more-row-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .iw-more-row-name {
    font-size: var(--tandem-text-base);
    font-weight: 600;
  }
  .iw-more-row-detail {
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg-muted);
  }
  .iw-more-btn {
    flex-shrink: 0;
    padding: var(--tandem-space-1) var(--tandem-space-3);
  }
  .iw-more-badge {
    display: inline-flex;
    align-items: center;
    gap: var(--tandem-space-1);
    flex-shrink: 0;
    font-size: var(--tandem-text-sm);
    font-weight: 600;
    color: var(--tandem-success-fg-strong);
  }
  .iw-more-badge svg {
    width: 14px;
    height: 14px;
  }

  /* --- Error --- */

  .iw-error-icon {
    width: 32px;
    height: 32px;
    color: var(--tandem-error-fg-strong);
  }
  .iw-error-title {
    font-size: var(--tandem-text-lg);
    font-weight: 600;
    margin: 0;
  }

  .iw-tech-details {
    align-self: stretch;
    text-align: left;
  }
  .iw-tech-text {
    font-family: var(--tandem-font-mono);
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg-muted);
    background: var(--tandem-surface-sunk);
    padding: var(--tandem-space-3);
    border-radius: var(--tandem-r-2);
    margin: 0;
    white-space: pre-wrap;
    word-break: break-word;
  }

  /* --- Reduced motion: both the OS preference and the in-app toggle. --- */
  @media (prefers-reduced-motion: reduce) {
    .iw-dot {
      /* The pulse keyframe starts at 0.3 opacity; freezing there leaves the
         dots nearly invisible, so pin a visible resting opacity. */
      animation: none;
      opacity: 0.7;
    }
    .iw-check-path {
      animation: none;
    }
    .iw-btn,
    .iw-chevron {
      transition: none;
    }
  }
  :global(body.tandem-reduce-motion) .iw-dot {
    animation: none;
    opacity: 0.7;
  }
  :global(body.tandem-reduce-motion) .iw-check-path {
    animation: none;
  }
  :global(body.tandem-reduce-motion) .iw-btn,
  :global(body.tandem-reduce-motion) .iw-chevron {
    transition: none;
  }
</style>
