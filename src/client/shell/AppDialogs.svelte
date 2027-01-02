<script lang="ts">
/**
 * The windows and overlays App.svelte mounts after the shell: Settings, the
 * context menu, Help, the five document modals, the setup wizard, the
 * first-run model window, the file-open dialog, the command palette, toasts
 * and the activity tray. There is no wrapper element, so each one is still a
 * child of App's root in the same place. Source order here is layer order:
 * a later sibling paints over an earlier one at the same z-index, which Help
 * (over Settings) and the file-open dialog rely on.
 *
 * It holds no state and runs no effect. App owns the five plain open flags
 * and each is closed through a required callback, so a missing one is a type
 * error (a dropped `bind:` would not be); the document modals and the wizard
 * open and close through their stores. The stores arrive whole and are read
 * where they are used; never destructure one, or its getters are read once.
 */
import type { Editor as TiptapEditor } from "@tiptap/core";
import { isScratchpadPath } from "../../shared/paths.js";
import type { Annotation } from "../../shared/types.js";
import { generateNotificationId } from "../../shared/utils";
import { triggerSave } from "../actions/builtin.svelte";
import type { RemappableShortcutId } from "../actions/keybindings.js";
import ActivityTray from "../components/ActivityTray.svelte";
import { resolveActivityAction } from "../components/activityActions.js";
import CommandPalette from "../components/CommandPalette.svelte";
import CommentsExportModal from "../components/CommentsExportModal.svelte";
import CompareModal from "../components/CompareModal.svelte";
import FileOpenDialog from "../components/FileOpenDialog.svelte";
import FirstRunModelPickerModal from "../components/FirstRunModelPickerModal.svelte";
import HelpModal from "../components/HelpModal.svelte";
import IntegrationWizardModal from "../components/IntegrationWizardModal.svelte";
import NoteChoiceModal from "../components/NoteChoiceModal.svelte";
import PmdCopyModal from "../components/PmdCopyModal.svelte";
import SettingsModal from "../components/SettingsModal.svelte";
import ToastContainer from "../components/ToastContainer.svelte";
import VersionHistoryModal from "../components/VersionHistoryModal.svelte";
import ThemedContextMenu from "../context-menu/ThemedContextMenu.svelte";
import { bumpBackupsRevision } from "../hooks/backupsRevision.svelte";
import type { AiReadiness } from "../hooks/useAiReadiness.svelte";
import type { createClaudeControls } from "../hooks/useClaudeControls.svelte";
import type { createDocumentModals } from "../hooks/useDocumentModals.svelte";
import type { NotificationsState } from "../hooks/useNotifications.svelte";
import type { TandemSettingsState } from "../hooks/useTandemSettings.svelte";
import type { WizardLifecycle } from "../hooks/useWizardLifecycle.svelte";
import type { YjsSyncState } from "../hooks/yjsSync.svelte";
import { reopenNotice } from "../notifications/reopen-notice";
import type { createSettingsTarget } from "../settings/target.svelte";

