import type { Editor as TiptapEditor } from "@tiptap/core";
import { untrack } from "svelte";
import type { Annotation, TandemNotification } from "../../shared/types";
import { createScratchpad } from "../actions/builtin.svelte.js";
import type { buildOverrides } from "../actions/shortcut-conflicts.js";
import { getFindState } from "../editor/extensions/find-replace.js";
import type { createRailContentModel } from "../layout/rail-content.svelte";
import type { useAnnotationReview } from "../panels/useAnnotationReview.svelte";
import { isRenamable } from "../types.js";
import * as pmdView from "../utils/pmd-pages-mode.svelte.js";
import {
  nextAnnotationId,
  prevAnnotationId,
  sortAnnotationsByPosition,
} from "./useAnnotationOrder.js";
import { matchShortcut, type ShortcutContext, type ShortcutId } from "./useAppShortcuts.js";
import type { createDocumentWorkspace } from "./useDocumentWorkspace.svelte";
import { shouldDispatchFindNav } from "./useFindShortcuts.js";
import {
  pickTabByDigit,
  shouldIgnoreSaveAsShortcut,
  shouldIgnoreShortcut,
} from "./useTabKeyboardShortcuts.js";
import type { TandemModeBroadcastState } from "./useTandemModeBroadcast.svelte";
import type { TandemSettings } from "./useTandemSettings.js";
import type { createYjsSync } from "./yjsSync.svelte";

/**
 * What the app-level shortcuts need from `App.svelte`.
 *
 * Three rules for whoever fills it in:
 *
 * - Anything reactive is a GETTER. The handlers run on a key press, long after
 *   this object is built, and a value passed here would be the value at mount.
 * - A controller that `App.svelte` declares BELOW the call (`workspace`,
 *   `review`) is a getter too: read by value there, a `const` that has not been
 *   reached yet throws.
 * - Controllers passed whole (`yjsSync`, `modeState`, `railContent`) are never
 *   destructured, here or in a handler: their members are getters over state.
 */
export interface AppShortcutDeps {
  editor: () => TiptapEditor | null;
  yjsSync: Pick<ReturnType<typeof createYjsSync>, "tabs" | "activeTabId" | "setActiveTabId">;
  modeState: TandemModeBroadcastState;
  railContent: Pick<
    ReturnType<typeof createRailContentModel>,
    "activeOrFirstPending" | "activeAnnotationId" | "setActiveAnnotationId"
  >;
  workspace: () => Pick<
    ReturnType<typeof createDocumentWorkspace>,
    | "sourceCommandsForEvent"
    | "saveDocumentTarget"
    | "requestToggleSourceView"
    | "closeTabAndRecord"
    | "reopenClosedTab"
  >;
  review: () => Pick<
    ReturnType<typeof useAnnotationReview>,
    "handleAccept" | "handleDismiss" | "scrollToAnnotation"
  >;
  settings: () => Pick<TandemSettings, "selectionToolbar" | "showAuthorship">;
  visibleAnnotations: () => Annotation[];
  shortcutOverrides: () => ReturnType<typeof buildOverrides>;
  /** The active tab's id when it is a .pmd file, else null. */
  pmdRailId: () => string | null;
  leftRailVisible: () => boolean;
  notify: (notification: TandemNotification) => void;
  /** Is this surface open right now? Each is read at key-press time. */
  open: {
    help: () => boolean;
    slashMenu: () => boolean;
    findBar: () => boolean;
    palette: () => boolean;
    settings: () => boolean;
    wizard: () => boolean;
    fileDialog: () => boolean;
    modelPicker: () => boolean;
    docModal: () => boolean;
  };
  /** What a shortcut asks the app to do. The state each one changes stays in
   *  `App.svelte`; `openFindBar` sets the scope before it opens the bar. */
  intents: {
    toggleHelp: () => void;
    openFindBar: (scope: "doc" | "tabs") => void;
    focusOutline: () => void;
    focusCommentComposer: () => void;
    openNewTabMenu: () => void;
    startRenameTab: () => void;
    focusChat: () => void;
    openSettings: () => void;
    togglePalette: () => void;
    requestOpenFile: () => Promise<void> | void;
    setAuthorshipVisible: (visible: boolean) => void;
    toggleFormattingBar: () => void;
    toggleLeftPanel: () => void;
    toggleRightPanel: () => void;
  };
}

type ShortcutHandler = (e: KeyboardEvent, ctx: ShortcutContext | undefined) => void;

/**
 * Builds the table of what each app-level shortcut does and adds the window
 * `keydown` listener that runs it. Call once, during `App.svelte`'s init, at the
 * point where the listener's effect belongs in creation order.
 */
