/**
 * Source pins for the dialogs App.svelte mounts through one child,
 * `shell/AppDialogs.svelte` (tech-debt step D3.9).
 *
 * The child is markup only, and most of its props share a type: every close
 * is `() => void`, the three document modals each take a document id and
 * `docModals.close`, and the toast and tray lists have the same shape. A prop
 * given its neighbour's value typechecks and mounts. `app-mount.svelte.test.ts`
 * drives the five open flags through the real window; these pins hold the
 * rest, in two halves: what App hands the child, and what the child hands
 * each dialog, every mount compared whole.
 */
import { describe, expect, it } from "vitest";
import { readAppSource, readDialogsSource } from "../helpers/app-source";

const APP = readAppSource();
const DIALOGS = readDialogsSource();
const MARKUP = DIALOGS.slice(DIALOGS.indexOf("</script>"));

/** One self-closing mount, from its tag to the first `/>` at the tag's own
 * indent, with runs of whitespace collapsed. The tag must appear once. */
function mountOf(src: string, tag: string): string {
  expect(src.match(new RegExp(`<${tag}\\b`, "g")), tag).toHaveLength(1);
  const from = src.indexOf(`<${tag}`);
  const indent = src.slice(src.lastIndexOf("\n", from) + 1, from);
  const oneLine = src.indexOf("/>", from);
  const ownLine = src.indexOf(`\n${indent}/>`, from);
  const lineEnd = src.indexOf("\n", from);
  // A mount written on one line closes before its line ends.
  const to = oneLine < lineEnd ? oneLine : ownLine + indent.length + 1;
  expect(to, tag).toBeGreaterThan(from);
  return src
    .slice(from, to + 2)
    .replace(/\s+/g, " ")
    .trim();
}

describe("App hands the dialogs their flags, closes and stores", () => {
  it("mounts AppDialogs once, with every prop", () => {
    expect(mountOf(APP, "AppDialogs")).toBe(
      [
        "<AppDialogs",
        "settingsOpen={settingsModalOpen}",
        "onCloseSettings={() => (settingsModalOpen = false)}",
        "settingsFocusEl={consoleTheme && settingsOpener ? settingsOpener : settingsBtnEl}",
        "helpOpen={showHelp}",
        "onCloseHelp={() => (showHelp = false)}",
        "{fileOpenDialogOpen}",
        "onCloseFileOpen={() => (fileOpenDialogOpen = false)}",
        "{paletteOpen}",
        "onClosePalette={() => (paletteOpen = false)}",
        "{activityOpen}",
        "onToggleActivity={() => (activityOpen = !activityOpen)}",
        "{settingsState}",
        "{settingsTarget}",
        "{yjsSync}",
        "{notifications}",
        "{docModals}",
        "{wizardLifecycle}",
        "{aiReadiness}",
        "{claudeControls}",
        "aiOff={licenseStore.ui.aiOff}",
        "{effectiveShortcutLabels}",
        "{editor}",
        "annotations={visibleAnnotations}",
        "{consoleTheme}",
        "{openSection}",
        "onReplayTutorial={tutorial.restartTutorial}",
        "onFocusAnnotation={(id) => railContent.setActiveAnnotationId(id)}",
        "onContextMenuClosed={railFloat.menuClosed}",
        "/>",
      ].join(" "),
    );
  });

  it("no longer mounts any of the dialogs itself", () => {
    for (const tag of [
      "SettingsModal",
      "ThemedContextMenu",
      "HelpModal",
      "CompareModal",
      "CommentsExportModal",
      "VersionHistoryModal",
      "IntegrationWizardModal",
      "FirstRunModelPickerModal",
      "FileOpenDialog",
      "CommandPalette",
      "ToastContainer",
      "ActivityTray",
    ]) {
      expect(APP, tag).not.toContain(`<${tag}`);
      expect(MARKUP.match(new RegExp(`<${tag}\\b`, "g")), tag).toHaveLength(1);
    }
  });
});

