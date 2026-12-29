/**
 * The editor's text size on screen, and its two shortcuts and commands. The
 * Display menu and Settings write the same settings through their own controls.
 */

import { untrack } from "svelte";
import { registerActions } from "../actions/registry.svelte.js";
import type { buildOverrides } from "../actions/shortcut-conflicts.js";
import { holdReadingPlace } from "../editor/reading-place.js";
import { matchShortcut } from "../hooks/useAppShortcuts.js";
import { createTandemSettings } from "../hooks/useTandemSettings.svelte.js";
import { TEXT_SIZE_PX, type TextSizeChange, textPx, textSizeStep } from "./text-size.js";

/** One step, or nothing at the end of the range. */
export function changeTextSize(change: TextSizeChange): void {
  const store = createTandemSettings();
  const next = textSizeStep(textPx(store.settings), change);
  if (next) store.updateSettings(next);
}

registerActions(
  [
    {
      id: "text-larger",
      label: "Larger text in the editor",
      group: "view",
      shortcut: "Ctrl+Shift+.",
      run: () => changeTextSize("larger"),
    },
    {
      id: "text-smaller",
      label: "Smaller text in the editor",
      group: "view",
      shortcut: "Ctrl+Shift+,",
      run: () => changeTextSize("smaller"),
    },
  ],
  { replace: true },
);

/**
 * Keep the page's text size at the setting and listen for the shortcuts. Call
 * once, during `App.svelte`'s init.
 */
export function createTextSizeControl(
  shortcutOverrides: () => ReturnType<typeof buildOverrides>,
): void {
  const store = createTandemSettings();

  const { style } = document.documentElement;
  // Derived, so that saving any other setting measures nothing.
  const px = $derived(textPx(store.settings));

  $effect(() => {
    const size = px;
    const scroller = document.querySelector('[data-testid="editor-scroll-container"]');
    holdReadingPlace(scroller, () => {
      style.setProperty("--tandem-editor-font-size", `${size}px`);
      // For the line width and the two largest headings, which have sizes of their own. Never below Medium's.
      style.setProperty("--tandem-text-scale", String(Math.max(1, size / TEXT_SIZE_PX.m)));
    });
  });

  // On its own: a cleanup in the effect above would drop the old size before the place is measured.
  $effect(() => () => {
    style.removeProperty("--tandem-editor-font-size");
    style.removeProperty("--tandem-text-scale");
  });

  $effect(() => {
    const onKeydown = (e: KeyboardEvent) => {
      const id = matchShortcut(e, untrack(shortcutOverrides))?.id;
      if (id !== "text-larger" && id !== "text-smaller") return;
      // The Markdown source keeps its own size, so the change would not be seen.
      if (e.target instanceof Element && e.target.closest(".source-view")) return;
      e.preventDefault();
      e.stopPropagation();
      changeTextSize(id === "text-larger" ? "larger" : "smaller");
    };
    // Before the editor hears it: on a French keyboard Ctrl+Shift+, is also the
    // editor's Ctrl+. for superscript. On the document, so that recording a
    // shortcut, a capture listener on the window, comes first.
    document.addEventListener("keydown", onKeydown, { capture: true });
    return () => document.removeEventListener("keydown", onKeydown, { capture: true });
  });
}