export function createAppShortcutDispatch(deps: AppShortcutDeps): void {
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
  const dispatch: Partial<Record<ShortcutId, ShortcutHandler>> = {
    "toggle-help": (e) => {
      // INPUT/TEXTAREA/contenteditable guard: "?" and Ctrl+/ both fall through
      // in form fields so the keystroke remains usable as input.
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) {
        return;
      }
      // #1123 (RW-2): Help does not open over the first-run local-model window.
      if (deps.open.modelPicker()) return;
      e.preventDefault();
      deps.intents.toggleHelp();
    },
    "select-all": (e) => {
      // Skip when focus is in a real form field or anywhere inside ProseMirror —
      // the editor's own select-all should win in both cases.
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
      if (active?.closest?.(".ProseMirror")) return;
      e.preventDefault();
      deps.editor()?.commands.selectAll(); // selection-ok: user command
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
      const sourceCommands = deps.workspace().sourceCommandsForEvent(e);
      if (sourceCommands) {
        void sourceCommands.save("save");
        return;
      }
      void deps.workspace().saveDocumentTarget(deps.yjsSync.activeTabId, "save");
    },
    "save-as": (e) => {
      // Don't hijack Ctrl+Shift+S while typing in a chat / annotation input.
      const sourceCommands = deps.workspace().sourceCommandsForEvent(e);
      if (sourceCommands) {
        e.preventDefault();
        void sourceCommands.save("save-as");
        return;
      }
      if (shouldIgnoreSaveAsShortcut(e)) return;
      e.preventDefault();
      void deps.workspace().saveDocumentTarget(deps.yjsSync.activeTabId, "save-as");
    },
    "focus-chat": (e) => {
      if (shouldIgnoreShortcut(e)) return;
      e.preventDefault();
      deps.intents.focusChat();
    },
    "toggle-source-view": (e) => {
      const sourceCommands = deps.workspace().sourceCommandsForEvent(e);
      if (sourceCommands) {
        e.preventDefault();
        void sourceCommands.exit();
        return;
      }
      if (shouldIgnoreShortcut(e)) return;
      e.preventDefault();
      void deps.workspace().requestToggleSourceView();
    },
    settings: (e) => {
      e.preventDefault();
      deps.intents.openSettings();
    },
    "toggle-palette": (e) => {
      e.preventDefault();
      deps.intents.togglePalette();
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
      const id = deps.yjsSync.activeTabId;
      if (id) void deps.workspace().closeTabAndRecord(id);
    },
    "open-file": (e) => {
      if (shouldIgnoreShortcut(e)) return;
      e.preventDefault();
      void deps.intents.requestOpenFile();
    },
    "pick-tab": (e, ctx) => {
      if (shouldIgnoreShortcut(e)) return;
      const digit = ctx?.tabIndex;
      if (digit === undefined) return;
      const nextId = pickTabByDigit(deps.yjsSync.tabs, digit);
      if (nextId) {
        e.preventDefault();
        deps.yjsSync.setActiveTabId(nextId);
      }
    },
    "toggle-mode": (e) => {
      if (shouldIgnoreShortcut(e)) return;
      e.preventDefault();
      deps.modeState.setTandemMode(deps.modeState.tandemMode === "solo" ? "tandem" : "solo");
    },
    "reopen-closed-tab": (e) => {
      if (shouldIgnoreShortcut(e)) return;
      e.preventDefault();
      void deps.workspace().reopenClosedTab();
    },
    "new-tab-menu": (e) => {
      // shouldIgnoreShortcut suppresses only INPUT/TEXTAREA + IME — not
      // contenteditable — so Ctrl+T still fires with the cursor in the editor,
      // the dominant "open a new tab while working" case. DocumentTabs owns the
      // menu state; toggle it via the trigger counter.
      if (shouldIgnoreShortcut(e)) return;
      e.preventDefault();
      deps.intents.openNewTabMenu();
    },
    find: (e, ctx) => {
      // Intentionally NOT gated on shouldIgnoreShortcut — Ctrl+F should always
      // claim find behavior to prevent the browser's native find-in-page from firing.
      e.preventDefault();
      if (ctx?.shift) {
        deps.intents.openFindBar("tabs");
        return;
      }
      const pmdRailId = deps.pmdRailId();
      const leftVisible = deps.leftRailVisible();
      if (pmdRailId) pmdView.showPmdForFind(pmdRailId, leftVisible);
      if (leftVisible) deps.intents.focusOutline();
      else {
        deps.intents.openFindBar("doc");
      }
    },
    "find-nav": (e, ctx) => {
      if (shouldIgnoreShortcut(e)) return;
      e.preventDefault();
      const ed = deps.editor();
      const findState = ed ? getFindState(ed.state) : undefined;
      if (ed && shouldDispatchFindNav(findState)) {
        if (ctx?.shift) ed.commands.findPrev();
        else ed.commands.findNext();
      } else {
        deps.intents.openFindBar("doc");
      }
    },
    "annotation-accept-or-dismiss": (e, ctx) => {
      // The editor claims Mod-Enter (HardBreak; exitCode in a code block; the .txt
      // split in PlaintextBreaks) and preventDefault()s it. Without this, one
      // keystroke inserts a break AND accepts the annotation (#1777 item 1).
      // Deliberately per-branch, not blanket: a top-level guard would also kill
      // Select all whenever the caret is in the editor.
      // `editor-shortcut-overlap.test.ts` lists every chord both sides claim.
      if (e.defaultPrevented) return;
      if (shouldIgnoreShortcut(e)) return;
      e.preventDefault();
      const cur = deps.railContent.activeOrFirstPending();
      if (cur && cur.author !== "user") {
        if (ctx?.shift) deps.review().handleDismiss(cur.id);
        else deps.review().handleAccept(cur.id);
      }
    },
    "comment-on-selection": (e) => {
      // Intentionally NOT gated on shouldIgnoreShortcut: contenteditable focus
      // is the common case (user has selected text in the editor).
      e.preventDefault();
      const ed = deps.editor();
      const hasSelection = !!ed && ed.state.selection.from !== ed.state.selection.to;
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
        deps.open.slashMenu() ||
        deps.open.findBar() ||
        deps.open.palette() ||
        deps.open.settings() ||
        deps.open.help() ||
        deps.open.wizard() ||
        deps.open.fileDialog();
      if (popupSuppressed) {
        // Palette/find UI is the active context; user understands why.
        return;
      }
      // #1123 (RW-2): nor behind the first-run local-model window's scrim. Its
      // own line, so the exact pin on the set above stays as it is.
      if (deps.open.modelPicker()) return;
      // Nor behind a document's window (Version history, Compare, Export).
      if (deps.open.docModal()) return;
      if (!hasSelection) {
        deps.notify({
          id: `comment-shortcut-no-selection-${Date.now()}`,
          type: "general-error",
          severity: "info",
          message: "Select text to comment",
          dedupKey: "comment-shortcut-no-selection",
          timestamp: Date.now(),
        });
        return;
      }
      if (!deps.settings().selectionToolbar) {
        deps.notify({
          id: `comment-shortcut-toolbar-off-${Date.now()}`,
          type: "general-error",
          severity: "info",
          message:
            "Commenting by keyboard needs Settings → Editor → Show toolbar when I select text",
          dedupKey: "comment-shortcut-toolbar-off",
          timestamp: Date.now(),
        });
        return;
      }
      deps.intents.focusCommentComposer();
    },
    "toggle-authorship": (e) => {
      // Works even when focus is in a form input (global UI preference).
      e.preventDefault();
      deps.intents.setAuthorshipVisible(!deps.settings().showAuthorship);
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
      deps.intents.toggleFormattingBar();
    },
    "toggle-left-panel": (e) => {
      if (shouldIgnoreShortcut(e)) return;
      e.preventDefault();
      deps.intents.toggleLeftPanel();
    },
    "toggle-right-panel": (e) => {
      if (shouldIgnoreShortcut(e)) return;
      e.preventDefault();
      deps.intents.toggleRightPanel();
    },
    "annotation-next": (e) => {
      if (shouldIgnoreShortcut(e)) return;
      e.preventDefault();
      const sorted = sortAnnotationsByPosition(deps.visibleAnnotations());
      const nextId = nextAnnotationId(sorted, deps.railContent.activeAnnotationId);
      if (nextId) {
        deps.railContent.setActiveAnnotationId(nextId);
        const ann = sorted.find((a) => a.id === nextId);
        if (ann) deps.review().scrollToAnnotation(ann);
      }
    },
    "annotation-prev": (e) => {
      if (shouldIgnoreShortcut(e)) return;
      e.preventDefault();
      const sorted = sortAnnotationsByPosition(deps.visibleAnnotations());
      const prevId = prevAnnotationId(sorted, deps.railContent.activeAnnotationId);
      if (prevId) {
        deps.railContent.setActiveAnnotationId(prevId);
        const ann = sorted.find((a) => a.id === prevId);
        if (ann) deps.review().scrollToAnnotation(ann);
      }
    },
    "select-block": (e) => {
      if (shouldIgnoreShortcut(e)) return;
      e.preventDefault();
      deps.editor()?.chain().focus().selectParentNode().run(); // selection-ok: user command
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
        const tab = deps.yjsSync.tabs.find((t) => t.id === deps.yjsSync.activeTabId);
        if (tab && isRenamable(tab)) {
          e.preventDefault();
          deps.intents.startRenameTab();
        }
        return;
      }
      // Read overrides at call time (not as an effect dep) so the listener is
      // registered exactly once and never churns / captures a stale map.
      const match = matchShortcut(
        e,
        untrack(() => deps.shortcutOverrides()),
      );
      if (!match) return;
      dispatch[match.id]?.(e, match.context);
    }
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  });
}
