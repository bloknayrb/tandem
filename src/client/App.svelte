<script lang="ts">
import type { Editor as TiptapEditor } from "@tiptap/core";
import { onDestroy, untrack } from "svelte";
import { API_SCRATCHPAD } from "../shared/api-paths";
import {
  BYO_MODELS_ENABLED,
  COWORK_ENABLED,
  canCompareWithDisk,
  Y_MAP_ANNOTATIONS,
} from "../shared/constants";
import { isUploadPath } from "../shared/paths";
import { isHeldInSoloMarker } from "../shared/sanitize";
import {
  type Annotation,
  type ChatMessage,
  isChatNoticeRow,
  type TandemNotification,
} from "../shared/types";
import { generateNotificationId } from "../shared/utils";
import { bannerStackHeight } from "./actions/bannerStackHeight.svelte.js";
import {
  createScratchpad,
  deriveCwdFromDocPath,
  relaunchClaudeCode,
  relaunchClaudeHere,
  SCRATCHPAD_EMPTY_STATE_DEBOUNCE_MS,
  saveStore,
  shouldAutoOpenScratchpad,
  startFreshClaudeCode,
  startTandemClaude,
  triggerSave,
  triggerSaveAs,
  turnOffTandemClaude,
} from "./actions/builtin.svelte.js";
import { mountActionExecutor } from "./actions/executor.js";
import { effectiveBindingLabels } from "./actions/keybindings.js";
import { scrollFade } from "./actions/scrollFade.svelte.js";
import { buildOverrides } from "./actions/shortcut-conflicts.js";
import ActivityTray from "./components/ActivityTray.svelte";
import AiOffNotice from "./components/AiOffNotice.svelte";
import { resolveActivityAction } from "./components/activityActions.js";
import CommandPalette from "./components/CommandPalette.svelte";
import CompareModal from "./components/CompareModal.svelte";
import ConnectionBanner from "./components/ConnectionBanner.svelte";
import CoworkAdminDeclinedModal from "./components/CoworkAdminDeclinedModal.svelte";
import EmptyState from "./components/EmptyState.svelte";
import ExternalConflictBanner from "./components/ExternalConflictBanner.svelte";
import FidelityReportBanner from "./components/FidelityReportBanner.svelte";
import FileOpenDialog from "./components/FileOpenDialog.svelte";
import FirstRunModelPickerModal from "./components/FirstRunModelPickerModal.svelte";
import HelpModal from "./components/HelpModal.svelte";
import IntegrationWizardModal from "./components/IntegrationWizardModal.svelte";
import KeptEditsBanner from "./components/KeptEditsBanner.svelte";
import LicenseBanner from "./components/LicenseBanner.svelte";
import OnboardingTutorial from "./components/OnboardingTutorial.svelte";
import PanelSlot from "./components/PanelSlot.svelte";
import PendingUpdateBanner from "./components/PendingUpdateBanner.svelte";
import ReadOnlyFileBanner from "./components/ReadOnlyFileBanner.svelte";
import ReviewOnlyBanner from "./components/ReviewOnlyBanner.svelte";
import SettingsModal, { SETTINGS_TAB_IDS } from "./components/SettingsModal.svelte";
import ToastContainer from "./components/ToastContainer.svelte";
import UpdaterBanner from "./components/UpdaterBanner.svelte";
import VersionHistoryModal from "./components/VersionHistoryModal.svelte";
import WakeStallBanner from "./components/WakeStallBanner.svelte";
import { isTauriRuntime } from "./cowork/cowork-helpers";
import Editor from "./editor/Editor.svelte";
import { annotationPluginKey } from "./editor/extensions/annotation";
import { authorshipPluginKey } from "./editor/extensions/authorship";
import { getFindState } from "./editor/extensions/find-replace.js";
import FindReplaceBar from "./editor/find-replace/FindReplaceBar.svelte";
import ScrollPill from "./editor/ScrollPill.svelte";
import SourceView from "./editor/SourceView.svelte";
import { highlightRemoverForTab } from "./editor/toolbar/highlight-remover";
import Toolbar from "./editor/toolbar/Toolbar.svelte";
import { bumpBackupsRevision } from "./hooks/backupsRevision.svelte";
import { createAccentHue } from "./hooks/useAccentHue.svelte";
import { createAcpAppBridge } from "./hooks/useAcpAppBridge.svelte";
import {
  AI_CTA,
  type AiCtaAction,
  type AiRemedy,
  createAiReadiness,
  ctaHandler,
} from "./hooks/useAiReadiness.svelte";
import {
  nextAnnotationId,
  prevAnnotationId,
  sortAnnotationsByPosition,
} from "./hooks/useAnnotationOrder.js";
import { createAnnotationPatterns } from "./hooks/useAnnotationPatterns.svelte";
import { createAnnotationReplies } from "./hooks/useAnnotationReplies.svelte";
import { matchShortcut, type ShortcutContext, type ShortcutId } from "./hooks/useAppShortcuts.js";
import {
  createCardSendNotice,
  createChatAnswerer,
  localChatSettingFor,
  noteChatSent,
  noteCtrlSynced,
  noteHeld,
  noteNoticeRowArrived,
  noteNotifyNotice,
  observeChatForAnswerer,
  setChatAnswererToastSink,
  settleSendLocalPeriod,
  takeSendRead,
} from "./hooks/useChatAnswerer.svelte";
import { createChatState } from "./hooks/useChatState.svelte";
import { createClosedTabStack } from "./hooks/useClosedTabStack.svelte";
import { createConnectionBanner } from "./hooks/useConnectionBanner.svelte";
import { createCwdDrift } from "./hooks/useCwdDrift.svelte";
import { createDensity } from "./hooks/useDensity.svelte";
import { createDocumentWorkspace } from "./hooks/useDocumentWorkspace.svelte";
import { createDragResize } from "./hooks/useDragResize.svelte";
import { createRootEditorFont } from "./hooks/useEditorFont.svelte";
import { createFileDrop } from "./hooks/useFileDrop.svelte";
import { shouldDispatchFindNav } from "./hooks/useFindShortcuts.js";
import { createFirstRunNeeded } from "./hooks/useFirstRunNeeded.svelte";
import { createHeadings } from "./hooks/useHeadings.svelte";
import { createHighContrast } from "./hooks/useHighContrast.svelte";
import { licenseStore } from "./hooks/useLicense.svelte";
import { createMarginPositions } from "./hooks/useMarginPositions.svelte";
import { createModels } from "./hooks/useModels.svelte";
import { modelsPageAccess } from "./hooks/useModelsWriteAccess.svelte";
import { createNotifications } from "./hooks/useNotifications.svelte";
import { createPendingUpdateBanner } from "./hooks/usePendingUpdateBanner.svelte";
import { createScratchpadPersistence } from "./hooks/useScratchpadPersistence.svelte";
import { createTabCycleKeyboard } from "./hooks/useTabCycleKeyboard.svelte";
import {
  pickTabByDigit,
  shouldIgnoreSaveAsShortcut,
  shouldIgnoreShortcut,
} from "./hooks/useTabKeyboardShortcuts.js";
import { createTabOrder } from "./hooks/useTabOrder.svelte";
import { createTandemModeBroadcast } from "./hooks/useTandemModeBroadcast.svelte";
import {
  createTandemSettings,
  resolveFont,
  setSettingsWriteRefusedHandler,
  TEXT_SIZE_PX,
} from "./hooks/useTandemSettings.svelte";
import { initTauriFileDrop, tauriFileDrop } from "./hooks/useTauriFileDrop.svelte";
import { createTheme } from "./hooks/useTheme.svelte";
import { createThreadAnswers } from "./hooks/useThreadAnswers.svelte";
import { createTutorial } from "./hooks/useTutorial.svelte";
import { createUpdateAvailable } from "./hooks/useUpdateAvailable.svelte";
import { createUpdaterBanner } from "./hooks/useUpdaterBanner.svelte";
import { createViewportWidth } from "./hooks/useViewportWidth.svelte";
import { createWebViewZoom } from "./hooks/useWebViewZoom.svelte";
import { createWindowAttention } from "./hooks/useWindowAttention.svelte";
import { createYjsSync } from "./hooks/yjsSync.svelte";
import { createEditorStageModel } from "./layout/editor-stage.svelte";
import { createLayoutModel } from "./layout/model.svelte";
import { createRailContentModel } from "./layout/rail-content.svelte";
import { createNotifierBackend } from "./notifications/backend";
import { createChatAttention } from "./notifications/chat-attention";
import { armChimes, playChime, preloadChimes } from "./notifications/chimes";
import {
  buildCommentNotificationText,
  type CommentAnswerItem,
  combineAttention,
  PENDING_REVEAL_MS,
  type PendingReveal,
  resolvePendingReveal,
  routeNotificationActivation,
  startCommentReveal,
  toCommentAnswerItem,
} from "./notifications/comment-attention";
import { chatStaleWaitMs, composerLine, takeBackNames, takeBackText } from "./ownership/owner-view";
import { loadPanelWidth, PANEL_MAX_WIDTH, PANEL_MIN_WIDTH } from "./panel-layout";
import {
  editAnnotation as marginEditAnnotation,
  removeAnnotation as marginRemoveAnnotation,
  replyToAnnotation as marginReplyToAnnotation,
  sendNoteToClaude as marginSendNoteToClaude,
} from "./panels/annotation-actions";
import { setCardSendRaise } from "./panels/card-send-raise";
import { motionOff } from "./panels/cardMotion";
import { claudeCodeOfferEligible } from "./panels/chat-claude-code-offer";
import { exportChatMarkdown } from "./panels/chat-export";
import { type GreetingAction, greetingNoteAction } from "./panels/chat-greeting";
import { insertChatMarkdown } from "./panels/chat-insert";
import MarginColumn from "./panels/MarginColumn.svelte";
import { isLeftMarginAnnotation, isRightMarginAnnotation } from "./panels/marginSides";
import PeekStrip from "./panels/PeekStrip.svelte";
import { resolveWithUndoToast } from "./panels/resolve-with-undo-toast";
import { setThreadAnswersContext } from "./panels/thread-answers-context";
import { useAnnotationReview } from "./panels/useAnnotationReview.svelte";
import { createChatResume } from "./panels/useChatResume.svelte";
import FormattingBar from "./shell/FormattingBar.svelte";
import TitleBar from "./shell/TitleBar.svelte";
import { addressedAiNotice, noticeAction } from "./status/addressed-ai-notice.js";
import { attributeActivity } from "./status/attributed-activity";
import {
  dismissDrift,
  driftDismissed,
  noteDriftSeen,
  optOutOfDriftNudge,
} from "./status/cwdDriftDismiss.svelte";
import StatusBar from "./status/StatusBar.svelte";
import {
  cwdDriftPill,
  type LauncherFailureDismissal,
  visibleLauncherFailure,
} from "./status/status-ai-view";
import DocumentTabs from "./tabs/DocumentTabs.svelte";
import { NOTIFICATION_ACTIVATED_EVENT } from "./tauri/notifications-invoke";
import { isRenamable } from "./types.js";
import { MCP_BASE_URL } from "./utils/backend-ports";
import { openFileForRuntime } from "./utils/browse-file";
import { confirmDialog } from "./utils/confirm";
import { createLaunchLatch } from "./utils/launch-latch.svelte";
import { planLicenseGraceNotice } from "./utils/license-ui";
import { resolveDefaultModelChip } from "./utils/model-chip";
import { shouldOfferModelPicker, type WizardCloseReason } from "./utils/model-first-run";
import { addRecentFile, loadRecentFiles, saveRecentFiles } from "./utils/recentFiles";
import { openServerPath } from "./utils/server-paths";
import { wireSidecarRestarted } from "./utils/sidecar-restart-toast";
import { createStaleEntryNudge } from "./utils/stale-entry-nudge";
import { wireStartupRejection } from "./utils/startup-rejection";
import { listenTauriEvent } from "./utils/tauri-event";
import { resolveWizardAutoOpen } from "./utils/wizard-auto-open";
import {
  readWizardDismissed,
  WIZARD_CLOSED_LAUNCH_KEY,
  WIZARD_DISMISSED_KEY,
} from "./utils/wizard-dismissal";

// `getRetryStrategy` is read lazily inside yjsSync (only after bootstrap), so it
// safely closes over `settingsState`, which is initialized further down.
const yjsSync = createYjsSync({
  getRetryStrategy: () => settingsState.settings.sidecarRetryStrategy,
});
onDestroy(() => yjsSync.destroy());

// #864: persist unsaved scratchpad content for recovery + warn before losing
// it. Logic lives in the hook to keep App.svelte minimal.
const scratchpadPersistence = createScratchpadPersistence(
  () => yjsSync.tabs,
  () => yjsSync.installId,
);
onDestroy(() => scratchpadPersistence.destroy());

// #1116/#1521: license gate (ADR-040). Polls /api/license/status. A keyless
// install refuses the AI, never the editor, so a transition needs no provider
// rebuild. Dark builds (the default until v1.0) poll once and go quiet.
licenseStore.start();
const acp = createAcpAppBridge();
onDestroy(() => {
  licenseStore.stop();
  acp.destroy();
});

// In-memory closed-tab history for Ctrl+Alt+T (reopen closed tab). Lifetime is
// the app session; resets on reload. See useClosedTabStack.ts for rationale.
const closedTabStack = createClosedTabStack();

const tabOrder = createTabOrder(() => yjsSync.tabs);
createTabCycleKeyboard(
  () => tabOrder.orderedTabs,
  () => yjsSync.activeTabId,
  (id) => yjsSync.setActiveTabId(id),
);

$effect(() => {
  const tabs = yjsSync.tabs;
  if (tabs.length === 0) return;
  try {
    const before = loadRecentFiles();
    let recent = before;
    for (const tab of tabs) {
      if (!isUploadPath(tab.filePath)) {
        recent = addRecentFile(recent, tab.filePath);
      }
    }
    if (recent.length !== before.length || recent.some((p, i) => p !== before[i])) {
      saveRecentFiles(recent);
    }
  } catch (err) {
    console.warn("[tandem] failed to sync recent files:", err);
  }
});

const settingsState = createTandemSettings();
// Models registry is the server-authoritative store singleton since M2 (#1123);
// the chip reads its `$state` getters, not `settingsState.settings.models`.
const modelsStore = createModels();
// `settings` is wholesale-reassigned on every settings write, so passing a
// getter that reads `settingsState.settings.selectionDwellMs` makes the effect
// consuming it track the WHOLE object — and rewrite `Y_MAP_DWELL_MS` on every
// theme change, hue drag, font pick and shortcut remap. This `$derived` memo
// narrows tracking to the one number, the same load-bearing pattern as
// `smartTypography` / `spellcheckOn` in `editor/Editor.svelte`.
const selectionDwellMs = $derived(settingsState.settings.selectionDwellMs);
const modeState = createTandemModeBroadcast(
  () => yjsSync.bootstrapYdoc,
  () => selectionDwellMs,
  // #1621: the broadcast must wait for the ctrl provider's first sync, or it
  // races it and loses a CRDT tie silently. `createChatState` below already
  // takes `ctrlInitialSyncComplete` for the same reason.
  () => yjsSync.ctrlInitialSyncComplete,
);

// Remapped-shortcut override layer (ADR-041). Rebuilt whenever the user's
// customShortcuts change; the keydown handler reads it at call time.
const shortcutOverrides = $derived(buildOverrides(settingsState.settings.customShortcuts));
// Effective (override ?? default) formatted labels for Help-modal reflection.
const effectiveShortcutLabels = $derived(effectiveBindingLabels(shortcutOverrides));

const visibleAnnotations = $derived(yjsSync.annotations);
// Below `visibleAnnotations` for readability, not out of necessity: the only
// eager read the factory performs is `settings.primaryTab`, and both the
// annotation thunk and the badge derivation are lazy. Moving it relative to
// `visibleAnnotations` is safe; the ordering just keeps the model next to what
// it reads. It still cannot rise above `settingsState` and `modeState`.
const layoutModel = createLayoutModel({
  settingsState,
  modeState,
  getAnnotations: () => visibleAnnotations,
});
// What the rail SHOWS, next to the model for whether it is shown (ADR-035 Unit
// 10c). **Since #1719 the reference runs one way only**: this model reads
// `layoutModel.activeRailTab` through a thunk, and `createLayoutModel` no
// longer references `railContent` at all -- the injected `closeTransientChat`
// is gone, because a tab switch made from inside a chat reveal is not a reason
// to tear the reveal down. Built second, after the `const` it reads, so there
// is no temporal-dead-zone question left in either direction.
const railContent = createRailContentModel({
  getActiveRailTab: () => layoutModel.activeRailTab,
  getEffectiveRightVisible: () => effectiveRightVisible,
  getFindBarOpen: () => findBarOpen,
  getEditor: () => editor,
  getActiveTabId: () => yjsSync.activeTabId,
  getVisibleAnnotations: () => visibleAnnotations,
  getFirstReviewTarget: () => review.getReviewTargets()[0],
});
const connectionBanner = createConnectionBanner(
  () => yjsSync.disconnectedSince,
  () => settingsState.settings.degradedBannerDelayMs,
);
const updaterBanner = createUpdaterBanner();
// #1118: "your update may not have completed". Fed by a Rust-side buffer read in
// `setup()`, so it is reachable even on a boot where the sidecar never starts —
// which is the boot it exists for.
const pendingUpdateBanner = createPendingUpdateBanner();
createWebViewZoom();

const openDocs = $derived(yjsSync.tabs.map((t) => ({ id: t.id, fileName: t.fileName })));

// #2167: the active document's activity, shown only from its holder, named.
const activeOwnerFields = $derived(
  yjsSync.activeTabId === null ? undefined : yjsSync.ownerFields.get(yjsSync.activeTabId),
);
const claudeActivity = $derived(
  attributeActivity(
    {
      status: yjsSync.claudeStatus ?? undefined,
      active: yjsSync.claudeActive,
      by: yjsSync.claudeBy ?? undefined,
      working: yjsSync.claudeWorking,
    },
    activeOwnerFields,
  ),
);
// #2358 PR 5b: the composer's "who answers" line (ownership design §10.2),
// from the active document's published owner fields, or from the summary with
// no tab. Null while ownership is off: a dark server publishes neither.
const ownerComposerLine = $derived(
  composerLine(activeOwnerFields, yjsSync.ownershipSummary, yjsSync.chatOwners),
);
const ownerTakeBackText = $derived(
  takeBackText(
    takeBackNames(
      yjsSync.tabs.map((t) => ({ fileName: t.fileName, fields: yjsSync.ownerFields.get(t.id) })),
    ),
  ),
);

// #1123 part B, R1.2: the switch's own notices are a trigger to re-read who answers chat. Called
// from the stream's message handler (an event handler). ADR-057 PR 2: a notice that a document's
// backups changed, or the stream reopening after a drop (whose missed notices are not replayed),
// makes the kept-edits banner re-read them. After the R1.2 call, so a throw here can never skip it.
const notifications = createNotifications({
  onStreamNotice: (n) => {
    noteNotifyNotice(n.dedupKey);
    // Only the active tab's banner is mounted, and a tab switch re-reads anyway.
    if (
      n.documentId === yjsSync.activeTabId &&
      (n.type === "unsaved-edits-kept" || n.dedupKey?.startsWith("restore-backup:"))
    ) {
      bumpBackupsRevision();
    }
  },
  onStreamOpen: bumpBackupsRevision,
});
// R3: the first local model's toast goes where every client toast goes, with
// its "Use it for chat" action; the store withdraws it once chat is local.
if (BYO_MODELS_ENABLED) {
  setChatAnswererToastSink({
    push: (n, action) => notifications.push(n, action),
    dismiss: (id) => notifications.dismiss(id),
    dismissActivity: (id) => notifications.dismissActivity(id),
  });
}
// The send notice (#1123): a card send in the local period raises the
// composer's `local-comment` toast. Its own `if`, never merged with the block
// above; the getters are read only when a raise runs (after mount), so
// `aiReadiness`, declared below, is safe here.
if (BYO_MODELS_ENABLED) {
  setCardSendRaise(
    createCardSendNotice({
      getHeld: () => aiReadiness.launcherHeldForLocalModel,
      getMode: () => modeState.tandemMode,
      getServerUnreachable: () => aiReadiness.serverUnreachable,
      push: (n) => notifications.push(n),
    }),
  );
}

// #1722/#1792: a settings blob written by a NEWER Tandem makes every
// `updateSettings` call a silent no-op — the theme picker, rail toggles,
// formatting-bar hide and decoration toggles all snap back with nothing said,
// because only SettingsModal renders the read-only banner. One registration
// covers all eleven call sites; `dedupKey` collapses repeated clicks.
setSettingsWriteRefusedHandler(() => {
  notifications.push({
    // `generateNotificationId()`, never `crypto.randomUUID()`: the latter is
    // secure-context-only and `undefined` over plain http to a LAN IP, which
    // is exactly the Cowork surface this refusal has to stay legible on.
    id: generateNotificationId(),
    timestamp: Date.now(),
    type: "general-error",
    severity: "warning",
    message:
      "That setting was not changed: your settings were written by a newer version of Tandem, so this version will not overwrite them. Update Tandem to change settings again.",
    dedupKey: "settings-readonly",
  });
});
// #2231: the licence grace-period notice in the activity tray. Tracks ONLY
// `licenseStore.status`; the tray is read and written inside `untrack`, so a
// tray change never re-runs this (and the push cannot loop back into it). An
// `$effect` over a store, not a Tiptap handler, so the coalescing-tick rule
// does not apply. The decision is `planLicenseGraceNotice`'s, unit-tested.
// Client-only: nothing here reaches Claude.
let licenseGraceHandled = false;
$effect(() => {
  const status = licenseStore.status;
  untrack(() => {
    const plan = planLicenseGraceNotice({
      status,
      activity: notifications.activity,
      handledThisLoad: licenseGraceHandled,
      now: Date.now(),
    });
    licenseGraceHandled = plan.handledThisLoad;
    for (const id of plan.dismissIds) {
      notifications.dismissActivity(id);
      // The pop too, so a grace warning never lingers beside "License activated".
      notifications.dismiss(id);
    }
    if (plan.push) notifications.push(plan.push);
  });
});

let activityOpen = $state(false);
const fileDrop = createFileDrop(notifications.push);
initTauriFileDrop(notifications.push);

// Surface sidecar restart failures (Tauri-only) as a generic toast. The
// Rust side emits "sidecar-restart-failed" with a stable code; the message
// is hard-coded here so no path, errno text, env var, or auth token from
// the underlying failure can ever reach the DOM. See #631.
if (isTauriRuntime()) {
  onDestroy(
    listenTauriEvent({
      loadEvent: () => import("@tauri-apps/api/event"),
      event: "sidecar-restart-failed",
      onEvent: () =>
        notifications.push({
          id: `sidecar-restart-failed-${Date.now()}`,
          type: "general-error",
          severity: "error",
          message: "Tandem server failed to restart.",
          dedupKey: "sidecar-restart-failed",
          timestamp: Date.now(),
          errorCode: "SIDECAR_RESTART_FAILED",
        }),
    }),
  );
}

// And the other half: a post-boot crash whose restart SUCCEEDED (#1959). The
// notification itself is built in `utils/sidecar-restart-toast.ts`, so this site
// only supplies the Tauri module loader and the push.
if (isTauriRuntime()) {
  onDestroy(
    wireSidecarRestarted({
      loadEvent: () => import("@tauri-apps/api/event"),
      push: (n) => notifications.push(n),
    }),
  );
}

