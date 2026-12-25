import { tick } from "svelte";

/**
 * Put the caret in the annotation composer before the next input event.
 *
 * Not only on the next animation frame: until the composer has focus, a key
 * goes to the editor, where it replaces the selected document text and takes
 * the popup with it. A busy machine can be hundreds of milliseconds late with
 * a frame.
 *
 * The frame is still needed. Tiptap's `focus()` command defers its own
 * `view.focus()` to one, so a formatting command run just before would take the
 * caret back; frame callbacks run in order, so this one runs after it. It also
 * covers a composer that was not mounted yet.
 */
export async function focusComposer(
  composer: () => HTMLTextAreaElement | null | undefined,
  popupHasFocus: () => boolean,
): Promise<void> {
  await tick();
  composer()?.focus();
  requestAnimationFrame(() => {
    if (!popupHasFocus()) composer()?.focus();
  });
}
