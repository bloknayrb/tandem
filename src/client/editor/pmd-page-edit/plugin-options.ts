/** What the page-editing plugin is told by its caller (`mode.ts`), and tells it back. */
import type { PageTrouble } from "./page-images.js";

export interface PageEditOptions {
  /** The root's CSS zoom, the scale lengths snap at; null once the mode has ended (no pass runs). */
  zoom: () => number | null;
  /** A pass threw: the layout is cleared, and the caller opens the Text view. */
  onFail: (err: unknown) => void;
  /** A click on a collapsed block: the caller opens the Text view at `pos`, its start. */
  onCollapsed?: (pos: number) => void;
  /** A short note for the person (a refused deletion on a page still loading). */
  onNote?: (text: string) => void;
  /** Page `n`'s drawing in layout instance `instance` cannot be had (see `PageTrouble`). */
  onPageTrouble?: (kind: PageTrouble, n: number, instance: number) => void;
  /** Page `n`'s drawing in layout instance `instance` is shown. */
  onPageShown?: (n: number, instance: number) => void;
}

/** What a deletion refused on a page still loading says. */
export const LOADING_NOTE = "This page is still loading. Try again in a moment.";