// Tray "Setup AI Assistant" (Tauri-only): the Rust side emits
// "open-integration-wizard" after focusing the window. Re-dispatch the same
// window CustomEvent the Settings "Reopen wizard" affordance uses, so the
// wizard opens on demand. Replaces the old run_setup() tray round-trip removed
// in #477 PR 3c-ii-c.
if (isTauriRuntime()) {
  onDestroy(
    listenTauriEvent({
      loadEvent: () => import("@tauri-apps/api/event"),
      event: "open-integration-wizard",
      onEvent: () => connectAi(),
      // The tray item is the primary replacement for the removed run_setup()
      // round-trip: if its listener can't wire, clicking it would be a silent
      // no-op (Rust emits, nothing receives), so surface a recoverable warning.
      onWireFailed: () =>
        notifications.push({
          id: `open-wizard-listener-failed-${Date.now()}`,
          type: "launcher",
          severity: "warning",
          message:
            "Couldn't enable the Setup shortcut. Open Settings → Reopen wizard to configure integrations.",
          dedupKey: "open-wizard-listener-failed",
          timestamp: Date.now(),
        }),
    }),
  );
}

// Surface OS file-association open failures (Tauri-only) as a warning toast.
// Mechanism, the ordering constraint, and the reason the event carries no
// payload all live in `utils/startup-rejection.ts` — this site only supplies the
// Tauri module loaders and decides what a toast looks like.
if (isTauriRuntime()) {
  const cleanupStartupRejection = wireStartupRejection({
    loadCore: () => import("@tauri-apps/api/core"),
    loadEvent: () => import("@tauri-apps/api/event"),
    // The dedup key is scoped BY CODE, not shared across all startup rejections
    // (#1416). One OS batch can produce a validation refusal now and a delivery
    // verdict minutes later — when the user answers the server-failure dialog —
    // and a constant key merged those two into one toast with `count: 2`, which
    // counts toasts rather than files and can drop the first reason entirely.
    // Same-code repeats still collapse, which is the behaviour dedup is for.
    push: (message, code) =>
      notifications.push({
        id: `startup-file-rejected-${Date.now()}`,
        type: "general-error",
        severity: "warning",
        message,
        dedupKey: `startup-file-rejected:${code}`,
        timestamp: Date.now(),
        errorCode: "STARTUP_FILE_REJECTED",
      }),
  });
  onDestroy(cleanupStartupRejection);
}

let settingsModalOpen = $state(false);

const firstRun = createFirstRunNeeded();
// #2358 PR 5e: stale chat drives the stall banner beside the delivery round
// (ownership design §10.2; Bryan, 2026-11-24, "Yes, wire it (Recommended)").
// The clock ticks only while a published message reads stale, so a dark build
// (no facts) never arms it; `Math.max` with `Date.now()` keeps a stopped tick
// from under-counting when the facts change.
let chatStaleNow = $state(Date.now());
const chatStaleClockNeeded = $derived(chatStaleWaitMs(yjsSync.chatOwners, 0) !== null);
$effect(() => {
  if (!chatStaleClockNeeded) return;
  chatStaleNow = Date.now();
  const timer = setInterval(() => {
    chatStaleNow = Date.now();
  }, 30_000);
  return () => clearInterval(timer);
});
const chatStaleMs = $derived(
  chatStaleWaitMs(yjsSync.chatOwners, Math.max(chatStaleNow, Date.now())),
);

// AI-readiness (#1018/#1022): keys on launcher status, not the doc-sync "Synced"
// dot. Gate on the monotonic `firstRun.settled` (set true once, never reset) so
// a `refetch()` during a server blip can't bounce the chip back to "booting".
const aiReadiness = createAiReadiness({
  connected: () => yjsSync.connected,
  firstRunSettled: () => firstRun.settled,
  soloMode: () => modeState.tandemMode === "solo",
  aiNotice: () => licenseStore.ui.aiNotice,
  refreshLicence: () => licenseStore.refresh(),
  chatStaleMs: () => chatStaleMs,
});

// #1282 working-folder drift. Fed the SAME derivation the relaunch action uses, so the question
// asked and the action offered can never be about different folders. `deriveCwdFromDocPath` is the
// ONLY screen here on purpose — it rejects `upload://` (and anything else matching `scheme://`),
// and this is the one feature whose whole thesis is that the query side owns no predicate of its
// own. An `isUploadPath` check alongside it would be exactly that: a second copy, free to answer
// differently after either one is edited. Memoized to a STRING, not recomputed from `yjsSync.tabs`
// inside the hook's effect. `handleDocumentList` reassigns the whole tabs array on every
// `openDocuments` broadcast, most of which change nothing about the active tab; subscribing the
// effect to the array would abort the in-flight probe and restart the 1.5s settle timer on each
// one. `$derived`'s value equality absorbs the no-ops.
const driftCwd = $derived(
  deriveCwdFromDocPath(yjsSync.tabs.find((t) => t.id === yjsSync.activeTabId)?.filePath ?? null),
);
const cwdDrift = createCwdDrift(() => driftCwd);

/**
 * The drift the status bar may actually show: the server's verdict, minus the
 * suppression the user asked for, minus the states where the pill is suppressed
 * anyway.
 *
 * `cwdDriftPill` is called HERE and the result passed down, rather than computed
 * inside `StatusBar`, because two things need the same answer: the pill, and the
 * one-time explainer below whose copy points at that pill. Deriving the
 * explainer from `visibleCwdDrift` instead left its precondition strictly weaker
 * than the pill's render condition — during the window where `aiChip` is a stale
 * "restart", the explainer fired, spent the once-per-install token, and directed
 * the user to an amber chip that `cwdDriftPill` had suppressed. That is
 * lesson 90's shape exactly, and the irony was that both files' comments argue
 * the suppression logic must live in one place.
 *
 * User-facing suppression (per-pair dismissal, session backstop, opt-out) stays
 * in `cwdDriftDismiss`; the stale-CTA gate stays in `cwdDriftPill`. Each answers
 * in one place; this composes them once.
 */
const visibleCwdDrift = $derived.by(() => {
  const d = cwdDrift.drift;
  if (d === null) return null;
  return driftDismissed(d.claudeCwd, d.suggestedCwd) ? null : d;
});
// The RAW failure, not the dismissed-filtered one: the drift gate is a
// staleness check (the launcher is not running), which a dismissal doesn't change.
const cwdDriftView = $derived(
  cwdDriftPill(
    visibleCwdDrift,
    aiReadiness.chip,
    aiReadiness.launcherFailure,
    aiReadiness.launcherRestarting,
    aiReadiness.launcherStandby,
  ),
);

/**
 * In-memory dismissal of the "Tandem's Claude isn't running" button (rule in
 * `visibleLauncherFailure`). `lastError` persists until the next spawn, so
 * without it the button would sit beside a working terminal session all day.
 */
let dismissedLauncherFailure = $state<LauncherFailureDismissal | null>(null);
const launcherFailureShown = $derived(
  visibleLauncherFailure(
    aiReadiness.launcherFailure,
    dismissedLauncherFailure,
    aiReadiness.launcherRunEpoch,
  ),
);
function dismissLauncherFailure(): void {
  const failure = aiReadiness.launcherFailure;
  dismissedLauncherFailure =
    failure === null ? null : { failure, epoch: aiReadiness.launcherRunEpoch };
}

/** All three drift notices share the launcher channel and envelope; only the
 * severity and the words differ. */
function pushDriftNotice(severity: "info" | "warning", message: string): void {
  notifications.push({
    id: generateNotificationId(),
    type: "launcher",
    severity,
    message,
    timestamp: Date.now(),
  });
}

// One-time explainer, on the first drift this install ever SHOWS. An amber chip
// in the status bar cannot introduce a concept ("Claude Code scopes what it can
// read to one folder") that the user has never encountered; after the first row
// it is a reminder and the chip is enough on its own.
//
// Gated on `cwdDriftView`, the same value the pill renders from — the copy ends
// by pointing at that chip, so firing when the chip is suppressed would spend
// the once-per-install token on a notice about something not on screen.
$effect(() => {
  if (cwdDriftView === null || visibleCwdDrift === null || !noteDriftSeen()) return;
  pushDriftNotice(
    "info",
    `Claude is running in ${visibleCwdDrift.claudeCwd}. Claude Code reads a project's ` +
      "CLAUDE.md, .claude/ settings and git history from the folder it was started " +
      "in, so it can edit this document without seeing anything around it. The amber " +
      "folder chip in the status bar offers to move it.",
  );
});

/** The pill's action row. `relaunchClaudeHere` re-probes on its own (via the
 * injected `afterLauncherAction`), so both this and the palette command recover
 * the same way. */
function relaunchInDriftFolder(): void {
  relaunchClaudeHere();
}

function dismissDriftNudge(): void {
  const d = cwdDrift.drift;
  if (d === null) return;
  if (!dismissDrift(d.claudeCwd, d.suggestedCwd)) return;
  // The session backstop just tripped. Going quiet without saying so would
  // leave "Claude is in the right folder now" and "Tandem stopped mentioning
  // it" looking identical, which are opposite facts.
  pushDriftNotice(
    "info",
    "I'll stop mentioning Claude's working folder for the rest of this session. " +
      "“Relaunch Claude in this folder” is still in the command palette.",
  );
}

function optOutOfDriftNudgePermanently(): void {
  // A failed write degrades the promise to what it can actually keep — this
  // session — and says so, rather than claiming a durable opt-out it hasn't got.
  if (optOutOfDriftNudge()) {
    pushDriftNotice(
      "info",
      "Working-folder reminders are off. “Relaunch Claude in this folder” is still in the command palette.",
    );
    return;
  }
  pushDriftNotice(
    "warning",
    "Working-folder reminders are off for this session — this browser wouldn't let Tandem save the preference, so they'll be back next launch.",
  );
}

// Boot-race guard for the first-run wizard. The hook's boot fetch fires once at construction with
// no retry; in the desktop app the WebView loads immediately while the sidecar is still spawning
// (no `visible:false`, sidecar started on a background task), so a cold-start race can leave
// `needed=false` permanently. Re-check once the sidecar is confirmed reachable. `yjsSync.connected`
// is a sound readiness proxy: the connect path only builds the Hocuspocus provider AFTER a
// successful `GET :3479/api/info`, so `connected === true` implies `first-run-needed` (registered
// in the same route pass) is live. Latch only on a SUCCESSFUL refetch (component-scoped,
// non-reactive) so a transient failure lets a later reconnect retry; dismissal is still respected
// by isAutoOpenFirstRun. Skip entirely once `needed === true`: this recheck exists to recover a
// false NEGATIVE (the race), not to revalidate a value the wizard is already showing. Without this
// guard, a transient failure on this second, redundant fetch would unconditionally reset
// `needed=false` (fetchOnce's error path), yanking an already-auto-opened wizard out from under the
// user mid-flow.
let firstRunRecheckedOnConnect = false;
$effect(() => {
  if (yjsSync.connected && !firstRunRecheckedOnConnect && firstRun.needed !== true) {
    void firstRun.refetch().then((ok) => {
      if (ok) firstRunRecheckedOnConnect = true;
    });
  }
});

// #1123 (R1.1a): the same cold start for the model list. `main.ts` loads it once before mount with
// no retry, and on a desktop cold start that load is likely to fail while the sidecar spawns; the
// first-run local-model window is offered only once the list has loaded. So once the server is
// reachable and a load has FAILED, retry it — once per connection (a later reconnect retries a
// failed one). Keyed on `loadFailed`, never on "not loaded yet": the boot load waits for
// `initializeStore`'s one-time reconcile, and a retry fired before that would load the
// pre-reconcile list. Never while a load is running, and never from the effect body: `reload()`
// writes `$state` synchronously, so it runs in a promise continuation. Its own continuation, not
// inside the `firstRun` re-check's `.then` above, which runs only while `needed !== true`. The
// plain (non-reactive) latch is what stops a failed retry from re-firing this effect against the
// server in a loop.
let modelsReloadTriedThisConnection = false;
$effect(() => {
  if (!BYO_MODELS_ENABLED) return;
  if (!yjsSync.connected) {
    modelsReloadTriedThisConnection = false;
    return;
  }
  if (modelsReloadTriedThisConnection) return;
  if (modelsStore.loaded || !modelsStore.loadFailed || modelsStore.loading) return;
  modelsReloadTriedThisConnection = true;
  void Promise.resolve().then(() => {
    if (!modelsStore.loaded && !modelsStore.loading) return modelsStore.reload();
  });
});

/** Opens the Claude Code integration wizard (the "Connect AI" CTA). Reuses the
 *  existing manual-reopen event path so dismissal isn't burned (see the
 *  `tandem:open-integration-wizard` listener below). */
function connectAi(): void {
  window.dispatchEvent(new CustomEvent("tandem:open-integration-wizard"));
}

/** Re-polls launcher status twice after kicking off a launcher mutation, so
 *  the chip clears once Claude is back up instead of looking stuck until the
 *  next 8s background poll. The two staggered refreshes cover a slow cold
 *  start (MCP init / skill refresh). Shared by `restartClaude` and
 *  `startFreshClaude` — they differ only in which launcher action they kick
 *  off, not in how they wait for it. */
function refreshAiReadinessAfterLauncherAction(): void {
  setTimeout(() => aiReadiness.refresh(), 2_000);
  setTimeout(() => aiReadiness.refresh(), 5_000);
  // #1282: the launcher's cwd is not reactive state on this side — it lives
  // behind a loopback-only status field the drift route reads server-side. So a
  // relaunch that MOVES Claude changes nothing the drift effect is watching (the
  // document path is the same document), and the pill would keep naming the
  // folder Claude just left. Re-probe on the same staggered schedule.
  setTimeout(() => cwdDrift.refresh(), 2_000);
  setTimeout(() => cwdDrift.refresh(), 5_000);
}

/** Restarts the stopped Claude Code process (the "Restart Claude Code" CTA).
 * The re-probe is the action's own (`afterLauncherAction`), not this wrapper's —
 * it used to live here, which is how the palette entry point came to lack it. */
function restartClaude(): void {
  relaunchClaudeCode();
}

/** Drops Claude's saved conversation and restarts fresh (the EmptyState
 *  "Start a fresh conversation" secondary CTA) — irreversible, so it must
 *  never be an ambient CTA's default handler. See the `onStartFreshClaude`
 *  doc comment on `EmptyState`'s Props. */
function startFreshClaude(): void {
  startFreshClaudeCode();
}

/** The Start control (#2195): start Tandem's Claude from standby. The re-probe
 *  is the action's own, as with `restartClaude`. */
function startClaude(): void {
  startTandemClaude();
}

/** The off switch (#2195), from the chat panel. */
function turnOffClaude(): void {
  turnOffTandemClaude();
}

// --- Who answers chat (#1123 part B) -----------------------------------------
// The editor's read of the switch (`useChatAnswerer`), and what every chat
// and status surface derives from it. Every value here is null/false while
// `BYO_MODELS_ENABLED` is off, so a session or launcher status from a
// flag-on build changes nothing in a dark editor (R10.1).
const chatAnswerer = createChatAnswerer();
/** The local period, for the editor (Ruling B-16): a known read wins; the
 *  freshness-gated held flag counts only when the read is not known. */
const localPeriodNow = $derived(
  BYO_MODELS_ENABLED &&
    (chatAnswerer.known
      ? chatAnswerer.answerer === "local"
      : aiReadiness.launcherHeldForLocalModel),
);
/** The pill's local label (Ruling B-17), or null. */
const localChatSetting = $derived(
  BYO_MODELS_ENABLED
    ? localChatSettingFor(chatAnswerer, aiReadiness.launcherHeldForLocalModel)
    : null,
);
/** The pickup row's inputs (R5.5), or null while dark. */
const localPickupInputs = $derived(
  BYO_MODELS_ENABLED
    ? {
        runGeneration: chatAnswerer.runGeneration,
        sentLocal: chatAnswerer.sentLocal,
        readKnownLocal: chatAnswerer.known && chatAnswerer.answerer === "local",
        aiOff: licenseStore.ui.aiOff,
      }
    : null,
);
/** R6.2: the latest live notice row's text, for the chat's live region. */
let chatNoticeAnnouncement = $state("");
let noticeAnnounceTimer: ReturnType<typeof setTimeout> | null = null;
onDestroy(() => {
  if (noticeAnnounceTimer !== null) clearTimeout(noticeAnnounceTimer);
});
/** From `useChatState`'s notice detector (inside an effect): every write is
 *  deferred. Cleared first, so a second identical notice is announced too. */
function announceNoticeRows(rows: ChatMessage[]) {
  const text = rows[rows.length - 1]?.text ?? "";
  queueMicrotask(() => {
    chatNoticeAnnouncement = "";
    noteNoticeRowArrived();
    if (noticeAnnounceTimer !== null) clearTimeout(noticeAnnounceTimer);
    noticeAnnounceTimer = setTimeout(() => {
      noticeAnnounceTimer = null;
      chatNoticeAnnouncement = text;
    }, 100);
  });
}
// R1.2 triggers that come from reactive state. Each entry point writes no
// `$state` in this frame (the store defers), and runs untracked so the store's
// own state never becomes a dependency here. None runs while dark.
$effect(() => {
  if (!BYO_MODELS_ENABLED) return;
  const doc = yjsSync.bootstrapYdoc;
  const synced = yjsSync.ctrlInitialSyncComplete;
  if (doc && synced) untrack(() => noteCtrlSynced(doc));
});
$effect(() => {
  if (!BYO_MODELS_ENABLED) return;
  const held = aiReadiness.launcherHeldForLocalModel;
  untrack(() => noteHeld(held));
});

/** The chat panel's resume row (#2196): a chat sent while Tandem's Claude was
 *  stopped by choice, which the server is starting it to answer. */
const chatResumeState = createChatResume(
  aiReadiness,
  refreshAiReadinessAfterLauncherAction,
  () => {
    let latest: number | null = null;
    for (const m of chatState.messages) {
      if (m.author === "claude" && (latest === null || m.timestamp > latest)) latest = m.timestamp;
    }
    return latest;
  },
  // R5.6: no resume request, and no resume row, in the local period.
  () => localPeriodNow,
);

/** The chat panel's Start / Turn off control (#2195): Turn off while Tandem's
 *  Claude runs, Start while it is in standby, hidden otherwise (no launcher,
 *  a failure — whose own CTA is elsewhere — or a restart in progress). */
const tandemClaudeControl = $derived<"start" | "turn-off" | null>(
  aiReadiness.launcherRunning
    ? "turn-off"
    : // Not while the licence refuses the AI (#1521): Start would be refused;
      // and hidden beside the resume row (#2196), which carries its own remedy.
      aiReadiness.aiNotice === null &&
        aiReadiness.launcherStandby !== null &&
        !aiReadiness.launcherRestarting &&
        chatResumeState.view === null
      ? "start"
      : null,
);

// #2358 PR 5b: the palette's "Start Tandem's Claude" says what it takes back
// (design §10.2; Bryan, 2026-11-24, "Yes, all Starts (Recommended)"). The
// palette's commands are static, so the entry stays listed while Tandem's
// Claude runs; the sentence shows only while a Start would start it. Empty
// while ownership is off (no sentence), so the palette renders as before.
const NO_PALETTE_DETAILS: ReadonlyMap<string, string> = new Map();
const paletteDetails = $derived<ReadonlyMap<string, string>>(
  ownerTakeBackText !== null && !aiReadiness.launcherRunning
    ? new Map([["launcher-start", ownerTakeBackText]])
    : NO_PALETTE_DETAILS,
);

/** The "hasn't said hello" note's action (#2197): restart a Claude that is
 *  still running, otherwise the stopped launcher's own remedy. */
const greetingAction = $derived<GreetingAction | null>(
  greetingNoteAction({
    greetingLate: aiReadiness.greetingLate,
    serverUnreachable: aiReadiness.serverUnreachable,
    aiOff: aiReadiness.aiNotice !== null,
    stoppedByChoice: aiReadiness.launcherStandby !== null,
    busy: aiReadiness.launcherBusy,
    running: aiReadiness.launcherRunning,
    remedy: aiReadiness.launcherRemedy,
  }),
);

function onGreetingAction(action: GreetingAction): void {
  if (action === "relaunch") restartClaude();
  else aiCtaHandler(AI_CTA[action].action)();
}

function onResumeRemedy(remedy: AiRemedy): void {
  aiCtaHandler(AI_CTA[remedy].action)();
}

/** Every `AiCtaAction` → its handler, through the one dispatcher
 *  (`ctaHandler`, #1268, #1521, #2195). A binary `action === "restart" ? … : …`
 *  would send the `start` CTA to the integration wizard. */
function aiCtaHandler(action: AiCtaAction): () => void {
  return ctaHandler(action, {
    connect: connectAi,
    restart: restartClaude,
    start: startClaude,
    openLicenseSettings,
  });
}

