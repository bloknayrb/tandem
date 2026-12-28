/**
 * Pure keyboard-event-to-shortcut matcher for the App-level keydown handler.
 *
 * Extracted from `App.svelte` to make the cross-platform / layout-independent
 * matching logic testable in isolation. The dispatch table (the actual side
 * effects — editor focus, modal state, findState branches) is
 * `useAppShortcutDispatch.svelte.ts`, which reaches `App.svelte`'s reactive
 * state through getters and callbacks, so this helper stays pure.
 *
 * Layout-independence guarantees:
 *  - Letter shortcuts match on `e.code` ("KeyA"…), not `e.key`, so Dvorak /
 *    AZERTY users hit the right shortcut and macOS Option-letter chords don't
 *    miss because Option produces alt chars like "†"/"µ".
 *  - Digit shortcuts also match on `e.code` ("Digit1"…).
 *  - Bracket shortcuts match on `e.code` ("BracketLeft"/"BracketRight") so the
 *    macOS Alt-bracket chord (Alt+[ → '"', Alt+] → '"') doesn't miss.
 *  - Arrow / Enter / Comma / Slash / Question shortcuts that have no
 *    layout-variation use `e.key` (or the appropriate `e.code`).
 *
 * Context fields:
 *  - `shift` — whether Shift was held. Reused across find (scope: "doc" vs
 *    "tabs"), find-nav (find-next vs find-prev), and accept-or-dismiss
 *    (Ctrl+Enter accept vs dismiss), so the dispatch doesn't re-read the event.
 *  - `tabIndex` — 1-based digit so the dispatch can pick the right tab.
 *
 * The branches that depend on _other_ runtime state (outline visibility for
 * Ctrl+F, find query for Ctrl+G, selection / read-only / toolbar gate for
 * Ctrl+Alt+M) live in the dispatch table, not in the matcher.
 */

import {
  chordMatches,
  REMAPPABLE_SHORTCUT_IDS,
  type RemappableShortcutId,
  type ShortcutChord,
} from "../actions/keybindings.js";

export type ShortcutId =
  // bare "?" or Ctrl+/ — show keyboard shortcuts modal
  | "toggle-help"
  // ctrl/meta + letter
  | "select-all"
  | "save"
  | "save-as"
  | "focus-chat"
  | "toggle-source-view"
  | "settings"
  | "toggle-palette"
  | "new-scratchpad"
  | "close-tab"
  | "open-file"
  | "pick-tab"
  | "toggle-mode"
  | "reopen-closed-tab"
  | "new-tab-menu"
  | "find"
  | "find-nav"
  | "annotation-accept-or-dismiss"
  | "comment-on-selection"
  | "toggle-authorship"
  | "toggle-formatting-bar"
  | "text-larger"
  | "text-smaller"
  // alt-only (no ctrl/meta)
  | "toggle-left-panel"
  | "toggle-right-panel"
  | "annotation-next"
  | "annotation-prev"
  | "select-block";

/**
 * Context payload carried alongside `id`. Optional — only shortcuts that
 * branch on event state populate it.
 *
 * The matcher returns `undefined` context for shortcuts whose dispatch only
 * depends on external runtime state (outline visibility, find query, etc.).
 */
export interface ShortcutContext {
  /** 1-based tab index for `pick-tab` (Ctrl+1..9). */
  tabIndex?: number;
  /** True if Shift was held — used by `find` (doc vs tabs scope), `find-nav`
   * (next vs prev), and `annotation-accept-or-dismiss` (accept vs dismiss). */
  shift?: boolean;
}

export interface ShortcutMatch {
  id: ShortcutId;
  context?: ShortcutContext;
}

/**
 * Subset of `KeyboardEvent` we inspect — keeps the helper trivially testable
 * with plain object literals.
 */
export type KeyboardEventLike = Pick<
  KeyboardEvent,
  "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey"
> & {
  isComposing?: boolean;
};

