<script lang="ts">
import { HocuspocusProvider } from "@hocuspocus/provider";
import { Editor as TiptapEditor } from "@tiptap/core";
import CollaborationCursor from "@tiptap/extension-collaboration-cursor";
import Typography from "@tiptap/extension-typography";
import { untrack } from "svelte";
import * as Y from "yjs";
import {
  Y_MAP_DOCUMENT_META,
  Y_MAP_EXTERNAL_CONFLICT,
  Y_MAP_SAVED_AT_VERSION,
} from "../../shared/constants";
import type { PublishedOwnerFields } from "../../shared/ownership-published";
import { isPlaintextFormat } from "../../shared/plaintext-format";
import type { TandemNotification } from "../../shared/types.js";
import { licenseStore } from "../hooks/useLicense.svelte";
import { createTandemSettings } from "../hooks/useTandemSettings.svelte";
import { readStoredName, subscribeToUserName } from "../hooks/useUserName";
import { keyColumnReserve } from "../shell/key-column.js";
import { attributeActivity } from "../status/attributed-activity";
import { PmdAssetStore } from "../utils/pmd-assets";
import { fetchPmdView } from "../utils/pmd-view";
import { openServerPath } from "../utils/server-paths";
import { installContextMenu } from "./context-menu/install";
// Schema-defining extensions (nodes + marks + static plugins) live in one shared
// module so the editor and tests register the same schema — see editor-extensions.ts.
import { buildSchemaExtensions } from "./editor-extensions";
import { makeEditorProps, PASTE_RULES } from "./editor-props";
import { AnnotationExtension, annotationPluginKey } from "./extensions/annotation";
import { AnnotationAutoDismiss } from "./extensions/annotation-auto-dismiss";
import { AnnotationPingExtension } from "./extensions/annotationPing";
import { AuthorshipExtension } from "./extensions/authorship";
import { AwarenessExtension, awarenessPluginKey } from "./extensions/awareness";
import { CalloutViewExtension } from "./extensions/callout-view";
import { editorCollaboration } from "./extensions/collaboration";
import { DirectEditMarksExtension } from "./extensions/direct-edit-marks";
import { FindReplaceExtension } from "./extensions/find-replace";
import { FirstSyncGuardExtension } from "./extensions/first-sync-guard";
import { FrontmatterGuardExtension } from "./extensions/frontmatter-guard";
import { FrontmatterViewExtension } from "./extensions/frontmatter-view";
import { HeadingCollapseExtension, moveCollapsed } from "./extensions/heading-collapse";
import { HighlightViewExtension } from "./extensions/highlight-view";
import { MathInputExtension } from "./extensions/math-input";
import { MathViewExtension } from "./extensions/math-view";
import { MermaidViewExtension } from "./extensions/mermaid-view";
import { PictureViewExtension } from "./extensions/picture-view";
import { PlaintextBreaksExtension } from "./extensions/plaintext-breaks";
import { PmdMarksExtension } from "./extensions/pmd-marks";
import { PmdPairsExtension } from "./extensions/pmd-pairs";
import {
  EMPTY_VIEW_DATA,
  NO_IMAGES,
  PmdViewExtension,
  type PmdViewMeta,
  pmdViewKey,
} from "./extensions/pmd-view";
import { RevealFlashExtension } from "./extensions/reveal-flash";
import { SelectionDecorationExtension } from "./extensions/selection-decoration";
import { SizeGuardExtension } from "./extensions/size-guard";
import { SoftWrapExtension } from "./extensions/soft-wrap";
import { UpdateFreezeExtension } from "./extensions/update-freeze";
import { WikilinkViewExtension, wikilinkClicked } from "./extensions/wikilink-view";
import { handFocusToEditor, takeHandedFocus } from "./focus-handover";
import { recheckPictures } from "./pictures/note-pictures";
import PropertiesPanel from "./properties/PropertiesPanel.svelte";
import { readSelectionNow, redrawPlugin } from "./read-selection-now";
import { SlashCommandExtension } from "./slash-menu";
import { focusStart, restoreHeldCaret, setLiveEditor, startsAtTop } from "./swap-caret";
import { undoHistoryOf } from "./text-undo-manager";
import { applyLink, getInitialLinkHref } from "./toolbar/handlers";
import { canClearRange, highlightRange } from "./toolbar/highlight-range";
import type { RemoveHighlights } from "./toolbar/highlight-toggle";
import LinkEditor from "./toolbar/LinkEditor.svelte";
import { interceptAnchorGesture } from "./utils/anchor-intercept";
// resolveRelativeLink + INTERNAL_LINK_EXTS hoisted to ./utils/relative-link.ts:
// module-private here, it had zero test coverage, and its fail-closed traversal
// guards are exactly the kind of thing that has to be tested.
import {
  linkRefusalMessage,
  resolveRelativeLink,
  SECURITY_REJECT_REASONS,
} from "./utils/relative-link";
import { isSafeExternalHref } from "./utils/url-safety";
import "./tiptap-base.css";
import "./editor.css";