// #1018 loud failures: ChatPanel (chat send) and Toolbar ("Send to Claude"
// comment) dispatch `tandem:addressed-ai` AFTER persisting. Two DIFFERENT
// silences get a notice here, and they are not the same problem:
//
//   1. No agent at all (`chip` non-null: unconfigured/stopped). The message
//      persists in the Y.Doc and is read whenever an agent next connects.
//   2. An agent IS attached but nothing is pushing to it — the hand-launched
//      session. It can read the document; it just won't be TOLD, so the comment
//      waits for the next `tandem_checkInbox`. This was previously silent: the
//      handler returned as soon as a session existed, which is exactly the
//      common case. "AI attached" is true and says nothing about delivery.
//
// Both AFFIRM the save and frame the gap as deferred delivery, never
// "failed/lost". State is read imperatively at event time (no reactive
// dependency, no loop). Notes/highlights never dispatch this (ADR-027 —
// they're private, never sent to AI).
$effect(() => {
  // A function, not an inline comparison. After the early return below,
  // TypeScript narrows `modeState.tandemMode` to `"tandem"` and keeps that
  // narrowing across the `await` — so an inline re-read compiles to a
  // provably-false comparison and TS rejects it. The mode genuinely can change
  // while the probe is in flight; a call the compiler cannot narrow is what
  // makes the re-read real rather than decorative.
  const isSoloNow = (): boolean => modeState.tandemMode === "solo";
  let busyRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const handleAddressedAi = async (e: Event) => {
    const via = (e as CustomEvent<{ via?: string }>).detail?.via;
    const viaKey = via ?? "chat";
    const noun = via === "comment" ? "Comment" : "Message";
    // Solo short-circuits before the probe so those sends don't pay for a
    // fetch whose answer `addressedAiNotice` would discard anyway.
    if (isSoloNow()) return;
    // A send usually starts a turn for Tandem's Claude; re-read the launcher
    // shortly so "Tandem's Claude is working…" doesn't wait out a whole poll.
    // One trailing timer, so a burst of sends costs one re-read.
    if (busyRefreshTimer !== null) clearTimeout(busyRefreshTimer);
    busyRefreshTimer = setTimeout(() => {
      busyRefreshTimer = null;
      aiReadiness.refreshLauncherStatus();
    }, 750);

    // Fast path: the polled state already proves silence — an agent is attached
    // (`chip === null`) and a consumer is confirmed. Staleness here can only
    // ever SUPPRESS a notice, never manufacture one, and suppression is the
    // direction #1083 does NOT care about. `=== "attached"` is load-bearing:
    // `"unknown"` must still fall through and probe.
    // Not for a comment in the local period (#1123 part B, R8.2): its toast
    // says chat is set to the local model even beside a notified session.
    if (
      aiReadiness.chip === null &&
      aiReadiness.pushDelivery === "attached" &&
      !(via === "comment" && localPeriodNow)
    ) {
      return;
    }

    // #1123 (#2433 M1): this chat send's own chat-answerer read, taken in the
    // send's frame (its capped wait starts now, beside the probe). Null for a
    // comment, a send that requested no read, and always while dark.
    const sendRead = viaKey === "chat" ? takeSendRead() : null;

    // ONE fresh /health read settles both branches. It re-confirms the session
    // — the polled value can be up to 8s stale, and an agent whose MCP
    // initialize landed after the last poll would otherwise get a false "no AI
    // is connected" notice (#1083) — and refreshes the push signal in the same
    // round trip.
    const probe = await aiReadiness.probeSession();
    let notice = addressedAiNotice({
      // Re-read across the await, don't reuse the pre-probe capture: a user who
      // switches to Solo while the probe is in flight would otherwise still get
      // a notice. Every input here is re-read for the same reason.
      soloMode: isSoloNow(),
      serverUnreachable: aiReadiness.serverUnreachable,
      probeAnswered: probe.answered,
      sessionLive: probe.sessionLive,
      chip: aiReadiness.chip,
      pushDelivery: aiReadiness.pushDelivery,
      startingForMessage: viaKey === "chat" && chatResumeState.pending,
      via: via === "comment" ? "comment" : "chat",
      acpActive: acp.active,
      // Re-read after the await, like every input here.
      localPeriod: localPeriodNow,
    });
    // A chat's "no AI" notices are the only ones the local period can change
    // (rule 7). When this send requested a read, decide them after it settles
    // (capped), so the toast cannot contradict the pickup row. No re-probe:
    // the probe's answer is reused; every other input is re-read.
    if (
      (notice?.kind === "no-agent" || notice?.kind === "no-push") &&
      viaKey === "chat" &&
      sendRead !== null
    ) {
      const localPeriodAfterRead = await settleSendLocalPeriod(sendRead);
      notice = addressedAiNotice({
        soloMode: isSoloNow(),
        serverUnreachable: aiReadiness.serverUnreachable,
        probeAnswered: probe.answered,
        sessionLive: probe.sessionLive,
        chip: aiReadiness.chip,
        pushDelivery: aiReadiness.pushDelivery,
        startingForMessage: viaKey === "chat" && chatResumeState.pending,
        via: "chat",
        acpActive: acp.active,
        localPeriod: localPeriodAfterRead,
      });
    }
    if (notice === null) return;

    // The branching lives in the pure, exhaustive `noticeAction`; App only pushes
    // what it returns. The CTA is dispatched through `ctaHandler`, never a binary
    // ternary: `chip` has six non-null members, and a `=== "connect"` test once
    // sent `setup` (Claude CLI not installed) down the restart branch.
    const toast = noticeAction(notice, noun);
    const cta = toast.cta;
    notifications.push(
      {
        id: `${toast.idPrefix}-${viaKey}-${Date.now()}`,
        type: "launcher",
        severity: toast.severity,
        message: toast.message,
        dedupKey: `${toast.idPrefix}-${viaKey}`,
        timestamp: Date.now(),
      },
      cta === null
        ? undefined
        : {
            label: AI_CTA[cta].label,
            onClick: aiCtaHandler(AI_CTA[cta].action),
          },
    );
  };
  // The DOM discards an async listener's promise, so a rejection would become
  // an unhandled rejection AND silently skip the notice — the user's comment
  // saved with nothing said, which is the failure this handler exists to fix.
  // Nothing can reject today (`fetchHealth` catches both the fetch and the
  // parse, `addressedAiNotice` is pure), but that safety is a cross-file
  // coupling no type enforces. Log rather than pushing a further toast: at this
  // point we genuinely do not know the delivery state, and inventing a message
  // about it would be the same guessing the rest of this handler refuses to do.
  const onAddressedAi = (e: Event) => {
    void handleAddressedAi(e).catch((err) =>
      console.error("[Tandem] addressed-ai notice failed:", err),
    );
  };
  window.addEventListener("tandem:addressed-ai", onAddressedAi);
  return () => {
    window.removeEventListener("tandem:addressed-ai", onAddressedAi);
    if (busyRefreshTimer !== null) clearTimeout(busyRefreshTimer);
  };
});

let dismissedForVersion = $state<string | null>(readWizardDismissed());
const wizardClosedLatch = createLaunchLatch(WIZARD_CLOSED_LAUNCH_KEY, () => firstRun.launchId);
let manuallyReopened = $state(false);
/** #1123: the first-run local-model window is shown in this page. Written in
 * exactly two places: true in `closeIntegrationWizard`, false in
 * `dismissModelPicker` (see the "First-run local-model window" block). */
let modelPickerShown = $state(false);
/** The window's one mount condition, also read by the tutorial gate and by
 * every entry point that refuses to open over it (RW-2). */
const modelPickerOpen = $derived(BYO_MODELS_ENABLED && modelPickerShown);

/** Dismiss the first-run rule for this server version — in memory even when
 * localStorage throws, so a storage-disabled browser is not re-prompted at
 * once (#2198 review). */
function dismissForVersion(version: string): void {
  dismissedForVersion = version;
  try {
    localStorage.setItem(WIZARD_DISMISSED_KEY, version);
  } catch {
    // localStorage unavailable — the server-side check re-prompts on next launch.
  }
}

// Server says first-run is needed AND the user hasn't dismissed this
// server version yet. `&&` (not `||`) so a stomped/absent localStorage
// value still triggers when the server says it's needed.
// `firstRun.needed` is intentionally MCP-anchored: the Node server can only
// see MCP-client config (it has no visibility into model state, which lives
// in client localStorage, or Cowork state, which lives behind Tauri). The
// unified wizard surfaces models + Cowork client-side under "More
// integrations" — do NOT try to make `needed` "smart" about them.
//
// The v1.0 walkthrough (#2198) ignores the per-version dismissal — closing it
// brings it back next launch — see `resolveWizardAutoOpen`.
const isAutoOpenFirstRun = $derived(
  resolveWizardAutoOpen({
    needed: firstRun.needed,
    walkthrough: firstRun.walkthrough,
    serverVersion: firstRun.serverVersion,
    dismissedForVersion,
    closedThisSession: wizardClosedLatch.active,
  }),
);
/** The version the walkthrough is owed on, for the wizard's Keep. */
const walkthroughVersion = $derived(firstRun.walkthrough ? firstRun.serverVersion : null);
const shouldShowWizard = $derived(manuallyReopened || isAutoOpenFirstRun);

// #1713: `manuallyReopened`'s own trigger already clears settingsModalOpen in
// its own handler (above), but `isAutoOpenFirstRun` is derived off an async
// first-run fetch and can flip true at any moment — including while Settings
// is open — with nothing to close it. Reading only `shouldShowWizard` (never
// settingsModalOpen) keeps this one-directional: no self-dependency risk, and
// it is a no-op on the already-safe manuallyReopened path.
$effect(() => {
  if (shouldShowWizard) settingsModalOpen = false;
});

// #1610: one "Review setup" toast per server version (`planStaleEntryNudge`), pushed untracked.
const staleEntryNudge = createStaleEntryNudge(notifications, connectAi);
onDestroy(() => firstRun.dispose());
$effect(() => {
  const { staleEntryClients: clients, staleEntryCheckPending: pending, serverVersion } = firstRun;
  const suppressed = firstRun.walkthrough || modelPickerOpen;
  const input = { clients, pending, serverVersion, wizardShowing: shouldShowWizard, suppressed };
  untrack(() => staleEntryNudge.update(input));
});

function closeIntegrationWizard(reason: WizardCloseReason = "other"): void {
  // #1123: what the wizard was, read before the writes below change it.
  const closeWasAutoOpen = isAutoOpenFirstRun;
  const closeWasManual = manuallyReopened;
  const closeWasWalkthrough = firstRun.walkthrough;
  // Only persist dismissal when this close ends an auto-open session.
  // A manual reopen → close where the server says `needed === false`
  // would otherwise burn the dismissal slot for `serverVersion`.
  //
  // The walkthrough (#2198) is NOT dismissed for the version: only Keep or a
  // successful Apply ends it, on the server. Closing it ends it for this
  // session alone.
  if (closeWasAutoOpen && firstRun.serverVersion !== null) {
    if (!firstRun.walkthrough) dismissForVersion(firstRun.serverVersion);
    wizardClosedLatch.mark();
  }
  manuallyReopened = false;
  // #1123 (W1): offer the first-run local-model window once, decided here and
  // only here — after the writes above, so the closing wizard no longer reads
  // as an open dialog. Never writes false: a wizard opened from the tray beside
  // an open window must not unmount it.
  if (
    BYO_MODELS_ENABLED &&
    shouldOfferModelPicker({
      reason,
      autoOpened: closeWasAutoOpen,
      manuallyReopened: closeWasManual,
      walkthrough: closeWasWalkthrough,
      loaded: modelsStore.loaded,
      savedModelCount: modelsStore.models.length,
      wizardShowing: shouldShowWizard,
      settingsOpen: settingsModalOpen,
      helpOpen: showHelp,
      paletteOpen,
      fileOpenDialogOpen,
      dismissed: modelPickerDismissed,
      pageCannotChangeModels: modelsPageAccess() === "foreign",
    })
  )
    modelPickerShown = true;
  wizardFocusClaudeCodeOffer = false;
  // Re-read: a successful Apply or Keep may have just ended the walkthrough on
  // the server, and a later Settings → Reopen must not show its copy again.
  // Only a walkthrough can change the answer this way.
  if (firstRun.walkthrough) void firstRun.refetch();
}

// --- The chat panel's offer to set up Tandem's own Claude (#2199) -------------
/** "Not now" holds until the next server launch, like the wizard's
 * closed-for-launch. */
const claudeCodeOfferDismissed = createLaunchLatch(
  "tandem:claude-code-offer-dismissed",
  () => firstRun.launchId,
);
/** The wizard was opened from the offer: it brings its own offer into view. */
let wizardFocusClaudeCodeOffer = $state(false);

function openWizardAtClaudeCodeOffer(): void {
  window.dispatchEvent(
    new CustomEvent("tandem:open-integration-wizard", { detail: { focus: "claude-code-offer" } }),
  );
}

const claudeCodeOfferOk = $derived(
  claudeCodeOfferEligible({
    launcherNotConfigured: aiReadiness.launcherNotConfigured,
    pushAttached: aiReadiness.pushDelivery === "attached",
    aiOff: licenseStore.ui.aiOff,
    solo: modeState.tandemMode === "solo",
    dismissed: claudeCodeOfferDismissed.active,
  }),
);

/** Keep this setup succeeded (#2198). Also dismiss the first-run rule, or a
 * user with nothing set up would match it on the next launch. */
function onWalkthroughKept(): void {
  if (firstRun.serverVersion !== null) dismissForVersion(firstRun.serverVersion);
}

