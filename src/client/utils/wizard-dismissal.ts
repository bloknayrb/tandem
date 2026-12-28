/**
 * The first-run wizard's localStorage keys (`hooks/useWizardLifecycle.svelte.ts`). Every access is
 * wrapped: a storage-disabled browser throws.
 */

/** The server version whose first-run wizard the user dismissed. */
export const WIZARD_DISMISSED_KEY = "tandem:wizard-dismissed";

/** The auto-opened wizard was closed during this server launch (#2198): not
 * again until the next one (`createLaunchLatch`). */
export const WIZARD_CLOSED_LAUNCH_KEY = "tandem:wizard-closed-for-launch";

export function readWizardDismissed(): string | null {
  try {
    return localStorage.getItem(WIZARD_DISMISSED_KEY);
  } catch {
    return null;
  }
}