// SAFE_EXTERNAL_PREFIXES + isSafeExternalHref hoisted to ./utils/url-safety.ts
// so the click-time anchor intercept and the paste-time link sanitizer share
// one allowlist (any drift would silently widen the XSS trust surface).

interface Props {
  ydoc: Y.Doc;
  provider: HocuspocusProvider;
  readOnly: boolean;
  /** Absolute path of the currently open file — used to resolve relative links. */
  currentFilePath?: string | null;
  /** Active document's file format (e.g. "pmd", "md"). Drives the paged white-sheet layout for .pmd. */
  format?: string | null;
  activeAnnotationId?: string | null;
  onEditorReady?: (editor: TiptapEditor | null) => void;
  onAnnotationClick?: (annotationId: string) => void;
  /** Clicking editor text that is NOT an annotation clears the active selection. */
  onClearAnnotation?: () => void;
  onSlashCommandMenuChange?: (open: boolean) => void;
  /** Intent-only callbacks used by the desktop native editor menu. */
  onFocusChat?: () => void;
  onComposeAnnotation?: (kind: "comment" | "note") => void;
  /**
   * Surface a link-open failure to the user. Threaded as a prop rather than
   * calling `createNotifications()` here: that factory is NOT a singleton (it
   * opens a fresh `EventSource` per call), so a second instantiation would
   * duplicate the SSE subscription and the tray.
   */
  onNotify?: (n: TandemNotification) => void;
  /** A `[[link]]` was followed, in this document. */
  onFollowNote?: (documentId: string, target: string) => void;
  /** The tab's highlight remover, as both toolbars take it (null with no tab). */
  removeHighlights?: RemoveHighlights | null;
  /** #2167: the document's published owner fields; Claude's focus marker shows only from its holder. */
  claudeFocusOwner?: PublishedOwnerFields;
}

const {
  ydoc: ydocProp,
  provider: providerProp,
  readOnly,
  currentFilePath,
  format: formatProp,
  activeAnnotationId,
  onEditorReady,
  onAnnotationClick,
  onClearAnnotation,
  onSlashCommandMenuChange,
  onFocusChat,
  onComposeAnnotation,
  onNotify,
  onFollowNote,
  removeHighlights = null,
  claudeFocusOwner,
}: Props = $props();

// The tab object is replaced whenever its name, path or read-only state changes
// (Save As, a rename, "Make editable"), and reading a prop reads through it, so
// an effect that read the props would run again for the same Y.Doc: the editor
// was rebuilt, with the caret at the top and no Undo. A `$derived` that comes
// out the same wakes nobody.
const ydoc = $derived(ydocProp);
const provider = $derived(providerProp);
const format = $derived(formatProp);
/** For what the editor keeps: the format now, without rebuilding the editor when it changes. */
const liveFormat = () => untrack(() => formatProp ?? undefined);

let editor = $state<TiptapEditor | null>(null);
let editorRoot: HTMLDivElement | null = null;
let showContextLinkEditor = $state(false);
let contextLinkHref = $state("");
let contextLinkPosition = $state("position: fixed; left: 16px; top: 16px;");

// Paged white-sheet-on-gray-canvas layout for .pmd files. Must be `$derived`
// (not `const`) so it updates when the active document changes — see
// feedback_svelte_const_vs_derived. CSS-driven: applies `.tandem-paged` to the
// editor root; styles live in editor.css. No DOM injection.
const isPaged = $derived(format === "pmd");

// Singleton settings store (safe by design — see createTandemSettings'
// doc-comment; StatusBar.svelte is the existing precedent for reaching it
// straight from a leaf component instead of threading a prop through
// App.svelte).
const settingsState = createTandemSettings();