// Sync dismissal state across tabs: if one tab dismisses (writes to
// localStorage), other open tabs see the `storage` event and update
// their reactive view. The event only fires in OTHER tabs — the writing
// tab updates `dismissedForVersion` synchronously above.
$effect(() => {
  const onStorage = (ev: StorageEvent) => {
    // Another tab's close stops FUTURE auto-opens here; it must not unmount a
    // wizard this tab is showing mid-flow (its own close cleans up after
    // itself — an unmount from here would skip that). Latch it open first.
    if (
      (ev.key === WIZARD_DISMISSED_KEY || ev.key === WIZARD_CLOSED_LAUNCH_KEY) &&
      isAutoOpenFirstRun
    ) {
      manuallyReopened = true;
    }
    if (ev.key === WIZARD_DISMISSED_KEY) {
      dismissedForVersion = ev.newValue;
    }
    wizardClosedLatch.onStorage(ev);
    claudeCodeOfferDismissed.onStorage(ev);
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
});

// SettingsClaudeCodeTab dispatches this when the user clicks "Reopen wizard".
// Listening here avoids threading another callback through every Settings tab.
$effect(() => {
  const onOpen = (ev: Event) => {
    manuallyReopened = true;
    // Only the chat panel's offer asks for this (#2199); any other reopen
    // clears it.
    wizardFocusClaudeCodeOffer =
      (ev as CustomEvent<{ focus?: string } | null>).detail?.focus === "claude-code-offer";
    settingsModalOpen = false;
    // Re-fetch first-run state so a reopen reflects any concurrent
    // persist from another tab / CLI.
    void firstRun.refetch();
  };
  window.addEventListener("tandem:open-integration-wizard", onOpen);
  return () => window.removeEventListener("tandem:open-integration-wizard", onOpen);
});

// #2195: the Settings section changed the start mode of Tandem's Claude.
// Choosing Off has already stopped it by the time the save answers, so one
// status read brings the pill and chat panel up to date without waiting out a
// whole poll.
$effect(() => {
  const onChanged = () => aiReadiness.refreshLauncherStatus();
  window.addEventListener("tandem:launcher-changed", onChanged);
  return () => window.removeEventListener("tandem:launcher-changed", onChanged);
});
let settingsBtnEl = $state<HTMLButtonElement | null>(null);

// Dev-only test hook for E2E specs that need to open the SettingsModal
// deterministically, independent of the keyboard shortcut. Exposed only in
// dev/test builds — stripped by `import.meta.env.DEV` in production.
if (import.meta.env.DEV) {
  (
    window as unknown as {
      __tandemTest?: {
        openSettingsModal: () => void;
        pushNotification: (n: TandemNotification) => void;
        activeDocumentId: () => string | null;
      };
    }
  ).__tandemTest = {
    openSettingsModal: () => {
      settingsModalOpen = true;
    },
    // Drives the activity center deterministically in E2E without the
    // SSE-connect race (the server's notify-stream has no buffer replay,
    // so a notification pushed before the EventSource connects is lost).
    // Exercises the real client `push` → ingest → tray + transient-pop path.
    pushNotification: (n: TandemNotification) => notifications.push(n),
    // Lets the activity-tray Retry E2E target a genuinely-open doc so the
    // onAction handler reaches triggerSave instead of the closed-doc fallback.
    activeDocumentId: () => yjsSync.activeTabId,
  };
}
let paletteOpen = $state(false);
let fileOpenDialogOpen = $state(false);

// Open-file action: native picker in Tauri, FileOpenDialog modal in the
// browser distribution. Error surfacing is owned by `openFileForRuntime` /
// `browseNativeFile` via the `onError` callback; void callers can fire-and-
// forget safely.
function requestOpenFile(): Promise<void> {
  // #1123 (RW-2): nothing opens over the first-run local-model window.
  if (modelPickerOpen) return Promise.resolve();
  return openFileForRuntime({
    isTauri: isTauriRuntime(),
    openModal: () => {
      fileOpenDialogOpen = true;
    },
    onError: (message) =>
      notifications.push({
        id: generateNotificationId(),
        type: "general-error",
        severity: "error",
        message,
        timestamp: Date.now(),
      }),
  });
}

// Issue #660 — titlebar settings-icon update-available dot. Acknowledged
// whenever the user opens Settings (any tab counts). Do NOT destructure:
// the `showDot` getter loses reactivity when pulled out.
const updateAvailable = createUpdateAvailable();

function openSettingsModalWithAck() {
  // cr-3 (#1713 follow-up): the effect above only closes Settings on the
  // false→true transition of shouldShowWizard — it does not re-fire while
  // the wizard is already showing, so it can't stop a later Settings open
  // from every entry point routed through here (keyboard shortcut, toolbar,
  // command palette, the model-chip shortcut). Refuse instead.
  if (shouldShowWizard) return;
  // #1123 (RW-2): nor over the first-run local-model window.
  if (modelPickerOpen) return;
  updateAvailable.acknowledge();
  settingsModalOpen = true;
}

// #1123 Label decision L2: the title bar's chip shows only while chat is set
// to the local model (the pill's own `localChatSetting`), the licence does not
// refuse AI, the list has loaded and the saved Default is an enabled local
// model. The whole decision is `resolveDefaultModelChip` (unit-tested); the
// `? : null` wrapper at the prop keeps the chip hidden while dark. Pinned by
// tests/client/app-model-chip-wiring.test.ts.
const defaultModelLabel = $derived(
  resolveDefaultModelChip({
    defaultModelId: modelsStore.defaultModelId,
    models: modelsStore.models,
    loaded: modelsStore.loaded,
    chatSetting: localChatSetting,
    aiOff: aiReadiness.aiNotice !== null,
  }),
);

// `initialTabId` is applied only on the closed → open transition, so a
// mid-open chip click leaves the user's current tab alone.
let nextSettingsTabId = $state<string | null>(null);

function openModelsSettings() {
  if (!settingsModalOpen) nextSettingsTabId = SETTINGS_TAB_IDS.models;
  openSettingsModalWithAck();
}

/** Settings → Claude Code (#2358 PR 5b): the composer line's "No AI will answer" pointer. */
function openClaudeCodeSettings() {
  if (!settingsModalOpen) nextSettingsTabId = SETTINGS_TAB_IDS.claudeCode;
  openSettingsModalWithAck();
}

/** Settings → License (#1521): the AI-off notice, the pill CTA and EmptyState. */
function openLicenseSettings() {
  if (!settingsModalOpen) nextSettingsTabId = SETTINGS_TAB_IDS.license;
  openSettingsModalWithAck();
}

function focusChat(): void {
  // Command/native focus is intentionally context-free. Only the explicit
  // Chat-tab selection capture path may attach an anchor to a message.
  railContent.setCapturedAnchor(null);
  layoutModel.selectRailTab("chat");
  // `openReveal` is a no-op over a pinned rail -- see the guard at its
  // definition, which is where the "pinned rails simply switch to Chat" rule
  // now lives.
  railContent.openReveal();
  // #2014's other entry order. `maybeHideFloat`'s reveal arm only stops the
  // right shell ENTERING the closing phase while chat is already revealed; a
  // reveal opened DURING an in-flight retreat (hover the collapsed rail, move
  // away, then hit the chat shortcut inside the 300 ms window) lands
  // `.floating` — which `revealOpen` alone sets -- on top of a `.float-closing`
  // nothing else clears, and the closing keyframe's `forwards` fill holds the
  // panel the user just summoned off-screen while `focusChat` focuses its
  // composer. Only `onRailShellEnter` and `maybeHideFloat` clear the flag, and
  // neither runs on this path. Cancelling the retreat is the right resolution
  // rather than deferring the reveal: the panel is already painted and the
  // reveal is an explicit user request for it to stay.
  cancelFloatClose("right");
  queueMicrotask(() =>
    document.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer-input"]')?.focus(),
  );
}

// Bind the builtin actions' dependency bag to THIS App instance's lifetime.
//
// Constructed here in script scope, not in `onMount`: builtins are registered at
// module import time and are reachable before mount, so deferring the bind would
// widen the window in which an action can find no deps. Every member below is an
// un-called arrow, so building the literal reads no `$state`.
//
// The `onDestroy` release is the half that matters. `Root.svelte` wraps `<App />`
// in `ErrorBoundary`, whose "Try to recover" button calls `reset()` — a real
// production remount. Without the release, actions (and in-flight ones that
// captured the bag before teardown) keep writing into the destroyed instance's
// closures, and their toasts vanish with no trace.
const actionExecutor = mountActionExecutor({
  getActiveTabId: () => yjsSync.activeTabId,
  getActiveDocumentPath: () => {
    const tab = yjsSync.tabs.find((t) => t.id === yjsSync.activeTabId);
    return tab && !isUploadPath(tab.filePath) ? tab.filePath : null;
  },
  // `opts` lets a non-launcher caller (the executor's failure funnel) classify
  // its toast correctly instead of inheriting `type: "launcher"`, and supply a
  // deterministic id. The default id is millisecond-keyed and ToastContainer
  // keys its `{#each}` on it when the toast has no `dedupKey` (`toastKey`), so
  // two such toasts pushed in the same millisecond are an `each_key_duplicate`
  // throw.
  notify: (severity, message, opts) => {
    notifications.push({
      id: opts?.id ?? `launcher-${Date.now()}`,
      type: opts?.type ?? "launcher",
      severity,
      message,
      timestamp: Date.now(),
      dedupKey: opts?.dedupKey,
    });
  },
  afterLauncherAction: refreshAiReadinessAfterLauncherAction,
  aiNotice: () => licenseStore.ui.aiNotice,
  openSettings: openSettingsModalWithAck,
  openVersionHistory,
  toggleSoloMode: () =>
    modeState.setTandemMode(modeState.tandemMode === "solo" ? "tandem" : "solo"),
  openFindBar: () => {
    findBarForceScope = "doc";
    findBarOpen = true;
  },
  openFindBarTabs: () => {
    findBarForceScope = "tabs";
    findBarOpen = true;
  },
  findNext: () => {
    const ed = editor;
    const findState = ed ? getFindState(ed.state) : undefined;
    if (ed && shouldDispatchFindNav(findState)) {
      ed.commands.findNext();
    } else {
      findBarForceScope = "doc";
      findBarOpen = true;
    }
  },
  findPrev: () => {
    const ed = editor;
    const findState = ed ? getFindState(ed.state) : undefined;
    if (ed && shouldDispatchFindNav(findState)) {
      ed.commands.findPrev();
    } else {
      findBarForceScope = "doc";
      findBarOpen = true;
    }
  },
  closeActiveTab: async () => {
    const id = yjsSync.activeTabId;
    if (id) await documentWorkspace.closeTabAndRecord(id);
  },
  openFileDialog: () => requestOpenFile(),
  toggleLeftPanel: () => toggleLeftPanel(),
  toggleRightPanel: () => toggleRightPanel(),
  reopenClosedTab: () => documentWorkspace.reopenClosedTab(),
  annotationNext: () => {
    const sorted = sortAnnotationsByPosition(visibleAnnotations);
    const nextId = nextAnnotationId(sorted, railContent.activeAnnotationId);
    if (nextId) {
      railContent.setActiveAnnotationId(nextId);
      const ann = sorted.find((a) => a.id === nextId);
      if (ann) review.scrollToAnnotation(ann);
    }
  },
  annotationPrev: () => {
    const sorted = sortAnnotationsByPosition(visibleAnnotations);
    const prevId = prevAnnotationId(sorted, railContent.activeAnnotationId);
    if (prevId) {
      railContent.setActiveAnnotationId(prevId);
      const ann = sorted.find((a) => a.id === prevId);
      if (ann) review.scrollToAnnotation(ann);
    }
  },
  // `activeOrFirstPending` resolves the accept/dismiss target: the selected
  // annotation, or the first pending review target when nothing is selected.
  // All three call sites in this file go through it, so the command palette and
  // the Ctrl+Enter shortcut cannot diverge (review finding).
  //
  // **Each one keeps its own `author !== "user"` guard, and that is load-bearing
  // rather than defensive.** The fallback branch is always a Claude target, but
  // the active branch returns whatever is selected -- which can be a user
  // highlight overlapping a Claude comment (#768). Folding the guard into the
  // model would also filter the fallback and change behaviour; a spec pins that.
  annotationAccept: () => {
    const cur = railContent.activeOrFirstPending();
    if (cur && cur.author !== "user") review.handleAccept(cur.id);
  },
  annotationDismiss: () => {
    const cur = railContent.activeOrFirstPending();
    if (cur && cur.author !== "user") review.handleDismiss(cur.id);
  },
  selectBlock: () => editor?.chain().focus().selectParentNode().run(), // selection-ok: user command
  toggleAuthorship: () => setAuthorshipVisible(!settingsState.settings.showAuthorship),
  toggleFormattingBar,
  toggleSourceView: () => documentWorkspace.requestToggleSourceView(),
  focusChat,
  save: async () => documentWorkspace.saveDocumentTarget(yjsSync.activeTabId, "save"),
  saveAs: async () => {
    await documentWorkspace.saveDocumentTarget(yjsSync.activeTabId, "save-as");
  },
});
onDestroy(() => actionExecutor.dispose());

// Toggle authorship visibility, auto-unmuting in one updateSettings call when
// the master overlay is on — same coherence rule as the per-type Decorations
// rows, so toggling authorship via Ctrl+Alt+A or the command palette while
// muted is never an invisible no-op (1.13). The Decorations dropdown's own
// authorship row folds the same unmute inside `toggleRow`.
function setAuthorshipVisible(visible: boolean): void {
  settingsState.updateSettings({
    showAuthorship: visible,
    ...(settingsState.settings.decorationsMuted ? { decorationsMuted: false } : {}),
  });
}

// Show/hide the floating formatting bar — shared by the palette action, the
// selection popup's swap button, the bar's own hide button (only reachable while
// visible, so it always hides) and the Ctrl+Alt+F shortcut. Hiding unmounts
// the bar (`{#if}` below), so if focus was on one of its buttons it would fall
// to <body>; hand it back to the editor instead.
function toggleFormattingBar(): void {
  const hiding = settingsState.settings.formattingBarVisible;
  const focusInBar =
    hiding && document.activeElement?.closest("[data-testid='formatting-bar']") != null;
  settingsState.updateSettings({ formattingBarVisible: !hiding });
  if (focusInBar) editor?.commands.focus();
}

// The authorship plugin reads its initial visibility from localStorage at
// construction time, so dispatch only on subsequent changes — first-run
// dispatch was the path that produced an effect-depth loop under prod
// scheduling (transaction → tick → effect rerun → dispatch …).
// Effective visibility folds in the master `decorationsMuted` overlay (1.13);
// reading settings inside the effect body keeps it reactive (NOT a frozen const).
let lastDispatchedAuthorship: boolean | null = null;
$effect(() => {
  const ed = editor;
  if (!ed) return;
  const s = settingsState.settings;
  const visible = !s.decorationsMuted && s.showAuthorship;
  if (lastDispatchedAuthorship === visible) return;
  const firstRun = lastDispatchedAuthorship === null;
  lastDispatchedAuthorship = visible;
  if (firstRun) return;
  untrack(() => {
    const tr = ed.state.tr.setMeta(authorshipPluginKey, { type: "toggle", visible });
    ed.view.dispatch(tr);
  });
});

// #596 → 1.13: per-type decoration visibility. Plugin reads localStorage at
// init; this handles flips. Effective visibility folds in `decorationsMuted`.
// The dedupe guard uses a positional encoding (NOT JSON.stringify, which would
// silently break on a later key reorder/spread → missed or redundant dispatch).
let lastDispatchedDecorations: string | null = null;
$effect(() => {
  const ed = editor;
  if (!ed) return;
  const s = settingsState.settings;
  const muted = s.decorationsMuted;
  const visible = {
    comment: !muted && s.showComments,
    highlight: !muted && s.showHighlights,
    note: !muted && s.showNotes,
  };
  const encoded = `${visible.comment ? 1 : 0}${visible.highlight ? 1 : 0}${visible.note ? 1 : 0}`;
  if (lastDispatchedDecorations === encoded) return;
  const firstRun = lastDispatchedDecorations === null;
  lastDispatchedDecorations = encoded;
  if (firstRun) return;
  untrack(() => {
    const tr = ed.state.tr.setMeta(annotationPluginKey, {
      type: "toggle-decorations",
      visible,
    });
    ed.view.dispatch(tr);
  });
});

$effect(() => {
  document.body.classList.toggle("tandem-reduce-motion", settingsState.settings.reduceMotion);
  return () => document.body.classList.remove("tandem-reduce-motion");
});

// When hover-reveal is on, the collapsed-rail `:hover → 28px` peek-grow is
// suppressed (CSS gates on this class) so hovering floats the full panel
// instead of nudging the editor 14px. Off → the classic peek-grow returns.
$effect(() => {
  document.body.classList.toggle(
    "tandem-rail-hover-reveal",
    settingsState.settings.railHoverReveal,
  );
  return () => document.body.classList.remove("tandem-rail-hover-reveal");
});

createTheme(
  () => settingsState.settings.theme,
  () => settingsState.settings.systemLightVariant,
  // #1368: native-theme push failures the user can act on (a Windows build that
  // cannot theme its menus) reach a toast instead of a console nothing reads.
  notifications.push,
);
createAccentHue(() => settingsState.settings.accentHue);
// #811: resolve the font from the ACTIVE tab's format so a tab switch
// re-derives. `activeTab` MUST be dereferenced inside this getter closure —
// hoisting the format into a const here would freeze the value at init and
// the $effect would never re-run on tab switch (stale-closure trap).
createRootEditorFont(() => resolveFont(settingsState.settings, activeTab?.format));
createDensity(() => settingsState.settings.density);
createHighContrast(() => settingsState.settings.highContrast);
createAnnotationPatterns(() => settingsState.settings.annotationPatterns);

$effect(() => {
  const px = TEXT_SIZE_PX[settingsState.settings.textSize];
  document.documentElement.style.setProperty("--tandem-editor-font-size", `${px}px`);
  return () => document.documentElement.style.removeProperty("--tandem-editor-font-size");
});

// Right rail tabs are hard-coded to Annotations + Chat; selection and the
// pending badge live in `layoutModel` (ADR-037, Unit 10b).

let showHelp = $state(false);

// --- Version history (ADR-057 PR 2) -----------------------------------------
// The document it was opened for, fixed while it is open: Claude switching the
// active tab must not retarget a restore. Null when closed.
let versionHistoryDocId = $state<string | null>(null);
const versionHistoryOpen = $derived(versionHistoryDocId !== null);
const versionHistoryTab = $derived(yjsSync.tabs.find((t) => t.id === versionHistoryDocId));
const versionHistoryFileName = $derived(versionHistoryTab?.fileName ?? "");
const versionHistoryCanCompare = $derived(
  versionHistoryTab !== undefined && canCompareWithDisk(versionHistoryTab),
);

/**
 * Open the Version history for `documentId`. The one entry point for the
 * palette, the kept-edits banner and the activity tray's "View".
 */
function openVersionHistory(documentId: string): void {
  // Not over another exclusive surface (the guards those surfaces keep for the
  // palette apply here too).
  if (settingsModalOpen || showHelp || shouldShowWizard || fileOpenDialogOpen) return;
  if (modelPickerOpen || compareOpen) return;
  if (!yjsSync.tabs.some((t) => t.id === documentId)) {
    notifications.push({
      id: `version-history-closed-${documentId}`,
      type: "general-error",
      severity: "warning",
      message: "Reopen the document to see its version history.",
      dedupKey: `version-history-closed:${documentId}`,
      timestamp: Date.now(),
    });
    return;
  }
  // A restore from source view would be undone by the stale draft's next
  // commit (see the conflict banner's mount comment below). Source view is the
  // active tab's state, so it only matters for the active document.
  if (documentId === yjsSync.activeTabId && documentWorkspace.inSourceView) {
    notifications.push({
      id: "version-history-source-view",
      type: "general-error",
      severity: "info",
      message: "Leave source view to use Version history.",
      dedupKey: "version-history-source-view",
      timestamp: Date.now(),
    });
    return;
  }
  versionHistoryDocId = documentId;
}

// The document's tab went away (closed by the user or by Claude): close too.
$effect(() => {
  const id = versionHistoryDocId;
  if (id !== null && !yjsSync.tabs.some((t) => t.id === id)) versionHistoryDocId = null;
});

// --- Compare with the file on disk (ADR-057 PR 4) ----------------------------
// Opened from the "changed on disk" banner. Read-only, so no source-view guard.
let compareDocId = $state<string | null>(null);
const compareOpen = $derived(compareDocId !== null);
const compareFileName = $derived(yjsSync.tabs.find((t) => t.id === compareDocId)?.fileName ?? "");

function openCompare(documentId: string): void {
  if (settingsModalOpen || showHelp || shouldShowWizard || fileOpenDialogOpen) return;
  if (modelPickerOpen || versionHistoryOpen) return;
  if (!yjsSync.tabs.some((t) => t.id === documentId)) return;
  compareDocId = documentId;
}

$effect(() => {
  const id = compareDocId;
  if (id !== null && !yjsSync.tabs.some((t) => t.id === id)) compareDocId = null;
});
let editor = $state<TiptapEditor | null>(null);
let marginLayerEl = $state<HTMLDivElement | null>(null);
let slashCommandMenuOpen = $state(false);
let findBarOpen = $state(false);
let findBarForceScope = $state<"doc" | "tabs">("doc");
let outlineFocusTrigger = $state(0);
let commentFocusTrigger = $state(0);
let annotationFocusRequest = $state<{ nonce: number; kind: "comment" | "note" } | null>(null);

function requestAnnotationComposer(kind: "comment" | "note"): void {
  annotationFocusRequest = { nonce: (annotationFocusRequest?.nonce ?? 0) + 1, kind };
}
let newTabMenuTrigger = $state(0);
// F2 (#1017): increment to start renaming the active tab. DocumentTabs owns the
// rename-edit state; this counter is its trigger, mirroring newTabMenuTrigger.
let renameTabTrigger = $state(0);

const leftPanelWidth = loadPanelWidth("left");
const rightPanelWidth = loadPanelWidth("right");

const dragResizeLeft = createDragResize({
  side: "left",
  initialWidth: leftPanelWidth,
  getVisible: () => effectiveLeftVisible,
});

const dragResizeRight = createDragResize({
  side: "right",
  initialWidth: rightPanelWidth,
  getVisible: () => effectiveRightVisible,
});

// Panel visibility + tab-move semantics are encapsulated by `layoutModel`
// (ADR-037). The model owns the orphan-rail rule, the solo-mode override
// for the right rail, and the `soloRailHidden`-clearing side-effect when
// toggling the right panel back on in solo mode.
const effectiveLeftVisible = $derived(layoutModel.leftVisible);
const effectiveRightVisible = $derived(layoutModel.rightVisible);
// After a keyboard-driven toggle the activated element unmounts (collapse
// zone → peek strip and vice versa). Without explicit focus restoration the
// browser drops focus to <body> and the user loses their tab position.
// queueMicrotask defers until after Svelte mounts the replacement element.
function focusToggleTarget(side: "left" | "right", nextVisible: boolean) {
  queueMicrotask(() => {
    const id = nextVisible ? `panel-edge-collapse-${side}` : `peek-strip-${side}`;
    const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    if (el) {
      el.focus();
    } else {
      console.warn(`[tandem] focusToggleTarget: ${id} not mounted; focus dropped to body`);
    }
  });
}
const toggleLeftPanel = () => {
  // Clear the transient float BEFORE the visibility commit so there is never a
  // frame with both `.collapsed.floating` and an expanded inline width (Svelte
  // batches both writes into one DOM update).
  pinFromFloat("left");
  railFloat.left = false;
  const nextVisible = !layoutModel.leftVisible;
  // A refused write (read-only settings blob, #659) means the rail does not
  // move, so there is no replacement element to chase focus into. **A
  // defensive skip of a state change that did not happen, not a focus fix**:
  // both ids `focusToggleTarget` can build are always mounted and merely
  // hidden, so the unguarded call resolved a hidden element and did nothing.
  // #1985's deduplicated refusal notification is the user-visible signal.
  if (!layoutModel.toggleLeft()) return;
  focusToggleTarget("left", nextVisible);
};
const toggleRightPanel = () => {
  if (railContent.revealOpen) {
    railPinSnap.right = true;
    // Was a raw `chatReveal = false`, which left `chatRevealDocumentId` set.
    // Routing through the closer clears it too -- a behaviour change, inert
    // today because the document-switch effect reads `chatReveal` first and
    // `focusChat` re-seeds both, but stated rather than discovered.
    railContent.closeReveal();
    requestAnimationFrame(() => (railPinSnap.right = false));
  }
  pinFromFloat("right");
  railFloat.right = false;
  const nextVisible = !layoutModel.rightVisible;
  // See `toggleLeftPanel`. The float-clearing writes and the reveal teardown
  // above deliberately stay ahead of this: re-ordering them to chase a rare
  // refusal risks the `.collapsed.floating` frame `toggleLeftPanel`'s opening
  // comment exists to prevent. So a refused pin still dismisses a hover float
  // and an open reveal, and the refusal notification explains the rest.
  if (!layoutModel.toggleRight()) return;
  focusToggleTarget("right", nextVisible);
};
// Pinning a floated rail: snap the shell to the float's width (no 14→full open
// replay) for the single commit frame, then restore the transition next frame.
// No-op when the rail isn't floating (a plain collapse/expand keeps its motion).
function pinFromFloat(side: RailSide) {
  if (!railFloat[side]) return;
  railPinSnap[side] = true;
  requestAnimationFrame(() => {
    railPinSnap[side] = false;
  });
}

// ── Rail motion (#798) + hover-reveal floating mode ───────────────────────
// Two independent behaviours layered on the always-mounted dual-layer shells:
//   1. A width/box-shadow transition on collapse/expand. `display:none` can't
//      transition, so on COLLAPSE we keep `.rail-full` displayed via a per-side
//      `animating` flag until the width transition ends, then drop it — at rest
//      the display:none guarantee (scroll-pop kill + Tab-order drop) holds.
//   2. Hover a CLOSED, non-pinned rail to float its full panel OVER the editor
//      (the 14px collapsed shell stays in flow, so the editor never reflows).
//      Click the edge/peek zone while floating to PIN (toggle*Panel). Float is
//      transient: it auto-hides when neither the pointer nor focus is inside.
type RailSide = "left" | "right";
const railAnimating = $state({ left: false, right: false });
// Per-side hover-float lifecycle is a small state machine: idle → floating
// (railFloat) → closing (railFloatClosing) → idle, the two phases mutually
// exclusive. railPinSnap is an orthogonal one-frame modifier (the float→pin
// exit), not a lifecycle phase. Kept as separate booleans because each maps 1:1
// to a CSS class; promote to an explicit enum if a fourth phase ever lands.
const railFloat = $state({ left: false, right: false });
// Set for ONE frame when a hover-float is pinned: the floated panel is already
// painted at full width over the editor, so the shell must snap to that width
// (transition suppressed) instead of replaying the 14→full open from collapsed,
// which would flash the panel away and regrow it. Cleared on the next rAF so
// later collapses still animate.
const railPinSnap = $state({ left: false, right: false });
// True while a hover-float is sliding BACK out to the minimized sliver. The
// panel stays mounted+painted (display:flex, positioned over the editor) and
// plays the reverse slide; a timer drops the flag once it's tucked away, at
// which point `.rail-full` reverts to display:none. Without this the panel just
// vanishes on mouseout instead of retreating into the edge.
const railFloatClosing = $state({ left: false, right: false });

// Plain (non-$state) refs: hover/animation timer handles + pointer/focus
// presence. Never rendered, so $state would only churn reactivity. Each
// handler clears its own side's timer before scheduling a new one; a single
// unmount-only $effect (below) clears them on teardown.
const HOVER_ENTER_MS = 120;
const HOVER_LEAVE_MS = 180;
const RAIL_ANIM_FALLBACK_MS = 400;
// Duration of the float-out slide; must match the slide-out keyframe duration in
// CSS so the `float-closing` flag drops exactly as the panel finishes tucking
// away (the keyframe's `forwards` fill holds it off-screen until then).
const FLOAT_CLOSE_MS = 300;
// The retreat path checks reduced motion (via `motionOff`, which OR-s the in-app
// setting with the OS query): the slide-in can ignore it (under `animation: none`
// the panel just appears, the correct reduced behaviour), but the closing phase
// holds the panel for FLOAT_CLOSE_MS, so without this gate an OS-reduce user (app
// setting off) would see it linger then vanish instead of dropping instantly.
// Mirrors the CSS `@media (prefers-reduced-motion)` guard.
const hoverTimer: Record<RailSide, ReturnType<typeof setTimeout> | undefined> = {
  left: undefined,
  right: undefined,
};
const closeTimer: Record<RailSide, ReturnType<typeof setTimeout> | undefined> = {
  left: undefined,
  right: undefined,
};
const animTimer: Record<RailSide, ReturnType<typeof setTimeout> | undefined> = {
  left: undefined,
  right: undefined,
};
const pointerInside: Record<RailSide, boolean> = { left: false, right: false };
const focusInside: Record<RailSide, boolean> = { left: false, right: false };

const railVisible = (side: RailSide) =>
  side === "left" ? effectiveLeftVisible : effectiveRightVisible;

// Abandon an in-flight retreat: drop the flag AND kill the timer that would
// otherwise drop it later (a live timer is harmless where the flag is already
// false, but leaving it armed means a second retreat's `clearTimeout` is the
// only thing standing between this side and a stale flag drop mid-slide).
// Callers are the two ways a retreat is called off: re-entering the shell, and
// opening the chat reveal over it (#2014).
function cancelFloatClose(side: RailSide) {
  clearTimeout(closeTimer[side]);
  railFloatClosing[side] = false;
}

function onRailShellEnter(side: RailSide) {
  pointerInside[side] = true;
  if (railVisible(side) || !settingsState.settings.railHoverReveal) return;
  clearTimeout(hoverTimer[side]);
  // Re-entered while the panel is sliding back out: cancel the retreat and snap
  // straight back to floating. The panel is still on screen, so skip the enter
  // delay (a delay here would let it finish collapsing and flash away first).
  if (railFloatClosing[side]) {
    cancelFloatClose(side);
    railFloat[side] = true;
    return;
  }
  hoverTimer[side] = setTimeout(() => {
    railFloat[side] = true;
  }, HOVER_ENTER_MS);
}

function maybeHideFloat(side: RailSide) {
  // Float stays open while EITHER the pointer or focus is inside the shell.
  if (pointerInside[side] || focusInside[side]) return;
  if (!railFloat[side]) return;
  railFloat[side] = false;
  // No retreat slide when the rail is pinned (still visible via its non-collapsed
  // state — there's nothing to retreat) or under reduced motion: drop straight to
  // the minimized sliver. Only a collapsed hover-float slides back into the edge.
  // An open chat reveal is the same kind of condition as the pinned arm: the
  // reveal owns the float chrome and is already painted over the editor, so there
  // is nothing to slide back into the edge. Without it, `.floating` (set via
  // railContent.revealOpen on the right shell) and `.float-closing` are
  // co-present and the closing keyframe's `forwards` fill holds the revealed
  // panel off-screen for FLOAT_CLOSE_MS. The `side === "right"` guard is
  // required, not defensive: revealOpen is a single app-global chat reveal
  // rendered only in the right shell, so an unguarded term would stop a
  // left-rail retreat from animating whenever chat is revealed on the right.
  if (
    railVisible(side) ||
    (side === "right" && railContent.revealOpen) ||
    motionOff(settingsState.settings.reduceMotion)
  ) {
    railFloatClosing[side] = false;
    return;
  }
  // Hand off to the closing phase: keep the panel mounted and let it slide back
  // into the edge, then drop the flag so `.rail-full` returns to display:none.
  railFloatClosing[side] = true;
  clearTimeout(closeTimer[side]);
  closeTimer[side] = setTimeout(() => {
    railFloatClosing[side] = false;
  }, FLOAT_CLOSE_MS);
}

function onRailShellLeave(side: RailSide) {
  pointerInside[side] = false;
  clearTimeout(hoverTimer[side]);
  hoverTimer[side] = setTimeout(() => maybeHideFloat(side), HOVER_LEAVE_MS);
}

function onRailShellFocusIn(side: RailSide) {
  focusInside[side] = true;
}

// Closes the focus-sticky hole: if focus leaves the shell entirely (e.g. the
// outline `jumpTo` moves focus into the editor) the mouseleave timer may never
// re-fire, so hide here instead — unless the pointer is still hovering.
function onRailShellFocusOut(side: RailSide, e: FocusEvent) {
  const shell = e.currentTarget as HTMLElement;
  const next = e.relatedTarget as Node | null;
  if (next && shell.contains(next)) return; // focus moved within the shell
  focusInside[side] = false;
  maybeHideFloat(side);
}

function onRailShellTransitionEnd(side: RailSide, e: TransitionEvent) {
  // Only the shell's OWN width transition clears the flag — `.rail-full.floating`
  // bubbles transform/opacity transitionends, and a future descendant width
  // transition would otherwise re-pop the content mid-collapse.
  if (e.propertyName !== "width" || e.target !== e.currentTarget) return;
  railAnimating[side] = false;
  clearTimeout(animTimer[side]);
}

// Drive the collapse `animating` flag off visibility changes. Read both derives
// to track them; mutate inside untrack so reduceMotion / prev-state reads don't
// add spurious deps.
// Seed with the mount-time visibility (untrack: this is a one-time snapshot the
// $effect below diffs against, not a reactive reference).
const prevRailVisible: Record<RailSide, boolean> = untrack(() => ({
  left: effectiveLeftVisible,
  right: effectiveRightVisible,
}));
$effect(() => {
  const lv = effectiveLeftVisible;
  const rv = effectiveRightVisible;
  untrack(() => {
    handleRailVisChange("left", lv);
    handleRailVisChange("right", rv);
  });
});
function handleRailVisChange(side: RailSide, visible: boolean) {
  if (visible === prevRailVisible[side]) return;
  const collapsing = prevRailVisible[side] && !visible;
  prevRailVisible[side] = visible;
  // Under reduced motion the width snaps (no transition → no transitionend), so
  // never set the flag: `.rail-full` drops to display:none synchronously.
  if (!collapsing || settingsState.settings.reduceMotion) return;
  railAnimating[side] = true;
  clearTimeout(animTimer[side]);
  animTimer[side] = setTimeout(() => {
    railAnimating[side] = false;
  }, RAIL_ANIM_FALLBACK_MS);
}

$effect(() => {
  // Unmount-only cleanup (no deps): clear every outstanding timer.
  return () => {
    clearTimeout(hoverTimer.left);
    clearTimeout(hoverTimer.right);
    clearTimeout(animTimer.left);
    clearTimeout(animTimer.right);
    clearTimeout(closeTimer.left);
    clearTimeout(closeTimer.right);
  };
});

const viewport = createViewportWidth();

// Editor stage model (Phase 3.5): owns the horizontal grid layout — a content
// reading-measure track flanked by per-side margin-annotation tracks, centered
// by `1fr` gutters. Replaces the old `editorMaxWidth` / global
// `MARGIN_VIEW_RESERVE_PX` cascade so the margin reserve is taken PER SIDE, only
// where a margin renders. The pinned-right-rail hide and the narrow auto-hide
// threshold + hysteresis live in the model; the threshold reads persisted-at-mount
// rail widths (not the live drag width) so it stays stable mid-drag. Non-docx only.
const editorStage = createEditorStageModel({
  getFormat: () => activeTab?.format,
  getMarginView: () => settingsState.settings.marginView,
  getHideWithRightRail: () => settingsState.settings.hideMarginWithRightPanel,
  getEditorMeasure: () => settingsState.settings.editorMeasure,
  getLeftRailVisible: () => effectiveLeftVisible,
  getRightRailVisible: () => effectiveRightVisible,
  getViewportWidth: () => viewport.width,
  // Presence-collapse inputs. Read the UNGATED `visibleAnnotations` (declared
  // above, `= yjsSync.annotations`) through the shared side-split predicates +
  // `status === "pending"` — the same set the column renders. NOT
  // `marginNotes`/`marginComments` (declared below, `effectivelyOn`-gated):
  // those would close a `$derived` cycle through `effectivelyOn`. See stage-c1
  // [MF-11].
  getLeftHasPending: () =>
    visibleAnnotations.some((a) => a.status === "pending" && isLeftMarginAnnotation(a)),
  getRightHasPending: () =>
    visibleAnnotations.some((a) => a.status === "pending" && isRightMarginAnnotation(a)),
  leftRailWidthPx: leftPanelWidth,
  rightRailWidthPx: rightPanelWidth,
});

/**
 * App-level keydown handler. The pure shortcut-matching logic lives in
 * `matchShortcut` (see `hooks/useAppShortcuts.ts`) so it's testable in
 * isolation against Dvorak / macOS Option-letter / IME edge cases. This
 * dispatch table holds the side-effecting branches (editor commands,
 * modal state, findState, notification toasts) so the helper stays pure.
 *
 * Each handler is responsible for its own `preventDefault()` policy —
 * some shortcuts intentionally let the event through when focus is in a
 * form field (e.g. Ctrl+W / Ctrl+O via `shouldIgnoreShortcut`), and some
 * always claim the event (e.g. Ctrl+F to suppress the browser's native
 * find-in-page) regardless of input focus.
 */
type ShortcutHandler = (e: KeyboardEvent, ctx: ShortcutContext | undefined) => void;
const dispatch: Partial<Record<ShortcutId, ShortcutHandler>> = {
  "toggle-help": (e) => {
    // INPUT/TEXTAREA/contenteditable guard: "?" and Ctrl+/ both fall through
    // in form fields so the keystroke remains usable as input.
    const el = e.target as HTMLElement | null;
    if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) {
      return;
    }
    // #1123 (RW-2): Help does not open over the first-run local-model window.
    if (modelPickerOpen) return;
    e.preventDefault();
    showHelp = untrack(() => !showHelp);
  },
  "select-all": (e) => {
    // Skip when focus is in a real form field or anywhere inside ProseMirror —
    // the editor's own select-all should win in both cases.
    const active = document.activeElement;
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
    if (active?.closest?.(".ProseMirror")) return;
    e.preventDefault();
    editor?.commands.selectAll(); // selection-ok: user command
  },
  save: (e) => {
    e.preventDefault();
    // In source view, SourceView owns Ctrl+S (it commits the edit) and
    // stopPropagations, so this handler normally never runs while the source
    // editor holds focus.
    //
    // `sourceCommandsForEvent` is scoped to the EVENT TARGET, so it resolves
    // nothing the moment focus sits anywhere else — the chat composer, the
    // rail, a toolbar button. A bare `if (inSourceView) return;` used to follow,
    // which made Ctrl+S a permanent dead key there: `preventDefault()` above had
    // already suppressed the browser's own Save dialog, and nothing saved and
    // nothing said why, on every press for as long as source view stayed open.
    //
    // The fallthrough is the one `save-as` below has always used, and it is NOT
    // the stale-Y.Doc write the removed guard was defending against (#1021
    // review must-fix): `saveExactTarget` routes a source-view tab through its
    // registered commands, which commit the draft before anything persists, and
    // reports `no-source-commands` when none is registered. The funnel is the
    // guarantor of that invariant now — this early return was not.
    const sourceCommands = documentWorkspace.sourceCommandsForEvent(e);
    if (sourceCommands) {
      void sourceCommands.save("save");
      return;
    }
    void documentWorkspace.saveDocumentTarget(yjsSync.activeTabId, "save");
  },
  "save-as": (e) => {
    // Don't hijack Ctrl+Shift+S while typing in a chat / annotation input.
    const sourceCommands = documentWorkspace.sourceCommandsForEvent(e);
    if (sourceCommands) {
      e.preventDefault();
      void sourceCommands.save("save-as");
      return;
    }
    if (shouldIgnoreSaveAsShortcut(e)) return;
    e.preventDefault();
    void documentWorkspace.saveDocumentTarget(yjsSync.activeTabId, "save-as");
  },
  "focus-chat": (e) => {
    if (shouldIgnoreShortcut(e)) return;
    e.preventDefault();
    focusChat();
  },
  "toggle-source-view": (e) => {
    const sourceCommands = documentWorkspace.sourceCommandsForEvent(e);
    if (sourceCommands) {
      e.preventDefault();
      void sourceCommands.exit();
      return;
    }
    if (shouldIgnoreShortcut(e)) return;
    e.preventDefault();
    void documentWorkspace.requestToggleSourceView();
  },
  settings: (e) => {
    e.preventDefault();
    openSettingsModalWithAck();
  },
  "toggle-palette": (e) => {
    e.preventDefault();
    // #1824 item I / cr-2: same class as #1713's wizard/settings stacking
    // bug — guard the OPEN path only, so an already-open palette still
    // closes regardless of any other modal. Covers every focus-trapping or
    // exclusive surface the palette could otherwise stack over: Settings,
    // Help, the first-run wizard, and the file-open dialog.
    if (
      !untrack(() => paletteOpen) &&
      (settingsModalOpen || showHelp || shouldShowWizard || fileOpenDialogOpen)
    ) {
      return;
    }
    // #1123 (RW-2, RW-8): its own guard line, so the pin above stays exact.
    if (!untrack(() => paletteOpen) && modelPickerOpen) return;
    // ADR-057 PR 2: nor over the Version history. Its own line, same reason.
    if (!untrack(() => paletteOpen) && versionHistoryOpen) return;
    // ADR-057 PR 4: nor over the compare view. Same reason.
    if (!untrack(() => paletteOpen) && compareOpen) return;
    paletteOpen = !untrack(() => paletteOpen);
  },
  "new-scratchpad": (e) => {
    // Slightly looser than `shouldIgnoreShortcut`: only the tagName check, no
    // isComposing fallthrough — preserves the legacy behavior.
    const el = e.target as HTMLElement | null;
    if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) return;
    e.preventDefault();
    void createScratchpad({ announceBusy: true });
  },
  "close-tab": (e) => {
    if (shouldIgnoreShortcut(e)) return;
    e.preventDefault();
    const id = yjsSync.activeTabId;
    if (id) void documentWorkspace.closeTabAndRecord(id);
  },
  "open-file": (e) => {
    if (shouldIgnoreShortcut(e)) return;
    e.preventDefault();
    void requestOpenFile();
  },
  "pick-tab": (e, ctx) => {
    if (shouldIgnoreShortcut(e)) return;
    const digit = ctx?.tabIndex;
    if (digit === undefined) return;
    const nextId = pickTabByDigit(yjsSync.tabs, digit);
    if (nextId) {
      e.preventDefault();
      yjsSync.setActiveTabId(nextId);
    }
  },
  "toggle-mode": (e) => {
    if (shouldIgnoreShortcut(e)) return;
    e.preventDefault();
    modeState.setTandemMode(modeState.tandemMode === "solo" ? "tandem" : "solo");
  },
  "reopen-closed-tab": (e) => {
    if (shouldIgnoreShortcut(e)) return;
    e.preventDefault();
    void documentWorkspace.reopenClosedTab();
  },
  "new-tab-menu": (e) => {
    // shouldIgnoreShortcut suppresses only INPUT/TEXTAREA + IME — not
    // contenteditable — so Ctrl+T still fires with the cursor in the editor,
    // the dominant "open a new tab while working" case. DocumentTabs owns the
    // menu state; toggle it via the trigger counter.
    if (shouldIgnoreShortcut(e)) return;
    e.preventDefault();
    newTabMenuTrigger += 1;
  },
  find: (e, ctx) => {
    // Intentionally NOT gated on shouldIgnoreShortcut — Ctrl+F should always
    // claim find behavior to prevent the browser's native find-in-page from firing.
    e.preventDefault();
    if (ctx?.shift) {
      findBarForceScope = "tabs";
      findBarOpen = true;
      return;
    }
    if (effectiveLeftVisible) {
      outlineFocusTrigger += 1;
    } else {
      findBarForceScope = "doc";
      findBarOpen = true;
    }
  },
  "find-nav": (e, ctx) => {
    if (shouldIgnoreShortcut(e)) return;
    e.preventDefault();
    const ed = editor;
    const findState = ed ? getFindState(ed.state) : undefined;
    if (ed && shouldDispatchFindNav(findState)) {
      if (ctx?.shift) ed.commands.findPrev();
      else ed.commands.findNext();
    } else {
      findBarForceScope = "doc";
      findBarOpen = true;
    }
  },
  "annotation-accept-or-dismiss": (e, ctx) => {
    // The editor claims Mod-Enter (HardBreak; exitCode in a code block; the .txt
    // split in PlaintextBreaks) and preventDefault()s it. Without this, one
    // keystroke inserts a break AND accepts the annotation (#1777 item 1).
    // Deliberately per-branch, not blanket: a top-level guard would also kill
    // Ctrl+, (Settings, claimed by Subscript) and Ctrl+Shift+S (Save As,
    // claimed by Strike) whenever the caret is in the editor.
    if (e.defaultPrevented) return;
    if (shouldIgnoreShortcut(e)) return;
    e.preventDefault();
    const cur = railContent.activeOrFirstPending();
    if (cur && cur.author !== "user") {
      if (ctx?.shift) review.handleDismiss(cur.id);
      else review.handleAccept(cur.id);
    }
  },
  "comment-on-selection": (e) => {
    // Intentionally NOT gated on shouldIgnoreShortcut: contenteditable focus
    // is the common case (user has selected text in the editor).
    e.preventDefault();
    const hasSelection = !!editor && editor.state.selection.from !== editor.state.selection.to;
    // Deliberately NOT gated on `isReadOnly`. This shortcut opens the COMMENT composer, and a
    // read-only document is the one you comment on: the changelog, an upload, and since #1798 every
    // `.html`, which opens read-only precisely so it can be read and annotated (decision 2). The
    // refusal here used to be a "Document is read-only" toast — a local named `reviewOnly`,
    // blocking the review action. #1824 item I: settingsModalOpen joins the set — the palette-open
    // guard above means a stacked palette can no longer be the reason this reads true, but Settings
    // itself is its own popup context. cr-2: same broadening as the palette guard — Help, the
    // first-run wizard and the file-open dialog are each their own exclusive/focus- trapping
    // surface too.
    const popupSuppressed =
      slashCommandMenuOpen ||
      findBarOpen ||
      paletteOpen ||
      settingsModalOpen ||
      showHelp ||
      shouldShowWizard ||
      fileOpenDialogOpen;
    if (popupSuppressed) {
      // Palette/find UI is the active context; user understands why.
      return;
    }
    // #1123 (RW-2): nor behind the first-run local-model window's scrim. Its
    // own line, so the exact pin on the set above stays as it is.
    if (modelPickerOpen) return;
    // ADR-057 PR 2: nor behind the Version history. Its own line, same reason.
    if (versionHistoryOpen) return;
    // ADR-057 PR 4: nor behind the compare view.
    if (compareOpen) return;
    if (!hasSelection) {
      notifications.push({
        id: `comment-shortcut-no-selection-${Date.now()}`,
        type: "general-error",
        severity: "info",
        message: "Select text to comment",
        dedupKey: "comment-shortcut-no-selection",
        timestamp: Date.now(),
      });
      return;
    }
    if (!settingsState.settings.selectionToolbar) {
      notifications.push({
        id: `comment-shortcut-toolbar-off-${Date.now()}`,
        type: "general-error",
        severity: "info",
        message: "Enable selection toolbar in Settings to comment via keyboard",
        dedupKey: "comment-shortcut-toolbar-off",
        timestamp: Date.now(),
      });
      return;
    }
    commentFocusTrigger += 1;
  },
  "toggle-authorship": (e) => {
    // Works even when focus is in a form input (global UI preference).
    e.preventDefault();
    setAuthorshipVisible(!settingsState.settings.showAuthorship);
  },
  "toggle-formatting-bar": (e) => {
    // Deliberately stricter than `toggle-authorship`, which fires everywhere:
    // AltGr arrives as Ctrl+Alt on Windows (and some Linux setups), and AltGr+F
    // types `[` on hu/cs/sk/hr/sl/bs/sr-Latin. `shouldIgnoreShortcut` keeps
    // INPUT/TEXTAREA typing intact; the AltGraph check is what protects the
    // contenteditable editor, which that guard does not cover. `!metaKey`
    // because Firefox/macOS may flag Option as AltGraph, which would make ⌘⌥F
    // dead. Not verified on every OS/browser — affected users can remap in
    // Settings → Shortcuts.
    if (!e.metaKey && e.getModifierState?.("AltGraph")) return;
    if (shouldIgnoreShortcut(e)) return;
    e.preventDefault();
    toggleFormattingBar();
  },
  "toggle-left-panel": (e) => {
    if (shouldIgnoreShortcut(e)) return;
    e.preventDefault();
    toggleLeftPanel();
  },
  "toggle-right-panel": (e) => {
    if (shouldIgnoreShortcut(e)) return;
    e.preventDefault();
    toggleRightPanel();
  },
  "annotation-next": (e) => {
    if (shouldIgnoreShortcut(e)) return;
    e.preventDefault();
    const sorted = sortAnnotationsByPosition(visibleAnnotations);
    const nextId = nextAnnotationId(sorted, railContent.activeAnnotationId);
    if (nextId) {
      railContent.setActiveAnnotationId(nextId);
      const ann = sorted.find((a) => a.id === nextId);
      if (ann) review.scrollToAnnotation(ann);
    }
  },
  "annotation-prev": (e) => {
    if (shouldIgnoreShortcut(e)) return;
    e.preventDefault();
    const sorted = sortAnnotationsByPosition(visibleAnnotations);
    const prevId = prevAnnotationId(sorted, railContent.activeAnnotationId);
    if (prevId) {
      railContent.setActiveAnnotationId(prevId);
      const ann = sorted.find((a) => a.id === prevId);
      if (ann) review.scrollToAnnotation(ann);
    }
  },
  "select-block": (e) => {
    if (shouldIgnoreShortcut(e)) return;
    e.preventDefault();
    if (editor) editor.chain().focus().selectParentNode().run(); // selection-ok: user command
  },
};