/**
 * Returns the matched shortcut id (and any event-derived context) for a
 * keydown event, or `null` if the event isn't one of the App-level shortcuts.
 *
 * Pure: reads only the event, never touches editor / DOM / app state. The
 * caller is responsible for `preventDefault()` and for any runtime-state
 * branches (outline visibility, find query, selection, etc.).
 *
 * Note: this helper does NOT apply input-field suppression
 * (`shouldIgnoreShortcut`) or the "?" `INPUT/TEXTAREA/contenteditable`
 * guard — those depend on `e.target`, which the dispatch table handles per
 * shortcut. Centralizing the suppression here would over-suppress
 * shortcuts that intentionally fire in form fields (Ctrl+S, Ctrl+F, etc.).
 */
/**
 * Typed guard for the in-place fall-through guards below. Using this (rather
 * than a bare `overrides?.has(...)`) keeps each guard's id literal checked
 * against `RemappableShortcutId` — a typo is a compile error, not a silent
 * no-op that would leave a remapped default still firing.
 */
function isOverridden(
  id: RemappableShortcutId,
  overrides: ReadonlyMap<RemappableShortcutId, ShortcutChord> | undefined,
): boolean {
  return overrides ? overrides.has(id) : false;
}

/**
 * Ctrl+1..9, by position. No Alt (AltGr {, }, …; #1777) and no Shift: with the
 * caret in the editor, Ctrl+Shift+7 and +8 make lists (#2802).
 */
function isPickTab(e: KeyboardEventLike): boolean {
  return !e.altKey && !e.shiftKey && /^Digit[1-9]$/.test(e.code);
}

/** Ctrl with a punctuation key, by the key's place on the keyboard. No Alt since #1777. */
const PUNCTUATION_SHORTCUTS = [
  // Ctrl+, → Settings (the single consolidated modal).
  { id: "settings", code: "Comma", shift: false },
  { id: "text-smaller", code: "Comma", shift: true },
  { id: "text-larger", code: "Period", shift: true },
] as const;

function punctuationShortcut(e: KeyboardEventLike): RemappableShortcutId | undefined {
  if (e.altKey) return undefined;
  // Dvorak types V and W on these keys, and Ctrl+Shift+V pastes as plain text.
  if (e.shiftKey && /^[a-z]$/i.test(e.key)) return undefined;
  return PUNCTUATION_SHORTCUTS.find((s) => s.code === e.code && s.shift === e.shiftKey)?.id;
}

