import type { TandemNotification } from "../../shared/types";
import { generateNotificationId } from "../../shared/utils";
import type { ThemePreference } from "../hooks/useTandemSettings";

/**
 * The Console theme is an easter egg: it stays out of the theme pickers until
 * the user clicks the title bar's brand mark {@link UNLOCK_CLICKS} times within
 * {@link UNLOCK_WINDOW_MS}. Once unlocked it stays listed, on this computer,
 * for good (localStorage, so a profile wipe hides it again; the saved theme
 * itself still works, see {@link consoleAvailable}).
 */
export const CONSOLE_UNLOCK_KEY = "tandem:console-unlocked";
export const UNLOCK_CLICKS = 7;
export const UNLOCK_WINDOW_MS = 4000;

// The brand button's test id is a contract (Critical Rule 7: ids are added,
// never removed), so it is a stable hook from outside TitleBar, which is at its
// size cap. Exact-value match: the popover's id is `…-popover`.
const BRAND_SELECTOR = '[data-testid="titlebar-brand-menu"]';

function readFlag(): boolean {
  try {
    return localStorage.getItem(CONSOLE_UNLOCK_KEY) === "1";
  } catch {
    return false;
  }
}

class ConsoleUnlockStore {
  unlocked = $state(readFlag());
}

/** Read `consoleUnlock.unlocked` at call time; never destructure it. */
export const consoleUnlock = new ConsoleUnlockStore();

/**
 * Whether Console is offered in the pickers. A user whose saved theme is
 * already Console always sees it, even if the flag was lost.
 */
export function consoleAvailable(theme: ThemePreference): boolean {
  return consoleUnlock.unlocked || theme === "console";
}

/** Record the unlock (state and storage). Write-only: it never reads `unlocked`. */
export function rememberConsoleUnlocked(): void {
  consoleUnlock.unlocked = true;
  try {
    localStorage.setItem(CONSOLE_UNLOCK_KEY, "1");
  } catch {
    // Storage unavailable: unlocked for this page only.
  }
}

/**
 * Count clicks on the brand mark; the seventh inside the window unlocks
 * Console and says so in a toast. Returns the remover, so an `$effect` can own
 * the listener (see `createTheme`).
 */
export function installConsoleUnlock(
  push: (n: TandemNotification) => void,
  now: () => number = Date.now,
): () => void {
  let clicks: number[] = [];
  const onClick = (e: MouseEvent) => {
    if (consoleUnlock.unlocked) return;
    const target = e.target;
    if (!(target instanceof Element) || !target.closest(BRAND_SELECTOR)) return;
    const at = now();
    clicks = clicks.filter((t) => at - t < UNLOCK_WINDOW_MS);
    clicks.push(at);
    if (clicks.length < UNLOCK_CLICKS) return;
    clicks = [];
    rememberConsoleUnlocked();
    push({
      id: generateNotificationId(),
      timestamp: at,
      type: "theme-unlocked",
      severity: "info",
      message: "Console theme unlocked. It's under Color scheme in the Tandem menu.",
      dedupKey: "theme-unlocked",
    });
  };
  document.addEventListener("click", onClick, true);
  return () => document.removeEventListener("click", onClick, true);
}