$effect(() => {
  function handler(e: KeyboardEvent) {
    // F2 = rename the active tab (#1017). A bare function key can't be a
    // remappable chord (isBindableChord requires a modifier), so it's handled
    // here as a FIXED shortcut, outside matchShortcut. shouldIgnoreShortcut
    // suppresses INPUT/TEXTAREA + IME (not contenteditable), so F2 still fires
    // with the caret in the editor — the dominant "rename while working" case —
    // but not while typing in a field (incl. the rename input itself).
    if (e.key === "F2" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      if (shouldIgnoreShortcut(e)) return;
      const tab = yjsSync.tabs.find((t) => t.id === yjsSync.activeTabId);
      if (tab && isRenamable(tab)) {
        e.preventDefault();
        renameTabTrigger += 1;
      }
      return;
    }
    // Read overrides at call time (not as an effect dep) so the listener is
    // registered exactly once and never churns / captures a stale map.
    const match = matchShortcut(
      e,
      untrack(() => shortcutOverrides),
    );
    if (!match) return;
    dispatch[match.id]?.(e, match.context);
  }
  window.addEventListener("keydown", handler);
  return () => window.removeEventListener("keydown", handler);
});

// Escape deselects the active annotation — empty selection is a valid resting state. The deselect
// is SCOPED TO THE EDITING SURFACE: it fires when focus is in the editor or the annotation rail, OR
// when nothing in particular is focused (document.body / null). The body case matters because a
// selection can outlive its focus: e.g. select an editor highlight (which focuses the editor), then
// click a neutral, non-focusable chrome area that blurs focus back to body — the annotation stays
// active but focus is no longer in the editor. A focus-trapping overlay instead holds focus INSIDE
// itself, so any *specific* non-editing element owning focus means an overlay is up and keeps its
// own Escape-to-close — the deselect doesn't piggyback, no per-overlay protocol needed.
// Belt-and-suspenders for overlays that DO leave focus in the editing surface, via two distinct
// mechanisms: (1) overlays with a capture-phase window listener + stopPropagation (selection
// toolbar, Help) halt Escape before this bubble-phase listener ever runs — `e.defaultPrevented` is
// moot for them; (2) the slash menu calls preventDefault() in its ProseMirror keydown handler
// without stopping propagation, so this listener DOES run and the `e.defaultPrevented` guard is
// what skips it. `findBarOpen` is explicit because the find bar closes on Escape WITHOUT
// preventDefault, so if focus has returned to the editor (e.g. after jumping to a match) while find
// is still open, neither guard above would catch the stray deselect. Reads happen at event time,
// outside any tracking scope, so the effect registers once with current values.

const activeTab = $derived(yjsSync.tabs.find((t) => t.id === yjsSync.activeTabId));

// #1055: per-tab vertical scroll memory. The `.editor-scroll` container is
// always-mounted across tab switches (only its inner content remounts via the
// `{#key activeTab.id}` block), so we remember each document's scrollTop keyed
// by documentId and restore it on switch-back instead of jumping to the top.
let editorScrollEl = $state<HTMLDivElement | null>(null);
const scrollMemory = new Map<string, number>();
// The document id currently displayed in `editorScrollEl`. A plain variable
// (not reactive state): the scroll listener reads it to attribute live scroll
// to the right document without re-triggering the switch effect.
let scrollMemoryDocId: string | undefined;

// Continuously record the active document's live scrollTop. Capturing on every
// scroll (rather than only when switching away) is timing-independent: by the
// time the switch effect re-runs the inner content has already remounted via
// `{#key activeTab.id}` and the container's scrollTop has reset, so reading it
// then would record the WRONG (incoming) position for the outgoing document.
$effect(() => {
  const el = editorScrollEl;
  if (!el) return;
  const onScroll = (): void => {
    if (scrollMemoryDocId !== undefined) {
      scrollMemory.set(scrollMemoryDocId, el.scrollTop);
    }
  };
  el.addEventListener("scroll", onScroll, { passive: true });
  return () => el.removeEventListener("scroll", onScroll);
});

// Restore the saved scrollTop whenever the active document changes.
$effect(() => {
  const el = editorScrollEl;
  // Read the active document id so this effect re-runs on tab switch. (The
  // derived may re-fire with the same id when the tab array updates for
  // unrelated reasons — the `=== scrollMemoryDocId` guard makes those re-runs
  // no-ops so we never disturb the user's live scroll position.)
  const nextId = activeTab?.id;
  if (!el) return;
  if (nextId === scrollMemoryDocId) return;

  scrollMemoryDocId = nextId;
  if (nextId === undefined) return;

  const saved = scrollMemory.get(nextId) ?? 0;

  // Content height isn't final synchronously after the `{#key}` content swap,
  // so re-apply the saved offset across frames until the container can
  // actually hold it (the browser clamps scrollTop to scrollHeight -
  // clientHeight otherwise). The loop does NOT exit on the first stick:
  // post-mount work (editor autofocus scrolls the fresh top-of-doc selection
  // into view — v3's focus command appends an explicit scrollIntoView where
  // v2 focused without scrolling) can move scrollTop again within ~100ms, so
  // it keeps asserting until the position holds for a few consecutive frames.
  // Bounded (30 frames) so a now-shorter document can't loop, and torn down
  // by the effect cleanup on the next switch — which is also what stops it
  // yanking back a deliberate user scroll made mid-window.
  let frame = 0;
  let stableFrames = 0;
  let cancelled = false;
  const apply = (): void => {
    if (cancelled || scrollMemoryDocId !== nextId) return;
    if (el.scrollTop < saved) {
      el.scrollTop = saved;
      stableFrames = 0;
    } else {
      stableFrames += 1;
    }
    frame += 1;
    if (frame < 30 && stableFrames < 5) {
      requestAnimationFrame(apply);
    }
  };
  requestAnimationFrame(apply);

  return () => {
    cancelled = true;
  };
});

// Raw-markdown source view (#1021). Only editable .md documents qualify
// (read-only .md like CHANGELOG and non-.md formats are excluded).
const isReadOnly = $derived(activeTab?.readOnly === true);
// ADR-035 Unit 10a. Source view, the close/reopen funnel and the save entry
// points live in `hooks/useDocumentWorkspace.svelte.ts` now. Constructed here
// (not earlier) because `getActiveTab` / `getIsReadOnly` must close over
// `activeTab` and `isReadOnly`, which are declared above.
//
// Every `getX` below reads live state in its body. An arrow closing over a
// `const` snapshot typechecks identically and never updates — see the module's
// docblock.
const documentWorkspace = createDocumentWorkspace({
  getTabs: () => yjsSync.tabs,
  getActiveTabId: () => yjsSync.activeTabId,
  getActiveTab: () => activeTab,
  getIsReadOnly: () => isReadOnly,
  getOrderedTabs: () => tabOrder.orderedTabs,
  setActiveTabId: (tabId) => yjsSync.setActiveTabId(tabId),
  closeTab: (tabId, discard) => yjsSync.handleTabClose(tabId, discard),
  closedTabStack,
  scratchpad: scratchpadPersistence,
  openServerPath,
  triggerSave,
  triggerSaveAs,
  pushNotification: (notification, action) => notifications.push(notification, action),
  // Never `window.confirm`: the desktop app's dialog plugin makes it return a
  // Promise, which reads as an instant OK (utils/confirm.ts).
  confirm: confirmDialog,
  closeEditorOverlays: () => {
    findBarOpen = false;
    slashCommandMenuOpen = false;
    paletteOpen = false;
  },
  // Per-tab scroll memory stays here: it is DOM-bound (a bound element plus a
  // requestAnimationFrame retry loop), so the funnel owns the timing of the
  // eviction and App owns the cache (#1055).
  onTabClosed: (tabId) => scrollMemory.delete(tabId),
});
/**
 * Tab stop on the scroll container, but ONLY when nothing else in it can take
 * focus and scroll it.
 *
 * An editable document is reachable already: ProseMirror's contenteditable is
 * focusable and arrow/Page keys move the caret, which scrolls. A READ-ONLY
 * document has neither — `editable: false` is not tabbable — and Chrome and
 * Firefox paper over that by making overflow scrollers implicitly focusable,
 * while **WebKit does not**. WebKit is the desktop app's WebView, so on macOS a
 * read-only document (the changelog after an update, or a `.docx` in
 * review-only) had no keyboard scroll path at all. Now
 * that the scroll pill hides the native scrollbar, it also has no visible one
 * until the mouse comes near — so this is the whole keyboard story for that
 * case, not a nicety.
 *
 * Deliberately NOT unconditional: a tab stop on every document would spend the
 * tab-traversal budget that `App.svelte` already declines to spend on the
 * edge-collapse strips, and would buy nothing where the editor is focusable.
 * Source view is excluded for the same reason — its textarea is focusable and
 * scrolls itself.
 */