// `settings` is wholesale-reassigned on every settings write (any field, not
// just these two), so reading `settingsState.settings.smartTypography` /
// `.spellcheck` directly inside an `$effect` would track the whole object
// and rebuild/re-apply on every unrelated settings change. These `$derived`
// memos narrow tracking to just the one boolean each — load-bearing, not
// stylistic.
const smartTypography = $derived(settingsState.settings.smartTypography);
const spellcheckOn = $derived(settingsState.settings.spellcheck);

// -------------------------------------------------------------------------
// Editor lifecycle: re-create when (ydoc, provider) identity changes.
//
// Pattern matches CLAUDE.md gotcha "Y.XmlText must be attached before
// populating": Tiptap creates its own Y.XmlFragment binding via the
// Collaboration extension on the supplied ydoc. We must destroy any prior
// editor BEFORE creating the new one (avoid duplicate event subscriptions
// and torn observers). Cleanup runs before the effect re-runs.
// -------------------------------------------------------------------------
$effect(() => {
  // Track identity of ydoc + provider so this effect re-runs on swap.
  void ydoc;
  void provider;
  // Also track `smartTypography` (via the narrow $derived memo above, not
  // raw `settingsState.settings`) so toggling the setting tears down and
  // rebuilds the editor — the only way to add/remove an extension from
  // Tiptap's ExtensionManager. Same lifecycle cost as a tab switch; cheap
  // and infrequent (a Settings-modal checkbox flip, not a hot path).
  const smartTypographyOn = smartTypography;

  if (!editorRoot) return;

  const atTop = untrack(() => !readOnly) && startsAtTop(provider.configuration.name);
  const next = new TiptapEditor({
    element: editorRoot,
    injectCSS: false, // blocked in the desktop app; see tiptap-base.css
    extensions: [
      // Schema-defining extensions (StarterKit, ListItemCheckbox, the
      // underline/superscript/subscript marks, Highlight, Link, Image,
      // Placeholder, Table family, MarkdownHtml, RawMarkdown). Fresh instances
      // per rebuild; shared with the editor tests. See editor-extensions.ts.
      // Runtime-param extensions are appended below — order preserved so
      // ListItemCheckbox stays after StarterKit's listItem:false and
      // HeadingCollapse stays after AnnotationExtension (#650).
      ...buildSchemaExtensions(),
      editorCollaboration(ydoc),
      FirstSyncGuardExtension.configure({ ydoc }),
      SizeGuardExtension.configure({ ydoc, onNotify: (n) => untrack(() => onNotify?.(n)) }),
      CollaborationCursor.configure({
        provider,
        user: {
          name: readStoredName(),
          color: "var(--tandem-warning)",
        },
      }),
      AnnotationExtension.configure({ ydoc }),
      // Dismisses an annotation whose whole text the user's own edit deleted,
      // and restores it on this tab's Ctrl+Z (annotation-auto-dismiss.ts).
      AnnotationAutoDismiss.configure({ ydoc }),
      // A4 (#798) gutter ping on annotation arrival — owns its own ephemeral
      // node-decoration set, independent of AnnotationExtension's perf-tuned
      // inline-decoration plugin (see annotationPing.ts).
      AnnotationPingExtension.configure({ ydoc }),
      // The transient tint a reveal (card click, next/prev, chat anchor) shows
      // instead of selecting the range — see reveal-range.ts.
      RevealFlashExtension,
      // The AI's direct edits that wait for the user (direct-edits/DirectEditsBar).
      DirectEditMarksExtension,
      // Registered AFTER AnnotationExtension so its chevron widgets render
      // above annotation decorations and its node-hide decorations win the
      // display: none vs annotation-class composition. Decoration ordering
      // matters here — see issue #650.
      HeadingCollapseExtension.configure({
        // Where it starts. A rename or Save As changes the path under this
        // editor, and the effect below that calls `moveCollapsed` follows it.
        filePath: untrack(() => currentFilePath ?? null),
      }),
      AuthorshipExtension.configure({ ydoc }),
      AwarenessExtension.configure({
        ydoc,
        // Untracked: the plugin's init runs inside this creation effect, and a
        // tracked read would rebuild the editor on every owner-field change.
        shows: (claude) => untrack(() => attributeActivity(claude, claudeFocusOwner).focus),
      }),
      SlashCommandExtension.configure({
        onOpenChange: untrack(() => onSlashCommandMenuChange),
        getFormat: liveFormat,
      }),
      FindReplaceExtension,
      SelectionDecorationExtension,
      // A4: opt-in smart typography (smart quotes/dashes/ellipsis as you
      // type). Default off; conditionally included based on the tracked
      // `smartTypographyOn` above — and that CONDITIONAL INCLUSION is why it
      // is assembled here rather than in buildSchemaExtensions(), which takes
      // no params and cannot see a setting. Adding no nodes or marks is not by
      // itself the test: TableColumnAlignExtension (#995) adds neither and does
      // live in that builder, deliberately, so the client tests exercise its
      // real registration.
      ...(smartTypographyOn ? [Typography] : []),
      // #1460: a plaintext document cannot store a newline inside a textblock,
      // so Shift+Enter has to split the block instead of inserting a hardBreak.
      //
      // `getFormat` reads the format at each use, where `filePath` above is only
      // the first one, and the difference is the point: Save-As promotes a document in place (same
      // docId, same ydoc, same provider), so this editor survives a `.md`
      // scratchpad becoming a `.txt` file. A captured format would stay "md" and
      // keep accepting hardBreaks into a document that is now plaintext.
      PlaintextBreaksExtension.configure({ getFormat: liveFormat }),
      // Marks a .pmd body cannot hold (underline, sup/sub, highlight):
      // the same live getter, for the same reason.
      PmdMarksExtension.configure({ getFormat: liveFormat }),
      PmdPairsExtension.configure({ getFormat: liveFormat }),
      // Nothing changes the text once an update is installing.
      UpdateFreezeExtension,
      // An edit at a note's front matter leaves it front matter, or removes it whole.
      FrontmatterGuardExtension.configure({ getFormat: liveFormat }),
      // Hides its source while the properties panel above the editor shows it as a list.
      FrontmatterViewExtension.configure({ getFormat: liveFormat }),
      // Draws a .pmd body's directives, ids and inline directives over their
      // source; decorations only, so nothing it does reaches the document.
      PmdViewExtension.configure({ getFormat: liveFormat }),
      // The same for a Markdown document's LaTeX formulas, and what typing one needs.
      MathViewExtension.configure({ getFormat: liveFormat }),
      MathInputExtension.configure({ getFormat: liveFormat }),
      // Its Mermaid diagrams, likewise.
      MermaidViewExtension.configure({ getFormat: liveFormat }),
      // The pictures it names, from the user's own folder.
      PictureViewExtension.configure({
        getFormat: liveFormat,
        documentId: provider.configuration.name,
      }),
      // Draws its [[links]], and follows any link at the caret with Alt+Enter.
      WikilinkViewExtension.configure({
        getFormat: liveFormat,
        onFollow: followNote,
        openHref: (href) => void openHref(href),
      }),
      // Draws its callouts and its ==marked== words.
      CalloutViewExtension.configure({ getFormat: liveFormat }),
      HighlightViewExtension.configure({ getFormat: liveFormat }),
      // Joins a Markdown file's hand-wrapped lines on screen; decorations only.
      SoftWrapExtension.configure({ getFormat: liveFormat }),
    ],
    enablePasteRules: PASTE_RULES,
    editorProps: makeEditorProps(
      untrack(() => spellcheckOn),
      liveFormat,
    ),
    editable: untrack(() => !readOnly),
    onCreate: ({ editor: created }) => {
      if (atTop) focusStart(created);
    },
  });
  restoreHeldCaret(provider.configuration.name, next.view);
  const offScreen = setLiveEditor(provider.configuration.name, next.view);

  editor = next;
  untrack(() => onEditorReady?.(next));

  // Native (Tauri) context menu — issue #923. Bound to THIS editor instance
  // (never the reactive `editor` $state) and torn down before destroy so a
  // doc-switch can't leak the global Tauri listener. No-op in browser mode.
  const teardownContextMenu = installContextMenu(next, {
    openHref: (href) => {
      void openHref(href);
    },
    focusChat: () => onFocusChat?.(),
    composeAnnotation: (kind) => onComposeAnnotation?.(kind),
    // #1521: a live read of the module singleton at gesture/action time.
    isAiDisabled: () => licenseStore.ui.aiOff,
    // Props are read when the item fires, never in this effect's body: a new
    // `removeHighlights` function (any tab rename) must not rebuild the editor.
    applyHighlight: (color) => {
      if (!removeHighlights) return;
      const { selection } = next.state;
      highlightRange(next, ydoc, selection, color, removeHighlights);
      // As the selection popup does (#768): the blue selection hides the color.
      next.commands.setTextSelection(selection.to); // selection-ok: collapsed caret
    },
    canRemoveHighlight: () => canClearRange(next, ydoc, next.state.selection),
    onPasteBlocked: () =>
      onNotify?.({
        id: `paste-blocked-${Date.now()}`,
        type: "general-error",
        severity: "warning",
        message:
          "Tandem wasn't allowed to read the clipboard. Press Ctrl+V (⌘V on a Mac) to paste; that works even if you chose Block.",
        dedupKey: "paste-blocked",
        timestamp: Date.now(),
      }),
    editLink: () => {
      // Re-read from the current PM selection; the href captured by the
      // right-click host remains private and is never round-tripped through Rust.
      if (!next.isEditable || !next.isActive("link")) return;
      contextLinkHref = getInitialLinkHref(next);
      try {
        const coords = next.view.coordsAtPos(next.state.selection.head);
        const left = Math.max(
          8,
          Math.min(coords.left, window.innerWidth - keyColumnReserve() - 264),
        );
        const top = Math.max(8, Math.min(coords.bottom + 6, window.innerHeight - 56));
        contextLinkPosition = `position: fixed; left: ${left}px; top: ${top}px;`;
      } catch {
        contextLinkPosition = "position: fixed; left: 16px; top: 16px;";
      }
      showContextLinkEditor = true;
    },
  });

  return () => {
    untrack(() => onEditorReady?.(null));
    teardownContextMenu();
    offScreen();
    next.destroy();
    if (editor === next) editor = null;
  };
});