let {
  settingsOpen,
  onCloseSettings,
  settingsFocusEl,
  helpOpen,
  onCloseHelp,
  fileOpenDialogOpen,
  onCloseFileOpen,
  paletteOpen,
  onClosePalette,
  activityOpen,
  onToggleActivity,
  settingsState,
  settingsTarget,
  yjsSync,
  notifications,
  docModals,
  wizardLifecycle,
  aiReadiness,
  claudeControls,
  aiOff,
  effectiveShortcutLabels,
  editor,
  annotations,
  consoleTheme,
  openSection,
  onReplayTutorial,
  onFocusAnnotation,
  onContextMenuClosed,
}: {
  settingsOpen: boolean;
  onCloseSettings: () => void;
  /** The button that opened Settings (the Console opener, or the toolbar
   * button): focus returns to it, and a click on it is not an outside click. */
  settingsFocusEl: HTMLButtonElement | null;
  helpOpen: boolean;
  onCloseHelp: () => void;
  fileOpenDialogOpen: boolean;
  onCloseFileOpen: () => void;
  paletteOpen: boolean;
  onClosePalette: () => void;
  activityOpen: boolean;
  onToggleActivity: () => void;
  settingsState: Pick<TandemSettingsState, "settings" | "updateSettings">;
  settingsTarget: Pick<ReturnType<typeof createSettingsTarget>, "current">;
  yjsSync: Pick<YjsSyncState, "connected" | "reconnectAttempts" | "activeTabId" | "tabs">;
  notifications: Pick<
    NotificationsState,
    "push" | "toasts" | "announced" | "dismiss" | "activity" | "dismissActivity" | "clearActivity"
  >;
  docModals: Pick<
    ReturnType<typeof createDocumentModals>,
    | "compareDocId"
    | "compareTab"
    | "versionHistoryDocId"
    | "commentsExport"
    | "pmdCopyTab"
    | "noteChoice"
    | "chooseNote"
    | "fileName"
    | "canCompare"
    | "close"
    | "openVersionHistory"
  >;
  wizardLifecycle: Pick<
    WizardLifecycle,
    | "show"
    | "close"
    | "walkthroughVersion"
    | "onWalkthroughKept"
    | "focusClaudeCodeOffer"
    | "modelPickerOpen"
    | "dismissModelPicker"
  >;
  aiReadiness: Pick<AiReadiness, "launcherRunning" | "launcherRemedy" | "launcherStandby">;
  claudeControls: Pick<
    ReturnType<typeof createClaudeControls>,
    "onResumeRemedy" | "paletteDetails" | "connectAi"
  >;
  aiOff: boolean;
  effectiveShortcutLabels: Map<RemappableShortcutId, string>;
  editor: TiptapEditor | null;
  annotations: Annotation[];
  consoleTheme: boolean;
  openSection: (section: "local-models") => void;
  onReplayTutorial: (resetSeedIds: readonly string[]) => void;
  onFocusAnnotation: (id: string) => void;
  /** The context menu closed: the rails re-check whether to stay floated. */
  onContextMenuClosed: () => void;
} = $props();

const openPaths = () => yjsSync.tabs.map((t) => t.filePath);

/** Said of a scratchpad copied, unless it was closed or saved meanwhile. */
const stillUnsaved = (original: string) =>
  isScratchpadPath(original) && openPaths().includes(original)
    ? " The scratchpad is still open, and it still isn't saved."
    : "";

const sayCopy = (severity: "info" | "warning", message: string) =>
  notifications.push({
    id: generateNotificationId(),
    type: "general-error",
    severity,
    message,
    timestamp: Date.now(),
  });
</script>

<SettingsModal
  open={settingsOpen}
  onClose={onCloseSettings}
  settings={settingsState.settings}
  onUpdate={settingsState.updateSettings}
  returnFocusEl={settingsFocusEl}
  triggerEl={settingsFocusEl}
  connected={yjsSync.connected}
  reconnectAttempts={yjsSync.reconnectAttempts}
  initialTabId={settingsTarget.current?.page}
  initialSectionId={settingsTarget.current?.section}
  notify={(severity, message) =>
    notifications.push({
      id: `settings-${Date.now()}`,
      type: "launcher",
      severity,
      message,
      timestamp: Date.now(),
    })}
  {onReplayTutorial}
/>

<ThemedContextMenu documentId={yjsSync.activeTabId} onClosed={onContextMenuClosed} />

<HelpModal
  open={helpOpen}
  onClose={onCloseHelp}
  {effectiveShortcutLabels}
/>

<CompareModal
  documentId={docModals.compareDocId}
  fileName={docModals.fileName}
  tab={docModals.compareTab}
  activeDocumentId={yjsSync.activeTabId}
  onClose={docModals.close}
/>

<CommentsExportModal
  snapshot={docModals.commentsExport}
  {aiOff}
  openPaths={openPaths()}
  onClose={docModals.close}
/>