const editorScrollTabIndex = $derived(
  isReadOnly && !documentWorkspace.inSourceView ? 0 : undefined,
);
/**
 * Pre-narrowed to a plain boolean so `ScrollPill`'s effect subscribes to THIS
 * derived (which equality-checks its own value) rather than to `activeTab`,
 * whose identity churns whenever the tab array updates for unrelated reasons —
 * that would rebuild every listener and drop any drag in flight.
 *
 * Excluded in source view: `SourceView`'s textarea is its own scroller with its
 * own native bar, so a second affordance 5px outboard of it is noise. The
 * exclusion is also working around a defect it did not cause —
 * `.source-view-container`'s `height: 100%` resolves against the scroller's
 * CONTENT box, so `.editor-scroll` reports phantom overflow of exactly its own
 * padding for the whole session (which also leaves `scroll-fade`'s mask on a
 * surface that never scrolls). Fixing that height resolution would let this
 * term go away; until then the pill declines rather than scrubbing ~100px of
 * nothing.
 */
const scrollPillEnabled = $derived(
  settingsState.settings.scrollPill && !!activeTab && !documentWorkspace.inSourceView,
);
const chatVisible = $derived(
  layoutModel.activeRailTab === "chat" &&
    (effectiveRightVisible || railFloat.right || railFloatClosing.right || railContent.revealOpen),
);
const chatCanInsert = $derived(
  !!editor && !!activeTab && !isReadOnly && !documentWorkspace.inSourceView,
);
// #2168: is the user looking at THIS window? Chat counts as seen only then —
// a background window with chat open used to acknowledge every reply, so the
// user came back to no unread count. The Notifications toggle
// `chatSeenWhenVisible` widens that to "visible" for side-by-side setups.
const windowAttention = createWindowAttention({
  visibleCountsAsActive: () => settingsState.settings.chatSeenWhenVisible,
});
// One platform backend under both dispatchers, so the flash / `(N)` title
// count is the sum of chat replies and comment answers (#2360).
const notifierBackends = combineAttention(createNotifierBackend());
const chatAttention = createChatAttention({
  getSettings: () => settingsState.settings,
  isActive: () => windowAttention.active,
  isSeen: (id) => chatState.isSeen(id),
  documentName: (id) =>
    chatState.documentFileNames.get(id) ?? openDocs.find((d) => d.id === id)?.fileName ?? null,
  backend: notifierBackends.chat,
  playChime,
  openChat: (documentId) => {
    if (documentId && yjsSync.tabs.some((tab) => tab.id === documentId)) {
      yjsSync.setActiveTabId(documentId);
    }
    focusChat();
  },
});
// #2360: a Claude answer in the user's own comment thread gets the same
// attention as a chat reply — same settings, same away/visibility rules, its
// own wording, notification tag / desktop id and click route.
const commentAttention = createChatAttention<CommentAnswerItem>({
  getSettings: () => settingsState.settings,
  isActive: () => windowAttention.active,
  isSeen: (id, item) => threadAnswers.isSeen(id, item.timestamp),
  documentName: (id) => openDocs.find((d) => d.id === id)?.fileName ?? null,
  backend: notifierBackends.comment,
  playChime,
  buildText: buildCommentNotificationText,
  openTarget: (target) => revealCommentAnswer(target),
});
onDestroy(() => chatAttention.destroy());
onDestroy(() => commentAttention.destroy());
armChimes();
// Fetch (not decode: no AudioContext before a gesture) the chosen sound's
// recordings now, so the first reply sound doesn't wait on loading.
preloadChimes(settingsState.settings.chatSound);
$effect(() => {
  if (!windowAttention.active) return;
  untrack(() => {
    chatAttention.windowActivated();
    commentAttention.windowActivated();
  });
});
if (isTauriRuntime()) {
  onDestroy(
    listenTauriEvent({
      loadEvent: () => import("@tauri-apps/api/event"),
      event: NOTIFICATION_ACTIVATED_EVENT,
      onEvent: (payload) =>
        routeNotificationActivation(payload, {
          chat: () => chatAttention.notificationActivated(),
          comment: () => commentAttention.notificationActivated(),
        }),
    }),
  );
}
const threadAnswers = createThreadAnswers({
  getTabs: () => yjsSync.tabs,
  getReplyBaselines: () => yjsSync.replyBaselines,
  getCtrlYdoc: () => yjsSync.bootstrapYdoc,
  getCtrlSynced: () => yjsSync.ctrlInitialSyncComplete,
  getActiveDocumentId: () => yjsSync.activeTabId,
  isWindowActive: () => windowAttention.active,
  onAnswers: (answers) => commentAttention.push(answers.map(toCommentAnswerItem)),
});
setThreadAnswersContext(threadAnswers);

// A comment-answer notification click: the annotations rail (as `focusChat`
// does for chat), the answer's document if it is still open, then the card
// once that document's annotations have arrived — switching tabs repopulates
// them asynchronously. The target is held here, never sent over IPC.
let pendingReveal = $state<PendingReveal | null>(null);
function revealCommentAnswer(target: CommentAnswerItem | undefined): void {
  const pending = startCommentReveal(target, {
    isOpen: (id) => yjsSync.tabs.some((tab) => tab.id === id),
    switchTo: (id) => yjsSync.setActiveTabId(id),
    showAnnotationsRail: () => {
      layoutModel.selectRailTab("annotations");
      railContent.openReveal();
      cancelFloatClose("right");
    },
  });
  if (!pending) return;
  pendingReveal = pending;
  setTimeout(() => {
    if (pendingReveal === pending) pendingReveal = null;
  }, PENDING_REVEAL_MS);
}
$effect(() => {
  const pending = pendingReveal;
  if (!pending) return;
  const annotations = yjsSync.annotations;
  const decision = resolvePendingReveal(pending, {
    activeDocumentId: yjsSync.activeTabId,
    openDocumentIds: yjsSync.tabs.map((tab) => tab.id),
    hasAnnotation: (id) => annotations.some((a) => a.id === id),
  });
  if (decision === "wait") return;
  pendingReveal = null;
  if (decision !== "reveal") return;
  untrack(() => {
    const ann = annotations.find((a) => a.id === pending.annotationId);
    railContent.setActiveAnnotationId(pending.annotationId);
    if (ann) review.scrollToAnnotation(ann);
  });
});
const chatState = createChatState({
  getCtrlYdoc: () => yjsSync.bootstrapYdoc,
  getInitialSyncComplete: () => yjsSync.ctrlInitialSyncComplete,
  getInitialClaudeMessageIds: () => yjsSync.ctrlInitialClaudeMessageIds,
  getOpenDocuments: () => openDocs,
  getVisible: () => chatVisible && windowAttention.active,
  onClaudeReplies: (replies) => chatAttention.push(replies),
  onNoticeRows: announceNoticeRows,
  // #1123 part B: from the send handler. Records a "Sent to your local model"
  // candidate and, in the local period, re-reads the switch (R1.2, R5.1).
  onSent: (message) =>
    noteChatSent(message, {
      aiOff: licenseStore.ui.aiOff,
      held: aiReadiness.launcherHeldForLocalModel,
    }),
});
// R1.2's row-based triggers: only changes seen after the chat synced count.
$effect(() => {
  if (!BYO_MODELS_ENABLED) return;
  const doc = yjsSync.bootstrapYdoc;
  const synced = yjsSync.ctrlInitialSyncComplete;
  const messages = chatState.messages;
  if (!doc) return;
  untrack(() => observeChatForAnswerer({ doc, synced, messages }));
});

function sendChatMessage(text: string): boolean {
  // Defence in depth: the composer is disabled while the AI is off (#1521).
  if (licenseStore.ui.aiOff) return false;
  const sent = chatState.send(text, yjsSync.activeTabId ?? undefined, railContent.capturedAnchor);
  if (!sent) return false;
  railContent.setCapturedAnchor(null);
  // Before the dispatch below, whose no-agent toast reads it (#2196).
  chatResumeState.noteSent();
  window.dispatchEvent(new CustomEvent("tandem:addressed-ai", { detail: { via: "chat" } }));
  railContent.closeReveal();
  return true;
}

