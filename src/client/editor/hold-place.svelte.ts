import { takeTypingPlace } from "./reading-place.js";

/**
 * Keeps the user's place in the text when `getStyle` changes, by taking it just
 * before the page is updated and putting it back just after. Call it during the
 * init of the component that draws the style.
 */
export function holdPlaceAcross(getStyle: () => string): void {
  let putBack: (() => void) | null = null;
  $effect.pre(() => {
    void getStyle();
    putBack = takeTypingPlace(document.querySelector('[data-testid="editor-scroll-container"]'));
  });
  $effect(() => {
    void getStyle();
    putBack?.();
    putBack = null;
  });
}