// -- readOnly toggling without recreating the editor -----------------------
// Tiptap's `setEditable` synchronously emits an "update" event every call.
// FindReplaceBar's bumpTick listener writes `tick++` on every update, which
// re-flushes Svelte effects; a redundant readOnly re-delivery cascading
// through Tiptap update emits can trip Svelte's effect_update_depth_exceeded
// guard on doc open (observed when opening docs/roadmap.md). Guard with a
// last-value check so no-op re-runs short-circuit before reaching Tiptap.
// See: feedback_svelte_effect_depth_guard.
let _lastReadOnly: boolean | undefined;
$effect(() => {
  const ed = editor;
  if (!ed) return;
  const ro = readOnly;
  if (_lastReadOnly === ro) return;
  _lastReadOnly = ro;
  ed.setEditable(!ro);
});

// -- The same document under another name (Save As, a rename) or no longer
// read-only. Declared after the effects above: the editor exists and is editable.
let known: TiptapEditor | null = null;
$effect(() => {
  const ed = editor;
  const path = currentFilePath ?? null;
  const ro = readOnly;
  const same = ed === known;
  known = ed;
  if (!ed) return;
  if (!same) return handFocusToEditor(null); // It was for the editor before.
  untrack(() => {
    moveCollapsed(ed.view, path);
    recheckPictures(provider.configuration.name); // Found from the document's folder.
    if (ro || !takeHandedFocus(provider.configuration.name)) return;
    // Not from another control the user went to meanwhile.
    if (document.activeElement === document.body) ed.view.focus();
  });
});