async function exportChatToScratchpad(): Promise<void> {
  const content = exportChatMarkdown(
    chatState.messages,
    Array.from(chatState.documentFileNames, ([id, fileName]) => ({ id, fileName })),
  );
  const response = await fetch(`${MCP_BASE_URL}${API_SCRATCHPAD}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  });
  const result = (await response.json().catch(() => null)) as { message?: string } | null;
  if (!response.ok) throw new Error(result?.message ?? "Chat could not be exported.");
}

function insertChatMessage(message: ChatMessage): boolean {
  const targetEditor = editor;
  if (!chatCanInsert || !targetEditor) return false;
  // A notice row is Tandem's, not a reply: never inserted (#1123 part B, R6.1).
  if (BYO_MODELS_ENABLED && isChatNoticeRow(message)) return false;
  insertChatMarkdown(targetEditor, message.text, message.author);
  return true;
}

// Reusable webview-local intents for the native-menu slice. No selection text,
// offsets, document IDs, or message bodies cross IPC.
$effect(() => {
  const onFocus = () => focusChat();
  const onInsert = (event: Event) => {
    const id = (event as CustomEvent<{ messageId?: string }>).detail?.messageId;
    const message = id ? chatState.messages.find((candidate) => candidate.id === id) : undefined;
    if (message) insertChatMessage(message);
  };
  window.addEventListener("tandem:focus-chat", onFocus);
  window.addEventListener("tandem:insert-chat-message", onInsert);
  return () => {
    window.removeEventListener("tandem:focus-chat", onFocus);
    window.removeEventListener("tandem:insert-chat-message", onInsert);
  };
});

// #842: when the user reaches the empty tab-bar state (e.g. closes the last
// tab) with a live connection, auto-open a fresh scratchpad instead of
// stranding them on "No document open."
//
// The debounce is load-bearing, not cosmetic: on initial connect `connected`
// flips true before the server's `openDocuments` list syncs, so `tabs` is
// briefly empty. Firing immediately would race the startup doc
// (welcome.md / CHANGELOG.md, opened server-side before HTTP bind) and open a
// stray scratchpad ahead of it. The timer also rides out the transient
// `activeTab === null` during a Y.Doc swap (reload-from-disk) and never fires
// during the disconnect-debounce window (gate requires `connected`). The
// startup doc arriving within the window re-runs this effect, cleanup clears
// the pending timer, and the gate no longer passes — so no scratchpad opens.
$effect(() => {
  if (
    !shouldAutoOpenScratchpad({
      connected: yjsSync.connected,
      tabCount: yjsSync.tabs.length,
      activeTabId: yjsSync.activeTabId,
    })
  ) {
    return;
  }
  const timer = setTimeout(() => {
    void createScratchpad();
  }, SCRATCHPAD_EMPTY_STATE_DEBOUNCE_MS);
  return () => clearTimeout(timer);
});

// Lifted from SidePanel.svelte so that:
//   1. There's exactly one review instance (both rails would otherwise mount
//      their own, doubling accept/dismiss writes — which would also double
//      `applySuggestion`'s text insertion before the idempotency guard fix).
//   2. App-level keyboard shortcuts (Ctrl+Enter accept, etc.) can dispatch
//      directly without an upward callback.
// SidePanel now receives `review` as a prop.
const review = useAnnotationReview({
  getYdoc: () => activeTab?.ydoc ?? null,
  getEditor: () => editor,
  getAnnotations: () => visibleAnnotations,
  onActiveAnnotationChange: (id) => {
    railContent.setActiveAnnotationId(id);
  },
  getScrollBehavior: () => (settingsState.settings.reduceMotion ? "auto" : "smooth"),
  // Read live, not captured: Save-As promotes a document in place, so the same
  // tab can be `md` when a suggestion arrives and `txt` when it is accepted.
  getFormat: () => activeTab?.format,
  // Lets the hook's auto-set effect avoid clobbering externally-set ids
  // (e.g., from Alt+]/Alt+[ keyboard navigation).
  getActiveAnnotationId: () => railContent.activeAnnotationId,
  onApplyFailed: (ann, reason) =>
    notifications.push({
      // Keyed by ann.id (matches dedupKey below), not Date.now() — two
      // different annotations failing in the same millisecond must not
      // collide onto one id, which would let one toast's dismiss timer
      // remove the other's still-live entry.
      id: `suggestion-apply-failed-${ann.id}`,
      type: "annotation-error",
      severity: "warning",
      // "was left pending", not "is still pending" — the annotation can be
      // accepted or dismissed later while this `warning` stays in the tray.
      // See `TandemNotification.severity`.
      // Two causes, two messages. "The text has changed" is a diagnosis, and
      // it is the wrong one for `no-editor` — that arm fires with the document
      // untouched, most reachably from source view, where the editor is
      // unmounted while this rail stays live. Telling the user their text moved
      // sends them hunting for an edit nobody made; naming the view they are in
      // gives them the one action that works.
      message:
        reason === "no-editor"
          ? "Couldn't apply the suggestion — the editor isn't open. Switch out of source view and try again. The annotation was left pending."
          : "Couldn't apply the suggestion — the text has changed, or the change would merge source with ordinary text. The annotation was left pending.",
      dedupKey: `suggestion-apply-failed:${ann.id}`,
      timestamp: Date.now(),
    }),
  onUndoFailed: (ann, reason) =>
    notifications.push({
      id: `suggestion-undo-failed-${ann.id}`,
      type: "annotation-error",
      severity: "warning",
      // Deliberately does NOT recommend Ctrl+Z. It would restore the text —
      // the editor history entry is still live inside the same window the
      // Undo button is — but nothing resets the annotation, so the user would
      // end up with the original wording on screen and a record still marked
      // accepted, which is the mismatch leaving the status alone was meant to
      // avoid. Better to state the outcome than to suggest a half-fix (#1486).
      //
      // Two reasons, two messages, because they are not the same problem: one
      // is missing text, the other is text with nowhere correct to go.
      message:
        reason === "truncated-snapshot"
          ? "Couldn't undo this suggestion — only part of the original text was saved, so restoring it would delete the rest. The suggestion stays applied."
          : "Couldn't undo this suggestion — putting the original back would reshape the surrounding structure (a paragraph break, or source joined to ordinary text). The suggestion stays applied.",
      dedupKey: `suggestion-undo-failed:${ann.id}`,
      timestamp: Date.now(),
    }),
});

// #649: Word-style margin annotation view.
// PR 1 ships minimum viable — bubbles appear at correct Y, naive scroll sync
// via DOM nesting in the positioning layer. Collision resolution lands in
// PR 2; rail-collapse and narrow-layout auto-disable in PR 3.
// Side-split via the shared predicates (panels/marginSides) so these render
// arrays and the editorStage presence-collapse booleans can never diverge.
// Still gated on `effectivelyOn` here (the column only mounts when on); the
// presence booleans deliberately read the ungated source instead (see above).
const marginNotes = $derived(
  editorStage.effectivelyOn ? visibleAnnotations.filter(isLeftMarginAnnotation) : [],
);
const marginComments = $derived(
  editorStage.effectivelyOn ? visibleAnnotations.filter(isRightMarginAnnotation) : [],
);
const marginPositions = createMarginPositions({
  getEditor: () => editor,
  getYdoc: () => activeTab?.ydoc ?? null,
  getAnnotations: () => [...marginNotes, ...marginComments],
  getLayerEl: () => marginLayerEl,
  getEnabled: () => editorStage.effectivelyOn,
});
// #832: single instance for the whole app — OutlinePanel and the left
// PeekStrip both read from this, rather than each running their own
// `walkHeadings()` + `ed.on("update")` subscription. See the hook's doc
// comment for why a second instance (e.g. inside PeekStrip) would be wrong.
const headingsState = createHeadings({ getEditor: () => editor });
// Replies feed the bubble reply count + thread preview. We observe the raw
// Y.Map here; MarginColumn applies the `getVisibleReplies()` ADR-027 filter
// at the lookup site so note / highlight bubbles never expose replies.
const marginReplies = createAnnotationReplies({
  getYdoc: () => activeTab?.ydoc ?? null,
});

// WS-A2: umbrella held-count for the StatusBar signal. Counts every item the
// AI hasn't seen yet because the user is in Solo — held comments plus held
// replies ON comments (note/highlight replies never reach the AI, so a held
// marker there is not "held from the AI" and must not inflate the count).
// Derived from the persisted `heldInSolo` field, NEVER from live mode, so it
// matches the per-card "Held" pill and survives a server restart.
const heldCount = $derived.by(() => {
  let n = 0;
  for (const a of visibleAnnotations) {
    if (isHeldInSoloMarker(a.heldInSolo)) n++;
    if (a.type === "comment") {
      const replies = marginReplies.byId.get(a.id);
      if (replies) for (const r of replies) if (isHeldInSoloMarker(r.heldInSolo)) n++;
    }
  }
  return n;
});

// All six handlers + ydoc/docId in one $derived so closures capture the same
// activeTab snapshot. Per-property access at call sites preserves reactivity
// (destructuring would freeze the values at template-instantiation time).
const marginHandlers = $derived.by(() => {
  const ydoc = activeTab?.ydoc ?? null;
  const docId = activeTab?.id;
  return {
    ydoc,
    docId,
    onEdit: (id: string, c: string) => marginEditAnnotation(ydoc, id, c),
    onReply: (id: string, t: string) => marginReplyToAnnotation(id, t, docId),
    onRemove: (id: string) => marginRemoveAnnotation(id, docId),
    onResolve: (id: string) =>
      resolveWithUndoToast(id, {
        resolve: review.handleDismiss,
        undo: review.undoResolveAnnotation,
        getStatus: (id) =>
          (ydoc?.getMap(Y_MAP_ANNOTATIONS).get(id) as Annotation | undefined)?.status,
        push: notifications.push,
        docId,
        getActiveDocId: () => activeTab?.id,
      }),
    onSendToClaude: (id: string) => marginSendNoteToClaude(ydoc, id, modeState.tandemMode),
  };
});

const tutorial = createTutorial(
  () => visibleAnnotations,
  () => editor,
  () => activeTab?.fileName,
  // A getter, not a value: `chatState.messages` is `[]` at mount, so a
  // by-value capture would freeze the chat advance branch dead.
  () => chatState.messages,
  () => review.getRecentlyResolved(),
);

// First-run local-model window (#1123, ADR-039 item 21 as amended by W1):
// "Add a local model (optional)". Offered at most once per page, decided once
// when the integration wizard closes (`closeIntegrationWizard`, the only place
// `modelPickerShown` is written true), and gone only by its own close
// (`dismissModelPicker`, the only place it is written false). Once shown, the
// model list, a saved model and the default never unmount or remount it.
// Dismissal is PERSISTED (localStorage), so it is offered once per profile.
//
// Dark guarantee: `modelPickerOpen` leads with `BYO_MODELS_ENABLED &&` and
// `modelPickerShown` is written true only behind the same flag, so while dark
// the window never mounts and the tutorial gate and the entry points that
// refuse over it behave exactly as before.
const MODEL_PICKER_DISMISSED_KEY = "tandem:modelPickerDismissed";
function loadModelPickerDismissed(): boolean {
  try {
    return localStorage.getItem(MODEL_PICKER_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}
let modelPickerDismissed = $state(loadModelPickerDismissed());
function dismissModelPicker() {
  modelPickerShown = false;
  modelPickerDismissed = true;
  try {
    localStorage.setItem(MODEL_PICKER_DISMISSED_KEY, "1");
  } catch {
    // Storage-disabled (incognito) — a session-scoped dismissal is an acceptable
    // fallback; the window still won't re-open within this session.
  }
}
</script>

<div
  data-tandem-mode={modeState.tandemMode}
  style="display: flex; flex-direction: column; height: 100vh; background: var(--tandem-bg); color: var(--tandem-fg);"
>
  <TitleBar
    tandemMode={modeState.tandemMode}
    onModeChange={modeState.setTandemMode}
    theme={settingsState.settings.theme}
    onSetTheme={(t) => settingsState.updateSettings({ theme: t })}
    onOpenHelp={() => {
      if (!modelPickerOpen) showHelp = true;
    }}
    onOpenSettings={openSettingsModalWithAck}
    updateAvailable={updateAvailable.showDot}
    defaultModelLabel={BYO_MODELS_ENABLED ? defaultModelLabel : null}
    onOpenModelsSettings={openModelsSettings}
    bind:settingsBtn={settingsBtnEl}
    center={titleBarTabs}
  />
  {#if !yjsSync.ready}
    <div
      style="display: flex; flex: 1; align-items: center; justify-content: center; color: var(--tandem-fg-subtle);"
    >
      Connecting...
    </div>
  {:else}
    <!-- Top-of-shell banner stack. Wrapped so its total height can be measured
         in ONE ResizeObserver and published as --tandem-banner-stack-bottom,
         which index.html folds into --tandem-fmtbar-top so the fixed
         formatting-bar pill sits below the banners instead of on top of their
         message text. See the geometry contract in index.html for why only the
         fmtbar re-applies that offset, and why it tracks the stack's bottom
         edge rather than its height.

         One wrapper rather than four observers because LicenseBanner self-gates
         internally — App cannot tell from state alone whether it has a box, so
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
      <LicenseBanner />

      {#if tutorial.tutorialActive && !shouldShowWizard && !modelPickerOpen}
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
          showCowork={tutorial.showCowork}
          coworkStatus={tutorial.coworkStatus}
          onDismiss={tutorial.dismissTutorial}
          onCoworkAdvance={tutorial.completeCowork}
        />
      {/if}
    </div>

    <Toolbar
      {editor}
      ydoc={activeTab?.ydoc ?? null}
      removeHighlights={highlightRemoverForTab(activeTab, notifications.push)}
      selectionToolbar={settingsState.settings.selectionToolbar}
      suppressSelectionToolbar={slashCommandMenuOpen || findBarOpen || paletteOpen}
      requestCommentFocus={commentFocusTrigger}
      requestAnnotationFocus={annotationFocusRequest}
      showAuthorship={settingsState.settings.showAuthorship}
      showComments={settingsState.settings.showComments}
      showHighlights={settingsState.settings.showHighlights}
      showNotes={settingsState.settings.showNotes}
      decorationsMuted={settingsState.settings.decorationsMuted}
      onUpdateDecorations={(partial) => settingsState.updateSettings(partial)}
      onOpenSettings={openSettingsModalWithAck}
      textSize={settingsState.settings.textSize}
      editorMeasure={settingsState.settings.editorMeasure}
      onUpdateDisplay={(partial) => settingsState.updateSettings(partial)}
      formattingBarVisible={settingsState.settings.formattingBarVisible}
      onToggleFormattingBar={toggleFormattingBar}
      reduceMotion={settingsState.settings.reduceMotion}
      tandemMode={modeState.tandemMode}
      onNotify={(n) => notifications.push(n)}
    />

    {#if settingsState.settings.formattingBarVisible}
      <FormattingBar
        {editor}
        ydoc={activeTab?.ydoc ?? null}
        removeHighlights={highlightRemoverForTab(activeTab, notifications.push)}
        showAuthorship={settingsState.settings.showAuthorship}
        showComments={settingsState.settings.showComments}
        showHighlights={settingsState.settings.showHighlights}
        showNotes={settingsState.settings.showNotes}
        decorationsMuted={settingsState.settings.decorationsMuted}
        onUpdateDecorations={(partial) => settingsState.updateSettings(partial)}
        onOpenSettings={openSettingsModalWithAck}
        textSize={settingsState.settings.textSize}
        editorMeasure={settingsState.settings.editorMeasure}
        onUpdateDisplay={(partial) => settingsState.updateSettings(partial)}
        sourceViewActive={documentWorkspace.inSourceView}
        onToggleSourceView={documentWorkspace.canSourceView || documentWorkspace.inSourceView
          ? () => void documentWorkspace.requestToggleSourceView()
          : null}
        onHide={toggleFormattingBar}
        onNotify={(n) => notifications.push(n)}
      />
    {/if}

    <!-- Single persistent container — editor column is always rendered in the same
         DOM position so the Editor component never remounts on panel toggles.
         Left and right rails are independently shown/hidden around the stable editor column.
         `onscroll` resets scrollLeft to 0: `overflow: hidden` makes this a scroll
         container, and when the right rail mounts with `transform: translateX(100%)`,
         focus lands on the (now-offscreen) edge-collapse button and the browser
         auto-scrolls the container by 300px to bring it into view, causing the
         whole row to "pop" -300px and slide back over the transition window.
         Pinning scrollLeft to 0 cancels that without affecting layout.

         DO NOT change `overflow: hidden` to `overflow: clip` without restoring
         the focus-pop fix some other way. `clip` suppresses `scroll` events
         entirely, so the onscroll handler below would never fire and the
         focus-driven auto-scroll into the off-stage rail would resurface. -->
    <div
      style="position: relative; display: flex; flex: 1; overflow: hidden; background: var(--tandem-bg);"
      onscroll={(e) => {
        // TODO: if a future child needs horizontal scroll (overflowing table,
        // inline overflow toolbar), scope this reset or move it to a focus
        // listener. Today the row has no horizontally-scrollable children, so
        // the unconditional reset is safe.
        e.currentTarget.scrollLeft = 0;
      }}
    >
      <!-- Left rail: always-mounted dual-layer shell. The `.rail-full` layer
           (the outline panel) display:none's when collapsed — its PanelSlot
           instance + scroll position persist, but it has no layout box, so its
           scroll effects can't pop the editor and its children leave the Tab
           order. The peek layer previews the outline as tick-marks. The shell
           owns the chrome (bg, radius, shadow) + hover-grow + the width/shadow
           transition (#798); the outermost 8px of the full layer is the
           edge-click collapse zone. `.floating` lets a hover-revealed panel
           paint over the editor (the 14px shell stays in flow). -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <!-- The mouse/focus handlers are a pointer-only reveal enhancement; the
           real controls (peek strip, edge-collapse, panel contents) are
           focusable buttons, and keyboard users pin via Alt+Shift+Arrow. -->
      <div
        class="rail-shell rail-shell-left"
        role="complementary"
        aria-label="Document outline"
        class:collapsed={!effectiveLeftVisible}
        class:animating={railAnimating.left}
        class:dragging={dragResizeLeft.dragging}
        class:rail-floating-chrome={railFloat.left || railFloatClosing.left}
        class:floating={railFloat.left}
        class:float-closing={railFloatClosing.left}
        class:pin-snap={railPinSnap.left}
        data-testid={railFloat.left ? "rail-float-left" : undefined}
        style={effectiveLeftVisible ? `width: ${dragResizeLeft.width}px;` : ""}
        onmouseenter={() => onRailShellEnter("left")}
        onmouseleave={() => onRailShellLeave("left")}
        onfocusin={() => onRailShellFocusIn("left")}
        onfocusout={(e) => onRailShellFocusOut("left", e)}
        ontransitionend={(e) => onRailShellTransitionEnd("left", e)}
      >
        {#if railFloat.left || railFloatClosing.left}
          <div
            class="rail-float-shadow rail-float-shadow-left"
            style={`width: ${dragResizeLeft.width}px;`}
            aria-hidden="true"
          ></div>
        {/if}
        <div
          data-testid="left-outline-rail"
          class="rail-full rail-full-left"
          style={`width: ${dragResizeLeft.width}px;`}
        >
          <PanelSlot
            kind="outline"
            focusTrigger={outlineFocusTrigger}
            {editor}
            ydoc={activeTab?.ydoc ?? null}
            headings={headingsState.headings}
            visible={true}
          />
          {@render edgeCollapse("left", toggleLeftPanel)}
        </div>
        <PeekStrip
          side="left"
          collapsed={!effectiveLeftVisible}
          kind="outline"
          headingLevels={headingsState.headings.map((h) => h.level)}
          onActivate={toggleLeftPanel}
        />
      </div>
      {#if effectiveLeftVisible}
        {@render resizeHandle("left", (e) => dragResizeLeft.handleResizeStart(e), undefined, dragResizeLeft.width)}
      {/if}

      {@render editorColumn()}

      {#if effectiveRightVisible}
        {@render resizeHandle("right", (e) => dragResizeRight.handleResizeStart(e), "panel-resize-handle", dragResizeRight.width)}
      {/if}
      <!-- Right rail: always-mounted dual-layer shell (mirrors the left rail).
           The `.rail-full` layer (tabs + chat/annotations panels) display:none's
           when collapsed; the peek layer previews annotations as colored dots.
           See the left rail for the display-toggle rationale. -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="rail-shell rail-shell-right"
        role="complementary"
        aria-label="Annotations and chat"
        class:collapsed={!effectiveRightVisible}
        class:animating={railAnimating.right}
        class:dragging={dragResizeRight.dragging}
        class:rail-floating-chrome={railFloat.right ||
          railFloatClosing.right ||
          railContent.revealOpen}
        class:floating={railFloat.right || railContent.revealOpen}
        class:float-closing={railFloatClosing.right}
        class:pin-snap={railPinSnap.right}
        data-testid={railFloat.right || railContent.revealOpen ? "rail-float-right" : undefined}
        style={effectiveRightVisible ? `width: ${dragResizeRight.width}px;` : ""}
        onmouseenter={() => onRailShellEnter("right")}
        onmouseleave={() => onRailShellLeave("right")}
        onfocusin={() => onRailShellFocusIn("right")}
        onfocusout={(e) => onRailShellFocusOut("right", e)}
        ontransitionend={(e) => onRailShellTransitionEnd("right", e)}
      >
        {#if railFloat.right || railFloatClosing.right || railContent.revealOpen}
          <div class="rail-float-shadow rail-float-shadow-right" style={`width: ${dragResizeRight.width}px;`} aria-hidden="true"></div>
        {/if}
        <div class="rail-full rail-full-right" style={`width: ${dragResizeRight.width}px;`}>
          {@render edgeCollapse("right", toggleRightPanel)}
          <div class="rail-tabs-row">
            <div class="rail-tabs-track">
              <!-- `aria-current` rather than role="tab"/aria-selected: this mirrors
                   the Settings sidebar switcher (SettingsModal.svelte), which is the
                   same shape — plain buttons that swap which always-mounted panel is
                   displayed. role="tab" would oblige the APG pattern's roving
                   tabindex, taking one of these two buttons out of the tab order;
                   that is a keyboard behaviour change, not an additive fix. See #1452. -->
              <button
                data-testid="annotations-tab"
                aria-current={layoutModel.activeRailTab === "annotations" ? "page" : undefined}
                class={"rail-tab" + (layoutModel.activeRailTab === "annotations" ? " on" : "")}
                onclick={() => layoutModel.selectRailTab("annotations")}
              >
                Annotations
                {#if layoutModel.activeRailTab !== "annotations" && layoutModel.pendingAnnotationBadge > 0}
                  <span class="rail-tab-badge">{layoutModel.pendingAnnotationBadge > 9 ? "9+" : layoutModel.pendingAnnotationBadge}</span>
                {/if}
              </button>
              <button
                data-testid="chat-tab"
                aria-current={layoutModel.activeRailTab === "chat" ? "page" : undefined}
                class={"rail-tab" + (layoutModel.activeRailTab === "chat" ? " on" : "")}
                data-acp-permission={acp.pendingPermissionCount > 0 ? "true" : undefined}
                onmousedown={() => railContent.captureSelectionForChat()}
                onclick={() => layoutModel.selectRailTab("chat")}
              >
                Chat
                {#if layoutModel.activeRailTab !== "chat" && chatState.unreadCount + acp.pendingPermissionCount > 0}
                  {@const chatBadge = chatState.unreadCount + acp.pendingPermissionCount}
                  <span class="rail-tab-badge">{chatBadge > 9 ? "9+" : chatBadge}</span>
                {/if}
              </button>
            </div>
          </div>
          <!-- #1521: explains the disabled AI controls below; nothing on a dark build. -->
          <AiOffNotice onOpenLicenseSettings={openLicenseSettings} />
          <PanelSlot
            kind="chat"
            messages={chatState.messages}
            unreadCount={chatState.unreadCount}
            {editor}
            activeDocId={yjsSync.activeTabId}
            {openDocs}
            capturedAnchor={railContent.capturedAnchor}
            onCapturedAnchorChange={(a) => railContent.setCapturedAnchor(a)}
            onSend={sendChatMessage}
            onClear={() => chatState.clear()}
            onExport={exportChatToScratchpad}
            onInsert={insertChatMessage}
            canInsert={chatCanInsert}
            reduceMotion={settingsState.settings.reduceMotion}
            tandemClaudeControl={tandemClaudeControl}
            onStartClaude={startClaude}
            onTurnOffClaude={turnOffClaude}
            tandemClaudeResume={chatResumeState.view}
            {onResumeRemedy}
            tandemClaudeGreetingLate={greetingAction}
            {onGreetingAction}
            claudeCodeOfferEligible={claudeCodeOfferOk}
            onClaudeCodeOfferSetup={openWizardAtClaudeCodeOffer}
            onClaudeCodeOfferDismiss={claudeCodeOfferDismissed.mark}
            visible={chatVisible}
            aiDisabled={licenseStore.ui.aiOff}
            localPickup={localPickupInputs}
            localPeriod={localPeriodNow}
            noticeAnnouncement={chatNoticeAnnouncement}
            ownerLine={ownerComposerLine}
            ownerLineTakeBack={ownerTakeBackText}
            onOwnerLineRemedy={(remedy) =>
              remedy === "start" ? startClaude() : openClaudeCodeSettings()}
            pickupClock={yjsSync.chatOwners}
            messageOwners={yjsSync.chatOwners}
            ownershipSummary={yjsSync.ownershipSummary}
            acpControls={acp.chatControls}
          />
          <PanelSlot
            kind="side"
            annotations={visibleAnnotations}
            {editor}
            ydoc={activeTab?.ydoc ?? null}
            activeDocFormat={activeTab?.format}
            documentId={activeTab?.id}
            activeAnnotationId={railContent.activeAnnotationId}
            onActiveAnnotationChange={(id) => railContent.setActiveAnnotationId(id)}
            reduceMotion={settingsState.settings.reduceMotion}
            storeReadOnly={yjsSync.storeReadOnly}
            claudeWorkingAnnotationId={claudeActivity.working?.annotationId ?? null}
            tandemMode={modeState.tandemMode}
            {review}
            visible={layoutModel.activeRailTab === "annotations"}
          />
        </div>
        <PeekStrip side="right" collapsed={!effectiveRightVisible} kind="annotations" annotations={visibleAnnotations} onActivate={toggleRightPanel} />
        {#if !effectiveRightVisible && chatState.unreadCount + acp.pendingPermissionCount > 0}
          {@const peekBadge = chatState.unreadCount + acp.pendingPermissionCount}
          <button
            type="button"
            class="chat-unread-peek"
            data-acp-permission={acp.pendingPermissionCount > 0 ? "true" : undefined}
            aria-label={acp.pendingPermissionCount > 0
              ? `${acp.pendingPermissionCount} pending OpenCode permission request${acp.pendingPermissionCount === 1 ? "" : "s"}`
              : `${chatState.unreadCount} unread chat message${chatState.unreadCount === 1 ? "" : "s"}`}
            title="Focus Chat"
            onclick={focusChat}
          >{peekBadge > 9 ? "9+" : peekBadge}</button>
        {/if}
      </div>
    </div>

    <StatusBar
      connected={yjsSync.connected}
      connectionStatus={yjsSync.connectionStatus}
      reconnectAttempts={yjsSync.reconnectAttempts}
      disconnectedSince={yjsSync.disconnectedSince}
      claudeStatus={claudeActivity.status}
      claudeStatusBy={claudeActivity.statusBy}
      claudeActive={claudeActivity.active}
      aiLiveIndicator={aiReadiness.liveIndicator}
      aiState={aiReadiness.state}
      aiLauncherRunning={aiReadiness.launcherRunning}
      aiLauncherCwd={aiReadiness.launcherCwd}
      aiLauncherBusy={aiReadiness.launcherBusy}
      aiLauncherAttached={aiReadiness.launcherAttached}
      aiLocalChat={localChatSetting}
      aiLauncherRestarting={aiReadiness.launcherRestarting}
      aiLauncherStarting={aiReadiness.launcherStarting}
      aiLauncherStandby={aiReadiness.launcherStandby}
      aiLauncherStandbyRecent={aiReadiness.launcherStandbyRecent}
      aiSessionCount={aiReadiness.sessionCount}
      aiLauncherFailure={aiReadiness.launcherFailure}
      aiLauncherFailureDismissed={launcherFailureShown === null}
      onDismissLauncherFailure={dismissLauncherFailure}
      aiChip={aiReadiness.chip}
      onConnectAi={connectAi}
      onRestartClaude={restartClaude}
      onStartClaude={startClaude}
      startTakeBack={ownerTakeBackText}
      onOpenLicenseSettings={openLicenseSettings}
      aiNotice={aiReadiness.aiNotice}
      soloMode={modeState.tandemMode === "solo"}
      pushDelivery={aiReadiness.pushDelivery}
      claudeWorkingTool={claudeActivity.working?.tool ?? null}
      claudeWorkingBy={claudeActivity.workingBy}
      readOnly={isReadOnly}
      saving={saveStore.saving}
      lastSaveOk={saveStore.lastSaveOk}
      {editor}
      {heldCount}
      {cwdDriftView}
      onRelaunchInFolder={relaunchInDriftFolder}
      onDismissDrift={dismissDriftNudge}
      onOptOutDrift={optOutOfDriftNudgePermanently}
    />

    <SettingsModal
      open={settingsModalOpen}
      onClose={() => {
        settingsModalOpen = false;
        // Reset so a subsequent open without an explicit target lands on the
        // default tab instead of replaying the last-requested initial.
        nextSettingsTabId = null;
      }}
      settings={settingsState.settings}
      onUpdate={settingsState.updateSettings}
      returnFocusEl={settingsBtnEl}
      triggerEl={settingsBtnEl}
      connected={yjsSync.connected}
      reconnectAttempts={yjsSync.reconnectAttempts}
      initialTabId={nextSettingsTabId}
      notify={(severity, message) =>
        notifications.push({
          id: `settings-${Date.now()}`,
          type: "launcher",
          severity,
          message,
          timestamp: Date.now(),
        })}
      onReplayTutorial={tutorial.restartTutorial}
    />

    <HelpModal
      open={showHelp}
      onClose={() => (showHelp = false)}
      effectiveShortcutLabels={effectiveShortcutLabels}
    />

    <CompareModal
      documentId={compareDocId}
      fileName={compareFileName}
      onClose={() => (compareDocId = null)}
    />

    <!-- The server's own "Restored … from backup" notice (same dedupKey)
         coalesces with this toast in the tray. -->
    <VersionHistoryModal
      documentId={versionHistoryDocId}
      fileName={versionHistoryFileName}
      canCompare={versionHistoryCanCompare}
      onClose={() => (versionHistoryDocId = null)}
      onRestored={(editsKept) => {
        // The server's notice also re-reads the banner, but not while the
        // stream is down; a second read is coalesced by the banner's sequence.
        bumpBackupsRevision();
        const docId = versionHistoryDocId;
        notifications.push({
          id: generateNotificationId(),
          type: "file-reloaded",
          severity: "info",
          message: editsKept
            ? "Restored. Your unsaved edits were kept as a backup in Version history."
            : "Restored.",
          ...(docId ? { documentId: docId, dedupKey: `restore-backup:${docId}` } : {}),
          timestamp: Date.now(),
        });
      }}
    />

    {#if shouldShowWizard}
      <IntegrationWizardModal
        open={true}
        onClose={closeIntegrationWizard}
        onSetupModels={openModelsSettings}
        tandemClaudeLive={{
          running: aiReadiness.launcherRunning,
          remedy: aiReadiness.launcherRemedy,
          standby: aiReadiness.launcherStandby,
        }}
        {walkthroughVersion}
        {onWalkthroughKept}
        focusClaudeCodeOffer={wizardFocusClaudeCodeOffer}
        onLauncherRemedy={onResumeRemedy}
      />
    {/if}

    {#if modelPickerOpen}
      <!-- The first-run local-model window (#1123): offered once, when the
           wizard closes after Claude was set up in it. Its own close dismisses
           it, revealing the tutorial (gated on `!modelPickerOpen` above).
           Never mounts while dark. -->
      <FirstRunModelPickerModal
        onComplete={dismissModelPicker}
        onNotify={(n) => notifications.push(n)}
      />
    {/if}

    {#if fileOpenDialogOpen}
      <FileOpenDialog onClose={() => (fileOpenDialogOpen = false)} />
    {/if}

    <CommandPalette
      open={paletteOpen}
      onClose={() => (paletteOpen = false)}
      {editor}
      annotations={visibleAnnotations}
      onFocusAnnotation={(id) => railContent.setActiveAnnotationId(id)}
      actionDetails={paletteDetails}
    />

    <ToastContainer
      toasts={notifications.toasts}
      announced={notifications.announced}
      onDismiss={notifications.dismiss}
    />

    <ActivityTray
      items={notifications.activity}
      open={activityOpen}
      reduceMotion={settingsState.settings.reduceMotion}
      onToggle={() => (activityOpen = !activityOpen)}
      onDismiss={notifications.dismissActivity}
      onClear={notifications.clearActivity}
      onAction={(item) => {
        const action = resolveActivityAction(item);
        if (!action) return;
        if (action.kind === "view-backups") return openVersionHistory(action.documentId);
        if (action.kind === "review-setup") return connectAi();
        // The failed doc may have been closed since the error fired; triggerSave
        // would silently skip a closed doc, so tell the user to reopen instead.
        if (yjsSync.tabs.some((t) => t.id === action.documentId)) {
          // `announceBusy`: this is a BUTTON. A save already in flight would
          // otherwise leave the click with no effect and no message, which is
          // exactly what a broken retry looks like.
          void triggerSave(action.documentId, { announceBusy: true });
        } else {
          notifications.push({
            // Deterministic per-doc id (matches the dedupKey) so repeat clicks
            // coalesce on one stable row instead of risking a same-ms id clash.
            id: `retry-unavailable-${action.documentId}`,
            type: "general-error",
            severity: "warning",
            message: "Reopen the document to retry the save.",
            dedupKey: `retry-unavailable:${action.documentId}`,
            timestamp: Date.now(),
          });
        }
      }}
    />

    {#if COWORK_ENABLED && isTauriRuntime() && !shouldShowWizard}
      <!-- Gated off while the wizard is open so only ONE createCoworkStatus
           poller is live at a time and the wizard's Cowork sub-view owns the
           declined state inline. On wizard close this re-mounts and re-derives
           uacDeclined from its own poller (no App-level armed state).
           COWORK_ENABLED (ADR-055): this modal's poller runs unconditionally
           once mounted, so the mount is what keeps a dark desktop build from
           invoking cowork_get_status every 30 s. -->
      <CoworkAdminDeclinedModal />
    {/if}

  {/if}
</div>

{#snippet titleBarTabs()}
  <DocumentTabs
    tabs={tabOrder.orderedTabs}
    activeTabId={yjsSync.activeTabId}
    onTabSwitch={yjsSync.setActiveTabId}
    onTabClose={documentWorkspace.closeTabAndRecord}
    onCloseToLeft={documentWorkspace.closeTabsToLeft}
    onCloseOthers={documentWorkspace.closeOtherTabs}
    onCloseToRight={documentWorkspace.closeTabsToRight}
    onSaveTarget={documentWorkspace.saveDocumentTarget}
    onToggleSourceViewTarget={documentWorkspace.requestToggleSourceViewTarget}
    isTabInSourceView={documentWorkspace.isTabInSourceView}
    reorder={tabOrder.reorder}
    reduceMotion={settingsState.settings.reduceMotion}
    uniformTabWidth={settingsState.settings.uniformTabWidth}
    onRequestOpenDialog={() => void requestOpenFile()}
    openMenuTrigger={newTabMenuTrigger}
    onTabRename={(tabId, newName) =>
      yjsSync.handleTabRename(tabId, newName, (message) =>
        notifications.push({
          id: generateNotificationId(),
          type: "launcher",
          severity: "error",
          message,
          timestamp: Date.now(),
        }),
      )}
    renameTrigger={renameTabTrigger}
    closedTabTop={closedTabStack.top}
    onReopenClosed={documentWorkspace.reopenClosedTab}
    ownerFields={yjsSync.ownerFields}
    ownershipSummary={yjsSync.ownershipSummary}
    onStartTandemClaude={startClaude}
  />
{/snippet}

{#snippet resizeHandle(side: "left" | "right", onmousedown: (e: MouseEvent) => void, testId?: string, widthPx?: number)}
  <div
    data-testid={testId ?? `${side}-panel-resize-handle`}
    class="rail-resize-handle"
    role="slider"
    aria-orientation="horizontal"
    aria-label={side === "left" ? "Resize left panel" : "Resize right panel"}
    aria-valuenow={widthPx !== undefined
      ? Math.round(((widthPx - PANEL_MIN_WIDTH) / (PANEL_MAX_WIDTH - PANEL_MIN_WIDTH)) * 100)
      : 50}
    aria-valuemin={0}
    aria-valuemax={100}
    tabindex="0"
    {onmousedown}
    onkeydown={(e) => {
      const STEP = 16;
      const BIG_STEP = 80;
      let delta: number | null = null;
      if (e.key === "ArrowRight" || e.key === "ArrowUp") delta = STEP;
      else if (e.key === "ArrowLeft" || e.key === "ArrowDown") delta = -STEP;
      else if (e.key === "PageUp") delta = BIG_STEP;
      else if (e.key === "PageDown") delta = -BIG_STEP;
      else if (e.key === "Home") delta = PANEL_MIN_WIDTH - (side === "left" ? dragResizeLeft.width : dragResizeRight.width);
      else if (e.key === "End") delta = PANEL_MAX_WIDTH - (side === "left" ? dragResizeLeft.width : dragResizeRight.width);
      if (delta !== null) {
        e.preventDefault();
        e.stopPropagation();
        // No keyup counterpart: handleResizeStep persists the width on each step.
        if (side === "left") dragResizeLeft.handleResizeStep(delta);
        else dragResizeRight.handleResizeStep(delta);
      }
    }}
  ></div>
{/snippet}

<!-- Edge-click collapse zone: full-height 12px strip at the outer edge of
     the rail. Both rails run edge-to-edge top-to-bottom; the grip bar inside
     is vertically centered. The right rail's scrollbar shares the outer edge
     — a known minor conflict; the strip stays narrow so a Windows scrollbar
     (~17px) remains grabbable from the inside half. Sibling of panel content
     (not a parent) so descendant clicks never bubble in. -->
{#snippet edgeCollapse(side: "left" | "right", onToggle: () => void)}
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

{#snippet editorColumn()}
  <!-- Non-scrolling offset parent for the floating find bar: anchors it to the
       editor column's top-right so it floats above the doc and never scrolls
       away. `.editor-scroll` keeps all its bindings, handlers, and styles. -->
  <div class="editor-column-wrap">
    <!-- `role="main"`, not `region`: this is the document being edited, so it
         is the page's main content. As a bare region it satisfied no landmark
         rule, and axe's `page-has-main` / `landmark-one-main` both fired —
         invisibly, because the audit scoped itself to `#root`, where page-level
         landmark rules do not apply. Exactly one editor column, so exactly one
         `main`. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <!-- The warning is right in general and wrong here: a scroll container with
         no focusable content is the documented exception (it is what axe's
         `scrollable-region-focusable` asks for), and the value is `undefined`
         whenever the editor IS focusable. See `editorScrollTabIndex`. -->
    <div
      bind:this={editorScrollEl}
      data-testid="editor-scroll-container"
      tabindex={editorScrollTabIndex}
      class="editor-scroll tandem-scroll-fade-y"
      class:hide-raw-md={!settingsState.settings.showRawMarkdown && activeTab?.format !== "pmd"}
      class:tandem-scroll-pill-surface={!documentWorkspace.inSourceView}
      class:tandem-scroll-pill-host={scrollPillEnabled}
      use:scrollFade={"y"}
      role="main"
      aria-label="Document editor"
      style={`position: relative; flex: 1; overflow: auto; padding: max(var(--tandem-space-7), 52px) var(--tandem-space-5) var(--tandem-space-7) var(--tandem-space-5); border: ${fileDrop.fileDragOver || tauriFileDrop.fileDragOver ? "2px dashed var(--tandem-accent)" : "2px solid transparent"}; background: ${fileDrop.fileDragOver || tauriFileDrop.fileDragOver ? "var(--tandem-accent-bg)" : "var(--tandem-bg)"}; border-radius: ${fileDrop.fileDragOver || tauriFileDrop.fileDragOver ? "var(--tandem-r-5)" : "0"};`}
      ondragover={fileDrop.handleEditorDragOver}
      ondragleave={fileDrop.handleEditorDragLeave}
      ondrop={fileDrop.handleEditorDrop}
    >
    <ReviewOnlyBanner
      visible={isReadOnly && activeTab?.format === "docx"}
      documentId={activeTab?.id}
    />
    <!-- Every format, not just .docx (#1238): an external change while the
         document holds unsaved edits raises the same keep-vs-reload choice
         whatever the format, so this banner must be mountable for all of them.
         It renders nothing unless the server has flagged a conflict.

         `{#key activeTab.id}` for the same reason SourceView has one: this is a
         SINGLE instance whose ydoc prop would otherwise swap on every tab
         switch, and `resolve()` writes `error`/`pending` AFTER an await — so an
         in-flight resolve for tab A would land its failure text on tab B's
         banner and re-enable B's buttons mid-request. Remounting per tab makes
         that structurally impossible. (`resolve()` also pins its own document,
         so the component is correct standalone; this is the outer guard.)

         NOT in source view: the raw-markdown textarea is served from a
         `documentId`-keyed fetch that never re-runs when the server replaces
         the Y.Doc, so "Reload from file" would appear to work and then be
         silently undone by the next commit posting the stale draft. Leaving the
         conflict unsurfaced there is not a dead end — exiting source view shows
         the banner, and the source-view commit route refuses while a conflict
         is pending, surfacing the reason inline. -->
    {#if activeTab && !documentWorkspace.inSourceView}
      {#key activeTab.id}
        <ExternalConflictBanner
          ydoc={activeTab.ydoc}
          documentId={activeTab.id}
          fileName={activeTab.fileName}
          format={activeTab.format}
          source={activeTab.source}
          readOnly={isReadOnly}
          onCompare={openCompare}
        />
      {/key}
    {/if}
    <!-- #2273. Per-tab remount for the same in-flight reason as the conflict
         banner above. Shown in source view too: it never reloads content, so
         the stale-draft hazard that keeps the conflict banner out does not
         apply, and a source-view commit is itself a save that can raise it. -->
    {#if activeTab}
      {#key activeTab.id}
        <ReadOnlyFileBanner
          ydoc={activeTab.ydoc}
          documentId={activeTab.id}
          fileName={activeTab.fileName}
        />
      {/key}
    {/if}
    <!-- ADR-057 PR 2: Claude kept this document's unsaved edits. Per-tab remount
         like the banners above. Shown in source view too: its Version history
         button leads to a restore, which `openVersionHistory` refuses there. -->
    {#if activeTab}
      {#key activeTab.id}
        <KeptEditsBanner
          documentId={activeTab.id}
          fileName={activeTab.fileName}
          onOpenHistory={openVersionHistory}
        />
      {/key}
    {/if}
    <!-- D-5: a projection, not an event. Document-independent (`/health`
         reports one aggregate: flag off one process-global round, flag on the
         oldest of the rounds keyed by document and by message), so it sits
         outside the per-tab guards above. -->
    <WakeStallBanner
      stalledMs={aiReadiness.deliveryStalledMs}
      keyed={aiReadiness.deliveryKeyed}
    />
    {#if activeTab && activeTab.format === "docx"}
      <FidelityReportBanner
        ydoc={activeTab.ydoc}
        documentId={activeTab.id}
        fileName={activeTab.fileName}
      />
    {/if}
    {#snippet editorContent()}
      <Editor
        ydoc={activeTab!.ydoc}
        claudeFocusOwner={activeOwnerFields}
        provider={activeTab!.provider}
        readOnly={isReadOnly}
        currentFilePath={activeTab!.filePath}
        format={activeTab!.format}
        activeAnnotationId={railContent.activeAnnotationId}
        onEditorReady={(ed) => (editor = ed)}
        onAnnotationClick={(id) => {
          layoutModel.selectRailTab("annotations");
          railContent.setActiveAnnotationId(id);
        }}
        onClearAnnotation={() => {
          railContent.setActiveAnnotationId(null);
        }}
        onSlashCommandMenuChange={(open) => (slashCommandMenuOpen = open)}
        onFocusChat={focusChat}
        onComposeAnnotation={requestAnnotationComposer}
        onNotify={(n) => notifications.push(n)}
      />
    {/snippet}
    <!-- One snippet, two call sites: left wires `marginNotes`, right wires
         `marginComments` (the only per-side difference). All other props +
         handlers are identical, so the distinct annotation wiring lives at the
         call site rather than in two near-identical bodies. -->
    {#snippet marginColumn(side: "left" | "right", annotations: readonly Annotation[])}
      <!-- Per-side geometry + mode resolved from `side`: the format clamp (docx
           → full|off) and presence-collapse (empty side → off) both live in the
           editorStage getters, so each call site gets its side-correct width.
           A side rendered here is never `off` (the {#if leftVisible/rightVisible}
           guards gate mounting), so `geom` is always the live widthMode track. -->
      {@const geom = side === "left" ? editorStage.leftGeometry : editorStage.rightGeometry}
      {@const mode = side === "left" ? editorStage.leftMode : editorStage.rightMode}
      <!-- Which box the column's inline geometry measures against. Derived here
           rather than passed per call site: there are four `{@render}` sites but
           only ONE <MarginColumn>, so a per-site prop is impossible — and
           deriving it from the same condition the branch below tests means it
           cannot drift out of sync. docx renders the column as a direct child of
           the stage (no `.margin-track` wrapper), so percentage geometry there
           would resolve against the whole stage. -->
      {@const sizing = activeTab?.format === "docx" ? "layer" : "track"}
      <MarginColumn
        {side}
        {annotations}
        positions={marginPositions.byId}
        width={geom.column}
        {sizing}
        edgeInset={geom.inset}
        gap={geom.gap}
        {mode}
        activeAnnotationId={railContent.activeAnnotationId}
        repliesById={marginReplies.byId}
        reduceMotion={settingsState.settings.reduceMotion}
        onClick={(ann) => {
          railContent.setActiveAnnotationId(ann.id);
          review.scrollToAnnotation(ann);
        }}
        onAccept={review.handleAccept}
        onDismiss={review.handleDismiss}
        onRemove={marginHandlers.onRemove}
        onResolve={marginHandlers.onResolve}
        onEdit={marginHandlers.onEdit}
        onReply={marginHandlers.onReply}
        onSendToClaude={marginHandlers.onSendToClaude}
        isTargetLost={review.isTargetLost}
        onAcceptReplySuggestion={review.acceptReplySuggestion}
      />
    {/snippet}
    {#if documentWorkspace.inSourceView && activeTab}
      <!-- Raw-markdown source view (#1021) replaces the WYSIWYG stage entirely.
           The Tiptap editor unmounts (editor → null); margin hooks park safely
           via their null-editor guards (see createMarginPositions).

           This UNMOUNTS marginLayerEl, which INVARIANT 1 below forbids across
           *marginView* toggles. It's safe here because `documentWorkspace.inSourceView` is
           margin-independent state — no margin effect reads or writes it, so
           there's no bind:this feedback loop (the storm INVARIANT 1 guards is a
           self-triggering cycle, not a one-way unmount on an external toggle). -->
      <!-- Keyed on the tab ID so switching to another source-view tab remounts
           a fresh SourceView that re-fetches + restores that tab's own draft —
           rather than reactively swapping documentId on a shared instance. -->
      {#key activeTab.id}
        <SourceView
          documentId={activeTab.id}
          ydoc={activeTab.ydoc}
          initialDraft={documentWorkspace.sourceDrafts.get(activeTab.id)}
          onDraftChange={(documentId, text, dirty) => documentWorkspace.updateSourceDraft(documentId, text, dirty)}
          onSave={(documentId, intent, ydoc) =>
            documentWorkspace.saveDocumentTargetAfterSourceCommit(documentId, intent, ydoc)}
          onCommandsChange={documentWorkspace.updateSourceViewCommands}
          onExit={documentWorkspace.exitSourceView}
          lineWrap={settingsState.settings.sourceViewLineWrap}
        />
      {/key}
    {:else}
      <!-- Margin-annotation positioning layer + editor stage (#649 / Phase 3.5).
         The layer wraps editor content so its block height matches the
         editor's; bubble Y-positions + scroll sync are measured against it.

         INVARIANT 1 — no re-bind: this <div> must remain mounted across
         marginView toggles. `marginLayerEl` is a $state ref read inside
         useMarginPositions's $effect, which subscribes; re-binding via
         {#if}/{#key} would cause listener teardown/rebuild storms (the
         feedback_svelte_state_bind_this_loop pattern). Only the element's
         STYLE changes (grid ⇄ contents/relative); it never remounts.

         INVARIANT 2 — getEnabled() short-circuit ordering: recompute() reads
         layer.getBoundingClientRect() ONLY after the getEnabled() early-return.
         When margins are off the layer is `display: contents` (docx) or a
         collapsed grid (non-docx); measuring then would be meaningless, so the
         guard must stay ahead of the rect read. Don't move it.

         INVARIANT 3 — no padding/border on the stage: useMarginPositions reads
         the border-box top as the bubble origin, and the grid's first row
         starts at the content-box top. Any padding-/border-top would offset
         every bubble. Spacing lives on `.editor-scroll`; the stage and its
         `.margin-track` cells stay padding/border-free.

         Layout is format-aware (editorStage.layerStyle):
         - docx keeps its own path — `position: relative` (margin siblings
           absolutely position against the layer) / `display: contents` off.
         - non-docx is a CSS Grid stage [1fr · marginL · content · marginR · 1fr]:
           content track at the reading measure, per-side margin tracks (272px
           shown / 0 hidden), `1fr` gutters centering the block. Reserve is
           taken only where a margin renders (the per-side fix). -->
    <div bind:this={marginLayerEl} data-testid="editor-stage" style={editorStage.layerStyle}>
      {#if activeTab?.format === "docx"}
        {#key activeTab.id}
          {@render editorContent()}
        {/key}
        {#if editorStage.leftVisible && activeTab}{@render marginColumn("left", marginNotes)}{/if}
        {#if editorStage.rightVisible && activeTab}{@render marginColumn("right", marginComments)}{/if}
      {:else}
        <!-- Content track (grid column 3). The grid template caps its width at
             the reading measure; the `1fr` gutters (columns 1 & 5) center it.

             INVARIANT 5 — every cell pins `grid-row: 1`. The margin tracks are
             declared AFTER the content in DOM order but at lower column indices
             (2 & 4 vs 3). Under the default sparse `grid-auto-flow: row`, an
             item whose explicit column is behind the auto-placement cursor is
             bumped to the next row — so without an explicit row the margin
             tracks land in row 2, BELOW the content, dumping every bubble at the
             bottom of the stage. `grid-row: 1` on all three keeps the single-row
             layout the bubble-offset math assumes. Don't drop it. -->
        <div class="editor-content-track" style="grid-column: 3; grid-row: 1;">
          {#if activeTab}
            {#key activeTab.id}
              {@render editorContent()}
            {/key}
          {:else}
            <EmptyState
              connected={yjsSync.connected}
              aiChip={aiReadiness.chip}
              onOpenFile={() => (fileOpenDialogOpen = true)}
              onRetry={() => yjsSync.reconnect()}
              onOpenSettings={openSettingsModalWithAck}
              onConnectAi={connectAi}
              onRestartClaude={restartClaude}
              onStartFreshClaude={startFreshClaude}
              onStartClaude={startClaude}
              aiNotice={aiReadiness.aiNotice}
              onOpenLicenseSettings={openLicenseSettings}
            />
          {/if}
        </div>
        <!-- Per-side margin tracks (grid columns 2 & 4): a `position: relative`
             cell of the reserve width. MarginColumn's existing absolute
             geometry lands unchanged inside it, and the cell top equals the
             layer top so layer-relative bubble offsets stay valid. Mounted only
             when that side renders a margin. -->
        {#if editorStage.leftVisible && activeTab}
          <div class="margin-track" style="grid-column: 2; grid-row: 1;">
            {@render marginColumn("left", marginNotes)}
          </div>
        {/if}
        {#if editorStage.rightVisible && activeTab}
          <div class="margin-track" style="grid-column: 4; grid-row: 1;">
            {@render marginColumn("right", marginComments)}
          </div>
        {/if}
      {/if}
    </div>
    <!-- End-of-document marker — gives the editor enough trailing scroll
         room that the last heading can reach the scroll-spy threshold zone
         (top of the viewport) when clicked from the outline. A faint pill
         marks where the document ends; the rest is empty whitespace.
         Hidden when there's no active document so the EmptyState scene
         isn't dragged down by phantom space. -->
    {#if activeTab}
      <!-- `data-scroll-spacer` is a contract, not decoration: the scroll pill
           subtracts this block's height so 70vh of blank scroll room doesn't
           read as document length. Deleting the attribute puts a pill on every
           file; see `contentExtent` in `editor/scroll-pill.ts`. -->
      <div class="editor-end-marker" data-scroll-spacer aria-hidden="true">
        <span class="editor-end-pill">End of document</span>
      </div>
    {/if}
    {/if}
    </div>
    <!-- Scroll pill: sibling of the scroll container, never a child — see the
         mount-point note in `ScrollPill.svelte`. -->
    <ScrollPill
      scrollEl={editorScrollEl}
      enabled={scrollPillEnabled}
      reduceMotion={settingsState.settings.reduceMotion}
    />
    <!-- Find/Replace bar: sibling of the scroll container so it floats top-right
         of the editor column without scrolling with the document. The `{#if open}`
         gate lives inside the component. -->
    <FindReplaceBar
      {editor}
      open={findBarOpen}
      onClose={() => (findBarOpen = false)}
      tabs={yjsSync.tabs}
      forceScope={findBarForceScope}
    />
  </div>
{/snippet}

<style>
  /* Measured wrapper for the top-of-shell banners (see markup above).

     `flex-shrink: 0` is DEFENSIVE, and the reason is narrower than it looks:
     wrapping does not by itself make the stack shrinkable, because a column
     flex item with `overflow: visible` gets `min-height: auto`, whose
     content-based minimum is its full min-content height — the same floor each
     banner already had as a direct child. It earns its place as the guard for
     the one case that WOULD shrink: adding `overflow: hidden` here drops that
     automatic minimum to 0, at which point the wrapper compresses while its
     block children overflow, getBoundingClientRect() under-reports the height,
     and the pill lands back on the banner text.

     So: no `overflow: hidden` (it also clips the banners' slide-in, which
     translates from -100% over the titlebar, and their box-shadow), and no
     `display: contents` (it erases the box entirely — ResizeObserver skips
     box-less elements and getBoundingClientRect returns zeros). No padding,
     border, margin or gap either, per rule 2 of the index.html contract. */
  .banner-stack {
    flex-shrink: 0;
  }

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
    transition: background 0.15s;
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
  .chat-unread-peek {
    position: absolute;
    z-index: 2;
    inset-inline-start: 50%;
    top: 50%;
    transform: translate(-50%, -50%);
    min-width: 20px;
    height: 20px;
    padding: 0 5px;
    border: 2px solid var(--tandem-surface-muted);
    border-radius: var(--tandem-r-pill);
    background: var(--tandem-accent);
    color: var(--tandem-accent-fg);
    font: inherit;
    font-size: var(--tandem-text-2xs);
    font-weight: 700;
    cursor: pointer;
  }
  .chat-unread-peek:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 2px;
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
  .rail-tabs-row {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
    margin: 12px 12px 10px;
    flex-shrink: 0;
  }
  .rail-tabs-track {
    display: flex;
    flex: 1;
    gap: 3px;
    padding: 4px;
    background: var(--tandem-surface-sunk);
    border-radius: var(--tandem-r-pill);
    font-size: 11.5px;
  }
  .rail-tab {
    flex: 1;
    text-align: center;
    padding: 5px 8px;
    border: none;
    border-radius: var(--tandem-r-pill);
    background: transparent;
    color: var(--tandem-fg-subtle);
    font: inherit;
    font-weight: 500;
    cursor: pointer;
    position: relative;
    white-space: nowrap;
    transition: background 140ms ease, color 140ms ease;
  }
  .rail-tab:hover:not(.on) {
    color: var(--tandem-fg);
  }
  .rail-tab.on {
    background: var(--tandem-surface);
    color: var(--tandem-fg);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
  }
  .rail-tab-badge {
    position: absolute;
    top: 2px;
    right: 2px;
    background: var(--tandem-error);
    color: var(--tandem-error-fg);
    font-size: 9px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
  }
  /* Reduce motion (#1425): a colour-only crossfade, same shape as `.acb-btn`
     (ApplyChangesButton.svelte) — but this one shipped without the guard pair
     `.rail-shell`/`.rail-resize-handle` above already carry. The `@media`
     guard has the SAME specificity as `.rail-tab` (one class each), so it
     wins only by being declared AFTER it — the general hazard
     `.rail-shell.dragging`'s note above documents. `.rail-tab.on` and
     `.rail-tab:hover:not(.on)` are higher-specificity but declare no
     `transition` of their own today, so neither is racing this guard; if
     either ever gains one, it would need to join both halves below. No
     `!important`: that's reserved for an `animation` guard racing a
     higher-specificity or inline rule (ActivityTray.svelte, StatusBar.svelte)
     — not the case here. */
  @media (prefers-reduced-motion: reduce) {
    .rail-tab {
      transition: none;
    }
  }
  :global(body.tandem-reduce-motion) .rail-tab {
    transition: none;
  }

  /* Only reachable when `editorScrollTabIndex` is 0 (a read-only document, see
     its doc comment). `:focus-visible` rather than `:focus` so a mouse click
     anywhere in the document doesn't ring the whole editor. Inset by the 2px
     transparent border the scroller already carries for its file-drop state, so
     the ring sits inside the column instead of over the rail seam. */
  .editor-scroll:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: -2px;
  }
  /* File-drop chrome crossfade (#1425). Was an inline `style={...}` declaration
     on the element below — structurally unreachable by any stylesheet rule,
     including this reduce-motion pair, the same shape #1396 fixed for the rail
     drag strip (see tests/design-system-impl/rail-clearance-contract.test.ts).
     Moved here as its own static rule; the `border`/`background` VALUES stay
     inline since they're conditional on `fileDrop.fileDragOver` /
     `tauriFileDrop.fileDragOver` — only the always-the-same `transition`
     moved. Selector matches the element's literal `class="editor-scroll ..."`
     (App.svelte, the `<div bind:this={editorScrollEl} ...>`), so this rule
     targets the exact node the inline style used to animate. */
  .editor-scroll {
    transition:
      border-color 0.15s,
      background 0.15s;
  }
  @media (prefers-reduced-motion: reduce) {
    .editor-scroll {
      transition: none;
    }
  }
  :global(body.tandem-reduce-motion) .editor-scroll {
    transition: none;
  }

  .editor-column-wrap {
    /* Wraps `.editor-scroll` so the floating find bar (its sibling) anchors to
       the editor column's bounds and floats above the scrolling document rather
       than scrolling with it. Takes the flex slot `.editor-scroll` held in the
       editor row; the scroll element fills it. As an *ancestor* of
       `.editor-scroll` it doesn't alter the positioned-ancestor chain for the
       margin bubbles (INVARIANT 4 resolves them against `.margin-track`). */
    position: relative;
    flex: 1;
    min-width: 0;
    display: flex;
  }

  /* Editor stage grid cells (Phase 3.5; non-docx). Both cells are
     padding/border-free so the grid's first row starts at the stage's
     border-box top — the origin useMarginPositions measures bubble offsets
     against (INVARIANT 3). */
  .editor-content-track {
    /* `min-width: 0` lets the content shrink below the reading measure when the
       margin tracks + gutters consume the row (the minmax(0,…) track floor);
       without it a grid item's `min-width: auto` would force overflow. */
    min-width: 0;
  }
  .margin-track {
    /* INVARIANT 4 — `position: relative` is load-bearing, NOT cosmetic. A grid
       container does NOT establish a positioned containing block for its
       descendants, so without this rule MarginColumn's absolute bubbles + leader
       SVG would resolve against `.editor-scroll` (the next positioned ancestor),
       breaking bubble X (off-track) AND Y (`.editor-scroll`'s padding-box top,
       not the layer's border-box top — the origin useMarginPositions measures).
       With it, the cell top equals the stage(layer) top (single grid row, no
       padding), so MarginColumn's layer-relative `top` offsets land correctly.
       Do not drop it during a CSS tidy. */
    position: relative;
    min-width: 0;
  }

  .editor-end-marker {
    /* Trailing scroll room so the outline's last heading can pin to the top.
       Pill sits just below content; the remaining height is empty whitespace
       so the user can scroll the last heading up to the threshold zone. */
    height: 70vh;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding-top: var(--tandem-space-5);
    pointer-events: none;
  }
  .editor-end-pill {
    font-size: var(--tandem-text-2xs, 10px);
    font-weight: 500;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--tandem-fg-faint, var(--tandem-fg-subtle));
    background: var(--tandem-surface-muted);
    border-radius: var(--tandem-r-pill);
    padding: var(--tandem-space-1) var(--tandem-space-3);
    /* No `opacity` here. `--tandem-fg-faint` sits just above the AA floor by
       construction — it is the lightest rung the 4.5:1 requirement permits — so
       compositing it at 0.6 pushed the *rendered* contrast back under 4.5:1.
       The token's guarantee is about the colour, and opacity silently spends
       it. (This margin is thin on purpose and is the whole reason the
       de-emphasis ladder is as compressed as it is: on a near-white surface,
       AA for small text caps how light de-emphasised text can be.) The wrapper is `aria-hidden`, which exempts this from the
       accessibility tree but not from being visible text a sighted user has to
       read. De-emphasis comes from the faint token and the 2xs size instead. */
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
     above: `.panel-edge-collapse:hover::before` (above) is higher-specificity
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
