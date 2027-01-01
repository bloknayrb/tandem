import type { EditorView } from "@tiptap/pm/view";
import { readSelectionNow } from "../read-selection-now";

/** What ends a press: mouseup, or what ends a native drag instead (no mouseup follows one). */
const RELEASE_EVENTS = ["mouseup", "dragend", "drop", "pointercancel", "blur"] as const;

/**
 * Says while the mouse is held down on an editor, so that what is pressed is not
 * redrawn under the pointer. One press at a time.
 */
export function pressHold(setHeld: (view: EditorView, held: boolean) => void) {
  let release: ((e?: Event) => void) | null = null;
  return {
    start(view: EditorView): void {
      release?.();
      setHeld(view, true);
      const end = () => {
        if (release === done) release = null;
        if (view.isDestroyed) return;
        // A key right after the press may have moved the caret already; drawing
        // now would put it back.
        readSelectionNow(view);
        setHeld(view, false);
      };
      const done = (e?: Event) => {
        // The capture listener sees every element's blur; only the window's ends the hold
        // (the click that moves focus into the editor blurs the control it leaves).
        if (e?.type === "blur" && e.target instanceof Node) return;
        for (const type of RELEASE_EVENTS) window.removeEventListener(type, done, true);
        // The click comes after mouseup, and not at all when what was pressed is gone by then.
        // A press that starts first ends this hold itself.
        if (e?.type === "mouseup") setTimeout(() => release === done && end(), 0);
        else end();
      };
      release = done;
      for (const type of RELEASE_EVENTS) window.addEventListener(type, done, true);
    },
    end(): void {
      release?.();
    },
  };
}