$effect(() => {
  if (format) undoHistoryOf(ydoc).setPlainText(isPlaintextFormat(format));
});

// #2167: a change of holder can change whether Claude's focus marker shows,
// with no awareness write to rebuild it; rebuild it here.
$effect(() => {
  const ed = editor;
  void claudeFocusOwner;
  if (ed && !ed.isDestroyed) untrack(() => redrawPlugin(ed.view, awarenessPluginKey, true));
});

// -- .pmd: the file's style breaks, form values and images (pmd-render plan) -
// Fetched per document, again when the document has been matched to a new
// version of its file (another program's change, a save), and when the window
// comes back or takes focus. Cleared first
// so a tab switch never draws one file's breaks over another's body.
// The dispatches are untracked: a reactive value some plugin reads during
// them must not become this effect's dependency and blank the view.
let pmdLang = $state<string | undefined>(undefined);
$effect(() => {
  const ed = editor;
  // The Hocuspocus room name is the document id (registry.ts).
  const id = provider.configuration.name;
  const isPmd = format === "pmd";
  const meta = ydoc.getMap(Y_MAP_DOCUMENT_META);
  if (!ed || ed.isDestroyed) return;
  const send = (meta: PmdViewMeta) =>
    untrack(() => {
      if (!ed.isDestroyed) redrawPlugin(ed.view, pmdViewKey, meta);
    });
  send({ data: EMPTY_VIEW_DATA, images: NO_IMAGES });
  pmdLang = undefined;
  if (!id || !isPmd) return;
  let cancelled = false;
  // One image store per document view: its blob URLs are revoked when the
  // manifest drops an image and when this effect is torn down.
  const images = new PmdAssetStore(id, (lookup) => send({ images: lookup }));
  // A slow first fetch must not draw over the view a later one already sent.
  let asked = 0;
  let drawn = 0;
  // An unchanged reply keeps the installed object, so the breaks and their
  // per-block matches (cached by its identity) are not worked out again.
  let lastJson = "";
  const load = () => {
    const ticket = ++asked;
    void fetchPmdView(id).then((data) => {
      if (cancelled || ticket < drawn || !data) return;
      drawn = ticket;
      // Every reply, changed or not: it also drops images that failed, to try again.
      images.setManifest(data.assets);
      const json = JSON.stringify(data);
      if (json === lastJson) return;
      lastJson = json;
      send({ data, images: images.lookup() });
      pmdLang = data.lang;
    });
  };
  load();
  const onVisible = () => {
    if (document.visibilityState === "visible") load();
  };
  // None of this is in the Y.Doc, so a change to the form alone moves only the stamp, or
  // raises the question about the file when there are unsaved edits.
  const onMeta = ({ keysChanged }: Y.YMapEvent<unknown>) => {
    if (keysChanged.has(Y_MAP_SAVED_AT_VERSION) || keysChanged.has(Y_MAP_EXTERNAL_CONFLICT)) load();
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", load);
  meta.observe(onMeta);
  return () => {
    cancelled = true;
    meta.unobserve(onMeta);
    images.destroy();
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", load);
  };
});

// -- A5: spellcheck toggling without recreating the editor ------------------
// `setOptions({ editorProps })` replaces `editorProps` wholesale (not a
// shallow merge), so `makeEditorProps` always rebuilds the full object
// (attributes + clipboardTextParser + clipboardTextSerializer + handlePaste),
// not just the spellcheck bit. No last-value guard needed here (unlike `_lastReadOnly` above):
// `spellcheckOn` is a memoized `$derived` of a primitive, so this effect only
// re-fires on a real toggle — or on editor recreation, where the one
// same-value `setOptions` call is harmless (the new editor was already
// constructed with the current value).
$effect(() => {
  const ed = editor;
  if (!ed) return;
  // The format getter has to be re-supplied here too. `setOptions` replaces
  // `editorProps` wholesale, so omitting it would silently drop the #1460 paste
  // guard the moment anyone toggles spellcheck — the guard would be present,
  // correct, and unreachable. Passing a getter rather than a value keeps this
  // effect from gaining `format` as a dependency: the closure is built here but
  // only read later, inside a paste handler.
  ed.setOptions({ editorProps: makeEditorProps(spellcheckOn, liveFormat) });
});

// -- Keep CollaborationCursor name synced with stored display name --------
$effect(() => {
  const ed = editor;
  if (!ed) return;
  return subscribeToUserName((name) => ed.commands.updateUser({ name }));
});

// -- Active annotation tint (#798 A6a, #1963) ------------------------------
// The focused annotation's tint is part of the annotation DECORATION, not a
// class written onto the span it produced. It has to be: ProseMirror's
// DOMObserver treats an attribute it did not write as damage, marks the node
// dirty and re-renders it from the DecorationSet — measured at ~1ms after a
// `classList.add`, and a repair dispatches no transaction, so no
// transaction-keyed re-apply can win that race. The plugin holds the active id
// and every rebuild (remote sync, type toggle, recovery) re-derives the tint.
//
// `untrack` around the dispatch, matching `App.svelte`'s decoration-visibility
// effect: `view.dispatch` runs subscribers synchronously and this effect must
// not take a dependency on whatever they read.
$effect(() => {
  const ed = editor;
  const id = activeAnnotationId;
  if (!ed || ed.isDestroyed) return;
  untrack(() => redrawPlugin(ed.view, annotationPluginKey, { type: "set-active", id }));
});

function notifyLinkProblem(message: string, severity: "warning" | "error", dedupKey: string): void {
  onNotify?.({
    id: `link-problem-${Date.now()}`,
    type: "general-error",
    severity,
    message,
    dedupKey,
    timestamp: Date.now(),
    errorCode: "LINK_NOT_OPENABLE",
  });
}

const followNote = (target: string) => onFollowNote?.(provider.configuration.name, target);

// Open a link href the same way for both the click intercept and the context
// menu's "Open Link" item (issue #923): safe external schemes go to the system
// browser, relative paths open as Tandem tabs, unrecognised schemes are
// dropped. The allowlist (`isSafeExternalHref`) is the single trust gate — both
// callers funnel through here so neither can drift. No-ops on empty/fragment.
async function openHref(href: string) {
  if (href.startsWith("#")) goToPmdBlock(href);
  if (!href || href.startsWith("#")) return;

  if (isSafeExternalHref(href)) {
    window.open(href, "_blank", "noopener,noreferrer");
    return;
  }

  // Treat anything else with a recognised file extension as a relative path.
  //
  // #1377 widened the RENDER boundary without widening this one, so an href can
  // now be clickable — pointer cursor, hover tooltip naming a destination — and
  // still be refused here. Every refusal therefore has to SAY so. A
  // `console.warn` alone is not a channel in the primary distribution: the
  // Tauri release build ships no `devtools` feature, so there is no inspector
  // the user can open. (Since #1439 `utils/client-log.ts` does carry warnings
  // into the diagnostics report — but this refusal is one the user needs to see
  // NOW, not one a maintainer reads afterwards, so the notice stays.)
  if (!currentFilePath) {
    notifyLinkProblem(
      `Can't follow "${href}" — save this document to disk first so relative links have somewhere to resolve against.`,
      "warning",
      `link-no-file:${href}`,
    );
    return;
  }

  const resolved = resolveRelativeLink(href, currentFilePath);
  if (!resolved.ok) {
    // A blocked traversal and a mistyped extension are not the same event. The
    // first is something a hostile or model-authored document put in front of
    // the user — MCP tools write markdown into these files — and it needs a
    // durable record, not a line in a console nobody can open.
    const hostile = SECURITY_REJECT_REASONS.has(resolved.reason);
    notifyLinkProblem(
      linkRefusalMessage(href, resolved.reason),
      hostile ? "error" : "warning",
      `link-rejected:${resolved.reason}:${href}`,
    );
    console.warn(`[tandem] Link refused (${resolved.reason}): "${href}"`);
    return;
  }

  const result = await openServerPath(resolved.path);
  if (!result.ok) {
    notifyLinkProblem(
      `Couldn't open "${resolved.path}": ${result.error}`,
      "error",
      `link-open-failed:${resolved.path}`,
    );
    console.warn(`[tandem] Could not open linked file "${resolved.path}": ${result.error}`);
  }
}

// Middle-click handler (#1420). `click` is primary-button-only; a middle click
// fires `auxclick`, so before this existed the gesture never reached the anchor
// intercept and never passed through `openHref` — the single trust gate the
// whole link design rests on.
//
// It routes through the SAME `interceptAnchorGesture` as the click path so the
// two cannot drift, and deliberately does NOT fall through to the annotation
// block below: a middle click must not select or clear an annotation.
function handleEditorAuxClick(e: MouseEvent) {
  interceptAnchorGesture(e, openHref);
}

// A `.pmd` link to `#id` goes to the block with that id (LAYOUT 4.1). The id is
// hidden source text, so the browser's own fragment scroll finds nothing; the
// view layer marks the block with `data-pmd-id` instead.
function followPmdFragment(e: MouseEvent): boolean {
  const href = e.target instanceof Element && e.target.closest("a[href]")?.getAttribute("href");
  if (!href || !goToPmdBlock(href)) return false;
  e.preventDefault();
  return true;
}

function goToPmdBlock(href: string): boolean {
  if (format !== "pmd" || !editorRoot || !href.startsWith("#") || href.length < 2) return false;
  let frag: string;
  try {
    frag = decodeURIComponent(href.slice(1));
  } catch {
    return false;
  }
  const target = editorRoot.querySelector(`[data-pmd-id="${CSS.escape(frag)}"]`);
  if (!target) return false;
  // Tandem's own Reduce motion setting, or the OS one (as SidePanel does).
  const reduce =
    settingsState.settings.reduceMotion ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  target.scrollIntoView({ block: "start", behavior: reduce ? "auto" : "smooth" });
  return true;
}

function handleEditorClick(e: MouseEvent) {
  // --- Anchor intercept (closes #479, #1420) -------------------------------
  // We want to own every anchor click except in-page fragments: relative links
  // open as new Tandem tabs, safe-protocol external links open in the default
  // browser, and unrecognised schemes (javascript:, data:, …) are silently
  // dropped so they can't navigate the editor frame. The body lives in
  // `utils/anchor-intercept.ts` because `auxclick` needs the identical decision
  // and the button/modifier matrix is a security invariant worth unit-testing.
  if (followPmdFragment(e)) return;
  if (interceptAnchorGesture(e, openHref)) return;
  const note = editor && !editor.isDestroyed ? wikilinkClicked(editor.view, e) : null;
  if (note !== null) return followNote(note);

  // --- Annotation click ----------------------------------------------------
  // #768 Bug 2: when annotations overlap (e.g. a highlight inside a Claude
  // comment span), ProseMirror's `Decoration.inline()` nests the wrapper
  // spans. Nesting order comes from `annotationsMap.forEach()` iteration in
  // buildDecorations — not user-meaningful. Using `closest()` alone returns
  // the *innermost* match, so a user's recent highlight could be hidden
  // under a Claude comment wrapper and clicking would focus the comment.
  //
  // Fix: enumerate ALL `[data-annotation-id]` ancestors at the click point
  // and apply a stable priority tiebreaker:
  //   highlight (2) > comment (1) > note (0)
  // Rationale: a highlight is typically the most-recent intentional user
  // action and the most visually obvious target at the click point; notes
  // are user-private; comments live between. Ties (two annotations of the
  // same type at overlapping ranges) resolve to the innermost — `>` rather
  // than `>=` preserves the first-seen (innermost) winner on equal priority.
  const TYPE_PRIORITY: Record<string, number> = {
    highlight: 2,
    comment: 1,
    note: 0,
  };
  let cursor: HTMLElement | null = (e.target as HTMLElement).closest(
    "[data-annotation-id]",
  ) as HTMLElement | null;
  let bestId: string | null = null;
  // Start below the lowest possible priority (-1 for unknown/missing types) so
  // an id-bearing element with an unknown `data-annotation-type` (priority -1)
  // still wins over "no match", preserving the innermost-fallback behavior.
  let bestPriority = Number.NEGATIVE_INFINITY;
  while (cursor) {
    const id = cursor.getAttribute("data-annotation-id");
    if (id) {
      const type = cursor.getAttribute("data-annotation-type") ?? "";
      const priority = TYPE_PRIORITY[type] ?? -1;
      if (priority > bestPriority) {
        bestPriority = priority;
        bestId = id;
      }
    }
    const parent = cursor.parentElement;
    cursor = parent ? (parent.closest("[data-annotation-id]") as HTMLElement | null) : null;
  }
  // Selecting or clearing one sends a transaction.
  if (editor && !editor.isDestroyed) readSelectionNow(editor.view);
  if (bestId && onAnnotationClick) {
    onAnnotationClick(bestId);
  } else if (!bestId) {
    // Clicked editor text that isn't an annotation → deselect (empty selection
    // is a valid resting state). Inert for editing: clearing the selection-state
    // var has no document effect — the active-tint effect above just dispatches
    // `set-active` with a null id, and the plugin rebuilds without the tint.
    onClearAnnotation?.();
  }
}
</script>

{#if editor && format === "md"}
  <PropertiesPanel {editor} {readOnly} />
{/if}
<div
  bind:this={editorRoot}
  onclick={handleEditorClick}
  onauxclick={handleEditorAuxClick}
  role="presentation"
  data-testid="editor-root"
  class:tandem-paged={isPaged}
  lang={format === "pmd" ? pmdLang : undefined}
></div>
<LinkEditor
  open={showContextLinkEditor}
  initialValue={contextLinkHref}
  positionStyle={contextLinkPosition}
  testIdPrefix="context-link"
  onApply={(value) => {
    if (editor && !editor.isDestroyed && editor.isEditable && editor.isActive("link")) {
      // Third arg is the REFUSAL channel (#1537): `setLink` returns false when
      // the render gate rejects the scheme, and this editor would otherwise
      // just close, leaving the old href in place with no explanation.
      applyLink(editor, value, (n) => onNotify?.(n));
    }
    showContextLinkEditor = false;
  }}
  onClose={() => {
    showContextLinkEditor = false;
    editor?.view.focus();
  }}
/>

<style>
  /* Apply editor font to the Tiptap content DOM (inside Tiptap's own element tree). */
  :global(.tandem-editor) {
    font-family: var(--tandem-editor-font-family);
  }
</style>