export function matchShortcut(
  e: KeyboardEventLike,
  overrides?: ReadonlyMap<RemappableShortcutId, ShortcutChord>,
): ShortcutMatch | null {
  // IME composition: never dispatch a shortcut mid-composition.
  if (e.isComposing) return null;

  // Override layer wins first. The persisted override map is deduped by chord
  // at load (`parseCustomShortcuts` keeps the entry earliest in
  // `REMAPPABLE_SHORTCUT_IDS` order), so no two ids can share a chord — which
  // is the real hazard, not "two distinct chords matching one event". With
  // duplicates impossible, this loop's order is deterministic and fires the
  // same id that the load-time dedupe kept. A remapped combo short-circuits the
  // entire legacy chain below.
  if (overrides && overrides.size > 0) {
    for (const id of REMAPPABLE_SHORTCUT_IDS) {
      const chord = overrides.get(id);
      if (chord && chordMatches(chord, e)) return { id };
    }
  }

  const mod = e.ctrlKey || e.metaKey;

  // "?" → toggle help. The outermost handler has NO modifier gate, so
  // Ctrl+Shift+/ (which produces e.key === "?" on US layouts) still routes to
  // help. This branch is deliberately left ungated by #1777: "?" is a
  // character, not a chord, and no AltGr layout produces it from a dead key. The Option+t-produces-"†" negative regression guard works
  // because e.key === "†" doesn't match "?" — the matcher reads e.key, not a
  // character-class.
  if (e.key === "?") {
    return { id: "toggle-help" };
  }

  // ---- ctrl/meta block ----------------------------------------------------
  // Faithful to the legacy else-if chain ORDERING, but every branch here now
  // carries an explicit alt gate (#1777 item 2). Windows and Linux deliver
  // AltGr as `ctrlKey && altKey`, so on pl/ro/cs/de layouts the ungated
  // branches claimed and swallowed ordinary characters — Ctrl+Alt+S (ś),
  // Ctrl+Alt+N (ń), Ctrl+Alt+O (ó), Ctrl+Alt+Digit ({, }, …) all fired app
  // shortcuts instead of typing a letter, which contradicts the
  // layout-independence guarantees in this file's header.
  //
  // The four DELIBERATE Ctrl+Alt chords keep their `e.altKey` requirement and
  // must not be gated: reopen-closed-tab (Alt+KeyT), comment-on-selection
  // (Alt+KeyM), toggle-authorship (Alt+KeyA) and toggle-formatting-bar
  // (Alt+KeyF). AltGr+T/M/A/F therefore remain live collisions on those
  // layouts at the matcher level. The matcher is pure and cannot tell AltGr
  // apart; toggle-formatting-bar's DISPATCH entry (useAppShortcutDispatch) does, via
  // `getModifierState("AltGraph")`, because AltGr+F types `[` on
  // hu/cs/sk/hr/sl/bs/sr-Latin and the WYSIWYG editor is contenteditable.
  if (mod) {
    // Before help: on a French keyboard Ctrl+Shift+. types "/".
    const punctuation = punctuationShortcut(e);
    if (punctuation && !isOverridden(punctuation, overrides)) return { id: punctuation };

    // Ctrl+/ → toggle help. (Layout-stable; appears in the chain after the
    // punctuation keys, before KeyW/KeyO etc.) `!altKey` since #1777.
    if (!e.altKey && e.key === "/") {
      return { id: "toggle-help" };
    }

    // Ctrl+A (no Shift / Alt) → select-all. Legacy explicitly gated on
    // `!altKey && !shiftKey`; keep both gates so Ctrl+Alt+A still routes to
    // toggle-authorship and Ctrl+Shift+A doesn't accidentally claim select-all.
    if (!e.altKey && !e.shiftKey && e.code === "KeyA") {
      return { id: "select-all" };
    }

    // Ctrl+Shift+S → Save As… (scratchpad promotion). Checked before plain
    // Ctrl+S so the shift-bearing combo wins. `!altKey` here and on `save`
    // below means Ctrl+Shift+Alt+S now matches nothing at all (#1777 item 2);
    // it used to fall through to the then-ungated save branch.
    if (e.shiftKey && !e.altKey && e.code === "KeyS") {
      if (!isOverridden("save-as", overrides)) return { id: "save-as" };
    }

    // Ctrl+S → save. `!altKey` since #1777 (AltGr ś).
    if (!e.altKey && e.code === "KeyS") {
      if (!isOverridden("save", overrides)) return { id: "save" };
    }

    // Ctrl+Shift+J → focus Chat. Exact modifiers keep the unshifted editor
    // shortcut space free and make remapping behavior deterministic.
    if (e.shiftKey && !e.altKey && e.code === "KeyJ") {
      if (!isOverridden("focus-chat", overrides)) return { id: "focus-chat" };
    }

    // Ctrl+Shift+E → enter/exit raw Markdown source view.
    if (e.shiftKey && !e.altKey && e.code === "KeyE") {
      if (!isOverridden("toggle-source-view", overrides)) return { id: "toggle-source-view" };
    }

    // Ctrl+Shift+P → toggle palette. `!altKey` since #1777.
    if (!e.altKey && e.shiftKey && e.code === "KeyP") {
      if (!isOverridden("toggle-palette", overrides)) return { id: "toggle-palette" };
    }

    // Ctrl+N → new scratchpad. `!altKey` since #1777 (AltGr ń).
    if (!e.altKey && e.code === "KeyN") {
      if (!isOverridden("new-scratchpad", overrides)) return { id: "new-scratchpad" };
    }

    // Ctrl+W → close active tab. `!altKey` since #1777.
    if (!e.altKey && e.code === "KeyW") {
      if (!isOverridden("close-tab", overrides)) return { id: "close-tab" };
    }

    // Ctrl+O → open file dialog. `!altKey` since #1777 (AltGr ó).
    if (!e.altKey && e.code === "KeyO") {
      if (!isOverridden("open-file", overrides)) return { id: "open-file" };
    }

    // Ctrl+Digit[1-9] → pick tab.
    if (isPickTab(e)) {
      return {
        id: "pick-tab",
        context: { tabIndex: Number(e.code.slice(5)) },
      };
    }

    // Ctrl+Shift+M (no Alt) → toggle Solo / Tandem. Explicit shift+!alt gate.
    if (e.shiftKey && !e.altKey && e.code === "KeyM") {
      if (!isOverridden("toggle-mode", overrides)) return { id: "toggle-mode" };
    }

    // Ctrl+Alt+T → reopen closed tab. Legacy: `altKey && KeyT`, no shift gate.
    if (e.altKey && e.code === "KeyT") {
      if (!isOverridden("reopen-closed-tab", overrides)) return { id: "reopen-closed-tab" };
    }

    // Ctrl+T → open the new-tab menu. Gated `!altKey` so Ctrl+Alt+T still routes
    // to reopen-closed-tab above (the two are mutually exclusive on altKey, so
    // relative order is immaterial); `!shiftKey` matches the default chord
    // exactly and leaves Ctrl+Shift+T inert.
    if (!e.altKey && !e.shiftKey && e.code === "KeyT") {
      if (!isOverridden("new-tab-menu", overrides)) return { id: "new-tab-menu" };
    }

    // Ctrl+F / Ctrl+Shift+F → find. `!altKey` since #1777; Ctrl+Alt+F is now
    // the toggle-formatting-bar default (below) and Ctrl+Alt+Shift+F stays
    // user-bindable.
    if (!e.altKey && e.code === "KeyF") {
      return { id: "find", context: { shift: e.shiftKey } };
    }

    // Ctrl+G / Ctrl+Shift+G → find-nav. `!altKey` since #1777, so Ctrl+Alt+G
    // and Ctrl+Alt+Shift+G become user-bindable.
    if (!e.altKey && e.code === "KeyG") {
      return { id: "find-nav", context: { shift: e.shiftKey } };
    }

    // Ctrl+Enter / Ctrl+Shift+Enter → accept / dismiss. `!altKey` since #1777.
    // `e.key === "Enter"` is layout-stable so we don't need e.code here.
    if (!e.altKey && e.key === "Enter") {
      return {
        id: "annotation-accept-or-dismiss",
        context: { shift: e.shiftKey },
      };
    }

    // Ctrl+Alt+M → comment-on-selection. Legacy outer if: `altKey && KeyM`,
    // no shift gate (so Ctrl+Alt+Shift+M also fires; matches legacy).
    if (e.altKey && e.code === "KeyM") {
      if (!isOverridden("comment-on-selection", overrides)) return { id: "comment-on-selection" };
    }

    // Ctrl+Alt+A → toggle-authorship. Legacy: `altKey && KeyA`, no shift gate.
    // Comes AFTER select-all (which requires !alt), so Ctrl+Alt+A correctly
    // routes here rather than to select-all.
    if (e.altKey && e.code === "KeyA") {
      if (!isOverridden("toggle-authorship", overrides)) return { id: "toggle-authorship" };
    }

    // Ctrl+Alt+F → show/hide the formatting bar. Exact `!shiftKey` gate (unlike
    // the legacy Ctrl+Alt chords above) so Ctrl+Alt+Shift+F stays free for the
    // user to bind. `find` requires `!altKey`, so ordering is immaterial.
    if (e.altKey && !e.shiftKey && e.code === "KeyF") {
      if (!isOverridden("toggle-formatting-bar", overrides)) return { id: "toggle-formatting-bar" };
    }
  }

  // ---- alt-only block (no ctrl / meta) -----------------------------------
  if (e.altKey && !e.ctrlKey && !e.metaKey) {
    // Alt+Shift+ArrowLeft / Alt+Shift+ArrowRight → toggle left/right panel.
    // Plain Alt+Arrow stays available for browser history navigation.
    if (e.shiftKey) {
      if (e.code === "ArrowLeft" && !isOverridden("toggle-left-panel", overrides))
        return { id: "toggle-left-panel" };
      if (e.code === "ArrowRight" && !isOverridden("toggle-right-panel", overrides))
        return { id: "toggle-right-panel" };
    }

    // Alt+] / Alt+[ → next / previous annotation. No Shift.
    if (!e.shiftKey) {
      if (e.code === "BracketRight" && !isOverridden("annotation-next", overrides))
        return { id: "annotation-next" };
      if (e.code === "BracketLeft" && !isOverridden("annotation-prev", overrides))
        return { id: "annotation-prev" };
    }

    // Alt+L → select containing block.
    if (!e.shiftKey && e.code === "KeyL" && !isOverridden("select-block", overrides))
      return { id: "select-block" };
  }

  return null;
}