{#if docModals.noteChoice}
  <NoteChoiceModal
    target={docModals.noteChoice.target}
    found={docModals.noteChoice.found}
    onChoose={docModals.chooseNote}
    onClose={docModals.close}
  />
{/if}

{#if docModals.pmdCopyTab}
  {@const tab = docModals.pmdCopyTab}
  <PmdCopyModal
    documentId={tab.id}
    fileName={tab.fileName}
    filePath={tab.filePath}
    openPaths={openPaths()}
    ydoc={tab.ydoc}
    onClose={docModals.close}
    onSaved={(fileName, original) =>
      sayCopy(
        "info",
        `Saved a copy as ${fileName}; it is open in a new tab.${stillUnsaved(original)}`,
      )}
    onProblem={(message) => sayCopy("warning", message)}
  />
{/if}

<!-- The server's own "Restored … from backup" notice has this toast's id, so
     the tray counts one restore once. -->
<VersionHistoryModal
  documentId={docModals.versionHistoryDocId}
  fileName={docModals.fileName}
  canCompare={docModals.canCompare}
  onClose={docModals.close}
  onRestored={(editsKept, note, noticeId) => {
    // The server's notice also re-reads the banner, but not while the
    // stream is down; a second read is coalesced by the banner's sequence.
    bumpBackupsRevision();
    const docId = docModals.versionHistoryDocId;
    notifications.push({
      id: noticeId ?? generateNotificationId(),
      type: "file-reloaded",
      severity: "info",
      message:
        (editsKept
          ? "Restored. Your unsaved edits were kept as a backup in Version history."
          : "Restored.") + (note ? ` ${note}` : ""),
      ...(docId ? { documentId: docId, dedupKey: `restore-backup:${docId}` } : {}),
      timestamp: Date.now(),
    });
  }}
/>

{#if wizardLifecycle.show}
  <IntegrationWizardModal
    open={true}
    onClose={wizardLifecycle.close}
    onSetupModels={() => openSection("local-models")}
    tandemClaudeLive={{
      running: aiReadiness.launcherRunning,
      remedy: aiReadiness.launcherRemedy,
      standby: aiReadiness.launcherStandby,
    }}
    walkthroughVersion={wizardLifecycle.walkthroughVersion}
    onWalkthroughKept={wizardLifecycle.onWalkthroughKept}
    focusClaudeCodeOffer={wizardLifecycle.focusClaudeCodeOffer}
    onLauncherRemedy={claudeControls.onResumeRemedy}
  />
{/if}

{#if wizardLifecycle.modelPickerOpen}
  <!-- The first-run local-model window (#1123): offered once, when the
       wizard closes after Claude was set up in it. Its own close dismisses
       it, revealing the tutorial (BannerStack.svelte gates it on `!wizardLifecycle.modelPickerOpen`). -->
  <FirstRunModelPickerModal
    onComplete={wizardLifecycle.dismissModelPicker}
    onNotify={(n) => notifications.push(n)}
  />
{/if}

{#if fileOpenDialogOpen}
  <FileOpenDialog onClose={onCloseFileOpen} />
{/if}

<CommandPalette
  open={paletteOpen}
  onClose={onClosePalette}
  {editor}
  {annotations}
  {onFocusAnnotation}
  actionDetails={claudeControls.paletteDetails} outlinePinned={consoleTheme}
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
  onToggle={onToggleActivity}
  onDismiss={notifications.dismissActivity}
  onClear={notifications.clearActivity}
  onAction={(item) => {
    const action = resolveActivityAction(item);
    if (!action) return;
    if (action.kind === "view-backups") return docModals.openVersionHistory(action.documentId);
    if (action.kind === "review-setup") return claudeControls.connectAi();
    // The failed doc may have been closed since the error fired; triggerSave
    // would silently skip a closed doc, so tell the user to reopen instead.
    if (yjsSync.tabs.some((t) => t.id === action.documentId)) {
      // `announceBusy`: this is a BUTTON. A save already in flight would
      // otherwise leave the click with no effect and no message, which is
      // exactly what a broken retry looks like.
      void triggerSave(action.documentId, { announceBusy: true });
    } else {
      notifications.push(reopenNotice("retry-unavailable", action.documentId));
    }
  }}
/>
