import type { AppInfoState } from "../hooks/useAppInfo.svelte";
import { hasOpenableExtension, openServerPath, replayTutorial } from "../utils/server-paths";

/** One button's request: whether it is running, and why the last one failed. */
export interface HelpAction {
  readonly loading: boolean;
  readonly error: string | null;
  run: () => Promise<void>;
}

type Outcome = { ok: true } | { ok: false; error: string };

/**
 * Settings' "open the changelog", "open the license text" and "replay the
 * tutorial" actions. Each closes Settings when it worked, because what it
 * opened is behind the dialog.
 */
export function createHelpActions(opts: {
  appInfo: AppInfoState;
  /** The page the user is looking at, or `null` while Settings is closed. */
  page: () => string | null;
  onClose: () => void;
  notifyError: (message: string) => void;
  onReplayTutorial: () => ((resetSeedIds: readonly string[]) => void) | undefined;
}) {
  // Counts closings, so a slow success never closes a Settings opened since.
  let closings = 0;
  $effect(() => {
    if (opts.page() === null) closings += 1;
  });

  function createAction(perform: () => Promise<Outcome>): HelpAction & { clearError(): void } {
    let loading = $state(false);
    let error = $state<string | null>(null);
    return {
      get loading() {
        return loading;
      },
      get error() {
        return error;
      },
      clearError() {
        error = null;
      },
      async run() {
        const startedOn = opts.page();
        const closingsBefore = closings;
        loading = true;
        error = null;
        const result = await perform();
        loading = false;
        if (result.ok) {
          if (closings === closingsBefore) opts.onClose();
        } else if (startedOn !== null && opts.page() === startedOn) {
          error = result.error;
        } else {
          // They moved on, so a message beside the button could go unseen.
          opts.notifyError(result.error);
        }
      },
    };
  }

  // The licence must be displayable on every copy (LICENSE). The desktop bundle
  // ships it as LICENSE.txt so `/api/open` will take it; a dev or npm tree only
  // has the bare LICENSE, which `/api/open` refuses, so no button is offered
  // there rather than one that always fails. The About page still shows the path.
  const licensePath = $derived.by(() => {
    const p = opts.appInfo.info?.licensePath;
    return p && hasOpenableExtension(p) ? p : undefined;
  });

  async function handleViewChangelog(): Promise<Outcome> {
    const filePath = opts.appInfo.info?.changelogPath;
    if (!filePath) return { ok: false, error: "Changelog file not found." };
    return openServerPath(filePath, {
      readOnly: true,
      notFoundMessage: "Changelog file not found.",
      failureMessage: "Failed to open changelog.",
    });
  }

  async function handleViewLicense(): Promise<Outcome> {
    if (!licensePath) return { ok: false, error: "License file not found." };
    return openServerPath(licensePath, {
      readOnly: true,
      notFoundMessage: "License file not found.",
      failureMessage: "Failed to open the license.",
    });
  }

  async function handleReplayTutorial(): Promise<Outcome> {
    // The server restores welcome.md's ORIGINAL text (the user's copy goes to
    // Version history), opens it, and resets the tutorial seeds to pending
    // (#2605). Never a force-open of `welcomePath`: that reloads the user's
    // edited copy.
    const result = await replayTutorial();
    // Re-arm the checklist only AFTER the doc actually reopened, so a failed
    // replay leaves tutorial state untouched.
    if (result.ok) opts.onReplayTutorial()?.(result.resetSeedIds);
    return result;
  }

  const changelog = createAction(handleViewChangelog);
  const license = createAction(handleViewLicense);
  const replay = createAction(handleReplayTutorial);

  return {
    changelog,
    license,
    replay,
    /** Whether this copy's license text is a file `/api/open` accepts. */
    get licenseOpenable() {
      return licensePath !== undefined;
    },
    clearErrors() {
      for (const action of [changelog, license, replay]) action.clearError();
    },
  };
}