describe("AppDialogs hands each dialog its own values", () => {
  it("holds no state and runs no effect, and never copies a store's members", () => {
    expect(DIALOGS).not.toMatch(/\$state\b|\$derived\b|\$effect\b|\$bindable\b/);
    for (const store of [
      "settingsState",
      "settingsTarget",
      "yjsSync",
      "notifications",
      "docModals",
      "wizardLifecycle",
      "aiReadiness",
      "claudeControls",
    ]) {
      expect(DIALOGS, store).not.toMatch(new RegExp(`\\}\\s*=\\s*${store}\\b`));
    }
  });

  it("mounts them in layer order", () => {
    const order = [...MARKUP.matchAll(/\n(?: {2})?<([A-Z]\w+)/g)].map((m) => m[1]);
    expect(order).toEqual([
      "SettingsModal",
      "ThemedContextMenu",
      "HelpModal",
      "CompareModal",
      "CommentsExportModal",
      "NoteChoiceModal",
      "PmdCopyModal",
      "VersionHistoryModal",
      "IntegrationWizardModal",
      "FirstRunModelPickerModal",
      "FileOpenDialog",
      "CommandPalette",
      "ToastContainer",
      "ActivityTray",
    ]);
  });

  it.each([
    [
      "ThemedContextMenu",
      "<ThemedContextMenu documentId={yjsSync.activeTabId} onClosed={onContextMenuClosed} />",
    ],
    ["HelpModal", "<HelpModal open={helpOpen} onClose={onCloseHelp} {effectiveShortcutLabels} />"],
    [
      "CompareModal",
      "<CompareModal documentId={docModals.compareDocId} fileName={docModals.fileName} tab={docModals.compareTab} activeDocumentId={yjsSync.activeTabId} onClose={docModals.close} />",
    ],
    [
      "CommentsExportModal",
      "<CommentsExportModal snapshot={docModals.commentsExport} {aiOff} openPaths={openPaths()} onClose={docModals.close} />",
    ],
    ["FileOpenDialog", "<FileOpenDialog onClose={onCloseFileOpen} />"],
    [
      "CommandPalette",
      "<CommandPalette open={paletteOpen} onClose={onClosePalette} {editor} {annotations} {onFocusAnnotation} actionDetails={claudeControls.paletteDetails} outlinePinned={consoleTheme} />",
    ],
    [
      "ToastContainer",
      "<ToastContainer toasts={notifications.toasts} announced={notifications.announced} onDismiss={notifications.dismiss} />",
    ],
  ])("%s", (tag, mount) => {
    expect(mountOf(MARKUP, tag)).toBe(mount);
  });

  it("the .pmd copy gets its original's path and every open one's, and says what stays unsaved", () => {
    expect(DIALOGS).toContain("const openPaths = () => yjsSync.tabs.map((t) => t.filePath);");
    expect(DIALOGS.replace(/\s+/g, " ")).toContain(
      "isScratchpadPath(original) && openPaths().includes(original) ?",
    );
    const mount = mountOf(MARKUP, "PmdCopyModal");
    for (const prop of [
      "filePath={tab.filePath}",
      "openPaths={openPaths()}",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the source's own template text
      "${stillUnsaved(original)}",
    ]) {
      expect(mount).toContain(prop);
    }
  });

  it("the only blocks are the note choice's, the .pmd copy's, the wizard's, the model window's and the file-open dialog's", () => {
    expect(MARKUP.match(/\{[#:/][^}]*\}/g)).toEqual([
      "{#if docModals.noteChoice}",
      "{/if}",
      "{#if docModals.pmdCopyTab}",
      "{/if}",
      "{#if wizardLifecycle.show}",
      "{/if}",
      "{#if wizardLifecycle.modelPickerOpen}",
      "{/if}",
      "{#if fileOpenDialogOpen}",
      "{/if}",
    ]);
    expect(MARKUP.replace(/\s+/g, " ")).toContain(
      "{#if fileOpenDialogOpen} <FileOpenDialog onClose={onCloseFileOpen} /> {/if}",
    );
  });

  it("Settings gets App's flag, close, focus target, deep link and a notice sink", () => {
    expect(mountOf(MARKUP, "SettingsModal")).toBe(
      [
        "<SettingsModal",
        "open={settingsOpen}",
        "onClose={onCloseSettings}",
        "settings={settingsState.settings}",
        "onUpdate={settingsState.updateSettings}",
        "returnFocusEl={settingsFocusEl}",
        "triggerEl={settingsFocusEl}",
        "connected={yjsSync.connected}",
        "reconnectAttempts={yjsSync.reconnectAttempts}",
        "initialTabId={settingsTarget.current?.page}",
        "initialSectionId={settingsTarget.current?.section}",
        "notify={(severity, message) =>",
        "notifications.push({",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the source's own template text
        "id: `settings-${Date.now()}`,",
        'type: "launcher",',
        "severity,",
        "message,",
        "timestamp: Date.now(),",
        "})}",
        "{onReplayTutorial}",
        "/>",
      ].join(" "),
    );
  });

  it("Version history reads its own document, and a restore re-reads the backups banner", () => {
    expect(mountOf(MARKUP, "VersionHistoryModal")).toBe(
      [
        "<VersionHistoryModal",
        "documentId={docModals.versionHistoryDocId}",
        "fileName={docModals.fileName}",
        "canCompare={docModals.canCompare}",
        "onClose={docModals.close}",
        "onRestored={(editsKept, note, noticeId) => {",
        "bumpBackupsRevision();",
        "const docId = docModals.versionHistoryDocId;",
        "notifications.push({",
        "id: noticeId ?? generateNotificationId(),",
        'type: "file-reloaded",',
        'severity: "info",',
        "message:",
        '(editsKept ? "Restored. Your unsaved edits were kept as a backup in Version history."',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the source's own template text
        ': "Restored.") + (note ? ` ${note}` : ""),',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the source's own template text
        "...(docId ? { documentId: docId, dedupKey: `restore-backup:${docId}` } : {}),",
        "timestamp: Date.now(),",
        "});",
        "}}",
        "/>",
      ].join(" "),
    );
  });

  it("the tray reads the activity list, and its row action does one of three things", () => {
    expect(mountOf(MARKUP, "ActivityTray")).toBe(
      [
        "<ActivityTray",
        "items={notifications.activity}",
        "open={activityOpen}",
        "reduceMotion={settingsState.settings.reduceMotion}",
        "onToggle={onToggleActivity}",
        "onDismiss={notifications.dismissActivity}",
        "onClear={notifications.clearActivity}",
        "onAction={(item) => {",
        "const action = resolveActivityAction(item);",
        "if (!action) return;",
        'if (action.kind === "view-backups") return docModals.openVersionHistory(action.documentId);',
        'if (action.kind === "review-setup") return claudeControls.connectAi();',
        "if (yjsSync.tabs.some((t) => t.id === action.documentId)) {",
        "void triggerSave(action.documentId, { announceBusy: true });",
        "} else {",
        'notifications.push(reopenNotice("retry-unavailable", action.documentId));',
        "}",
        "}}",
        "/>",
      ].join(" "),
    );
  });
});
