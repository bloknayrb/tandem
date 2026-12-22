import type { ConsoleSound } from "./console-sounds";

/**
 * Which sound a click makes in the Console theme. First match wins; `null` is
 * deliberate silence. The control is the nearest interactive ancestor.
 */
const CONTROL =
  'button, summary, input, select, a[href], [role="button"], [role="option"], [role^="menuitem"]';

const RULES: readonly (readonly [selector: string, sound: ConsoleSound | null])[] = [
  // Dragged or typed in, or heard for itself (the volume slider, a sound preview).
  [
    'select, input:not([type="checkbox"], [type="radio"]), [data-testid="notifications-sound-preview"]',
    null,
  ],
  ['[data-testid="find-next-btn"], [data-testid="find-prev-btn"]', "scroll"],
  ['.highlight-picker-swatch, [data-testid^="popup-highlight-"]', "key-high"],
  ['[aria-label="Close"], [aria-label^="Close "], [data-testid$="-close-btn"]', "key-soft"],
  [
    'input, [role="option"], [role^="menuitem"], [role="radio"], [role="switch"], [role="menu"] *, [data-testid="settings-modal"] *',
    "key-mid",
  ],
];

export function clickSound(target: EventTarget | null): ConsoleSound | null {
  if (!(target instanceof Element)) return null;
  // A label's click arrives again from its input, which is the one that counts.
  const control = target.closest(CONTROL);
  if (!control || control.matches(':disabled, [aria-disabled="true"]')) return null;
  const rule = RULES.find(([selector]) => control.matches(selector));
  return rule ? rule[1] : "key-low";
}

/** Enter in the find bar or the outline's search box jumps to a result. */
export function keySound(event: Pick<KeyboardEvent, "key" | "target">): ConsoleSound | null {
  if (event.key !== "Enter" || !(event.target instanceof Element)) return null;
  const search = '[data-testid="find-input"], [data-testid="outline-search-input"]';
  return event.target.matches(search) ? "scroll" : null;
}

/**
 * Listen for clicks, and Enter in a search box. Capture phase, because card and
 * tab buttons stop propagation; classified at once, because the click may
 * remove its own button. The sound itself waits for the click's handlers and
 * the UI update they cause, so what the click did (a panel opened, a suggestion
 * accepted) can sound instead of the key.
 */
export function listenForClicks(
  doc: Document,
  isOn: () => boolean,
  play: (sound: ConsoleSound) => void,
): () => void {
  const later = (sound: ConsoleSound | null) => {
    if (sound) setTimeout(() => isOn() && play(sound), 0);
  };
  const onClick = (event: MouseEvent) => {
    if (event.isTrusted) later(clickSound(event.target));
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.isTrusted && !event.isComposing) later(keySound(event));
  };
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("keydown", onKey, true);
  return () => {
    doc.removeEventListener("click", onClick, true);
    doc.removeEventListener("keydown", onKey, true);
  };
}
