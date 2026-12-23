import { tick } from "svelte";
import { type SettingsSectionId, sectionHeadingId } from "./destinations";

/** Set on the heading a jump reached, for its visible marker; gone on blur. */
const REACHED = "data-reached";

/** Any of these is the user taking over, so nothing may move under them. */
const TAKEOVER_EVENTS = ["wheel", "touchmove", "pointerdown", "keydown"] as const;

/** How long a section's page may keep loading before a shift is the user's. */
const LATE_CONTENT_MS = 5000;

function markReached(heading: HTMLElement): void {
  heading.setAttribute(REACHED, "");
  const onBlur = () => {
    // Switching windows blurs it too, and it is still focused on return.
    if (document.activeElement === heading) return;
    heading.removeAttribute(REACHED);
    heading.removeEventListener("blur", onBlur);
  };
  heading.addEventListener("blur", onBlur);
}

/** Open the disclosures a section sits in, and the one it consists of. */
function openDisclosures(heading: HTMLElement): void {
  for (let el = heading.closest("details"); el; el = el.parentElement?.closest("details") ?? null) {
    el.open = true;
  }
  const own = heading
    .closest("[data-settings-section]")
    ?.querySelector<HTMLDetailsElement>(":scope > details");
  if (own) own.open = true;
}

/**
 * Moves the dialog to a section's heading.
 *
 * `scroller` is the pane that scrolls. Both getters are read when the jump
 * runs, after the page has rendered.
 */
export function createSectionJump(opts: {
  dialog: () => HTMLElement | undefined;
  scroller: () => HTMLElement | undefined;
}) {
  let request = 0;
  let stopWatching: (() => void) | null = null;

  /**
   * Content that arrives late above the heading pushes it away. Put it back
   * once, and only while the user is still on it and has not taken over. The
   * time limit covers a takeover no event reports, such as a screen reader
   * moving its own cursor.
   */
  function watchForLateContent(heading: HTMLElement): void {
    const dialog = opts.dialog();
    const content = opts.scroller()?.firstElementChild;
    if (!dialog || !content || typeof ResizeObserver === "undefined") return;
    const top = () => heading.getBoundingClientRect().top;
    const reachedAt = top();
    const observer = new ResizeObserver(() => {
      if (document.activeElement !== heading) return stop();
      if (Math.abs(top() - reachedAt) < 1) return;
      stop();
      heading.scrollIntoView({ block: "start", behavior: "instant" });
    });
    const expiry = setTimeout(stop, LATE_CONTENT_MS);
    function stop(): void {
      clearTimeout(expiry);
      observer.disconnect();
      for (const type of TAKEOVER_EVENTS) dialog?.removeEventListener(type, stop, true);
      stopWatching = null;
    }
    observer.observe(content);
    for (const type of TAKEOVER_EVENTS) {
      dialog.addEventListener(type, stop, { capture: true, passive: true });
    }
    stopWatching = stop;
  }

  return {
    /** Drop a jump that has not landed yet, and stop following one that has. */
    cancel(): void {
      request += 1;
      stopWatching?.();
    },
    /**
     * Focus the section's heading once the page has rendered. `onMissing` runs
     * instead when the page has no such heading.
     */
    async to(section: SettingsSectionId, onMissing?: () => void): Promise<void> {
      stopWatching?.();
      const mine = ++request;
      await tick();
      const dialog = opts.dialog();
      if (mine !== request || !dialog) return;
      const heading = dialog.querySelector<HTMLElement>(`#${sectionHeadingId(section)}`);
      if (!heading) {
        onMissing?.();
        return;
      }
      openDisclosures(heading);
      heading.scrollIntoView({ block: "start", behavior: "instant" });
      heading.focus({ preventScroll: true });
      markReached(heading);
      watchForLateContent(heading);
    },
  };
}
