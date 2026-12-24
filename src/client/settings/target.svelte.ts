import type { SettingsTarget } from "./destinations";

/**
 * Where the next opening of Settings should land, asked for from outside it.
 *
 * It applies only to a closed dialog, and every close clears it, however the
 * close came about (the wizard taking over closes Settings without its
 * `onClose`), so a later generic open cannot replay an old request.
 *
 * Call `request` after the open guards have passed: a refused open must leave
 * nothing behind.
 */
export function createSettingsTarget(isOpen: () => boolean) {
  let current = $state.raw<SettingsTarget | null>(null);
  const open = $derived(isOpen());
  $effect(() => {
    if (!open) current = null;
  });
  return {
    get current() {
      return current;
    },
    request(target: SettingsTarget | null) {
      if (!isOpen()) current = target;
    },
  };
}
