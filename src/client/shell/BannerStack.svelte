<script lang="ts">
/**
 * The top-of-shell banner stack: the one element whose bottom edge the
 * formatting bar clears (`bannerStackHeight`, and the geometry contract in
 * index.html). It holds no state and runs no effect of its own; App.svelte
 * mounts it first in the shell, right after the title bar, and passes the
 * stores whole. Never destructure one, or its getters are read once.
 */
import { bannerStackHeight } from "../actions/bannerStackHeight.svelte.js";
import ConnectionBanner from "../components/ConnectionBanner.svelte";
import LicenseBanner from "../components/LicenseBanner.svelte";
import OnboardingTutorial from "../components/OnboardingTutorial.svelte";
import PendingUpdateBanner from "../components/PendingUpdateBanner.svelte";
import UpdaterBanner from "../components/UpdaterBanner.svelte";
import type { ConnectionBannerState } from "../hooks/useConnectionBanner.svelte";
import type { PendingUpdateBannerState } from "../hooks/usePendingUpdateBanner.svelte";
import type { TutorialState } from "../hooks/useTutorial.svelte";
import type { UpdaterBannerState } from "../hooks/useUpdaterBanner.svelte";
import type { WizardLifecycle } from "../hooks/useWizardLifecycle.svelte";
import type { YjsSyncState } from "../hooks/yjsSync.svelte";
import { isTauriRuntime } from "../tauri/runtime";

let {
  yjsSync,
  pendingUpdateBanner,
  updaterBanner,
  connectionBanner,
  tutorial,
  wizardLifecycle,
  onTrialRemindersOff,
}: {
  yjsSync: Pick<YjsSyncState, "serverRestarted" | "reconnect">;
  pendingUpdateBanner: Pick<PendingUpdateBannerState, "showBanner" | "check" | "dismiss">;
  updaterBanner: Pick<
    UpdaterBannerState,
    "showBanner" | "availableVersion" | "installing" | "install" | "dismiss"
  >;
  connectionBanner: Pick<ConnectionBannerState, "showBanner" | "dismiss">;
  tutorial: Pick<
    TutorialState,
    "tutorialActive" | "reviewed" | "asked" | "edited" | "allDone" | "dismissTutorial"
  >;
  wizardLifecycle: Pick<WizardLifecycle, "show" | "modelPickerOpen">;
  onTrialRemindersOff: (saved: boolean) => void;
} = $props();
</script>

<!-- Top-of-shell banner stack. Wrapped so its total height can be measured
     in ONE ResizeObserver and published as --tandem-banner-stack-bottom,
     which index.html folds into --tandem-fmtbar-top so the fixed
     formatting-bar pill sits below the banners instead of on top of their
     message text. See the geometry contract in index.html for why only the
     fmtbar re-applies that offset, and why it tracks the stack's bottom
     edge rather than its height.

     One wrapper rather than one observer per banner because LicenseBanner self-gates
     internally — this component cannot tell from state alone whether it has a box, so
     the wrapper's measured height is the only ground truth. Any future
     top-of-shell banner belongs INSIDE this element; a sibling added after
     it is invisible to the measurement and silently re-opens the overlap. -->
<div class="banner-stack" data-testid="banner-stack" use:bannerStackHeight>
  {#if yjsSync.serverRestarted}
    <div
      style="padding: var(--tandem-space-2) var(--tandem-space-4); background: var(--tandem-warning-bg); border-bottom: 1px solid var(--tandem-warning-border); font-size: 13px; color: var(--tandem-warning-fg-strong); text-align: center;"
    >
      Server restarted — refreshing documents
    </div>
  {/if}

  <!-- #1118. `visible` prop rather than an `{#if}` wrapper: the component owns
       its own persistent live-region host, which must outlive its content to
       announce at all. Already in #1431's target form. -->
  <PendingUpdateBanner
    visible={pendingUpdateBanner.showBanner}
    onCheck={pendingUpdateBanner.check}
    onDismiss={pendingUpdateBanner.dismiss}
  />

  <!-- #1431: `visible` props, not `{#if}` gates. Each banner now owns a live
       region that outlives its own message; gating from out here would put
       the region back inside the block that creates its text, which is the
       shape that never announces. Deliberately NOT one shared region over
       this stack: `role="status"` is implicitly atomic, so a single host
       would make a connection drop read out the trial countdown too — and
       would silently promote the "Server restarted" div above into a live
       region it was never meant to be. -->
  <UpdaterBanner
    visible={isTauriRuntime() && updaterBanner.showBanner}
    version={updaterBanner.availableVersion}
    installing={updaterBanner.installing}
    onInstall={() => { updaterBanner.install(); }}
    onDismiss={updaterBanner.dismiss}
  />

  <ConnectionBanner
    visible={connectionBanner.showBanner}
    onDismiss={connectionBanner.dismiss}
    onRetry={() => { yjsSync.reconnect(); }}
  />

  <!-- #1116: trial countdown. Self-gates (renders only during an active trial;
       silent when the gate is dark or a license is active). -->
  <LicenseBanner onRemindersOff={onTrialRemindersOff} />

  {#if tutorial.tutorialActive && !wizardLifecycle.show && !wizardLifecycle.modelPickerOpen}
    <!-- #1711: the getting-started checklist. In normal flow inside the
         measured stack, so it sits above the document rather than over it.
         Waits behind the first-run wizard and the model picker (#1123 M2b),
         whose scrim would bury it. useTutorial does not know about either:
         its ticks and completion timer keep running while the strip is
         hidden, and nothing ticks only because the scrim blocks the user. -->
    <OnboardingTutorial
      reviewed={tutorial.reviewed}
      asked={tutorial.asked}
      edited={tutorial.edited}
      allDone={tutorial.allDone}
      onDismiss={tutorial.dismissTutorial}
    />
  {/if}
</div>

<style>
  /* Preserve the measured banner height and slide-in. No clipping, display:contents,
     or extra spacing (index.html banner clearance contract). */
  .banner-stack {
    flex-shrink: 0;
  }
</style>
