import type { AppInfoState } from "../hooks/useAppInfo.svelte";
import { hasOpenableExtension, openServerPath, replayTutorial } from "../utils/server-paths";

/** One button's request: whether it is running, and why the last one failed. */
export interface HelpAction {
  readonly loading: boolean;
  readonly error: string | null;
  run: () => Promise<void>;
}

/** The server did not answer, which is not the same as a file it does not have. */
export const DETAILS_UNREAD =
  "Tandem couldn't read this copy's details yet. It keeps trying while Settings is open.";

type Outcome = { ok: true } | { ok: false; error: string };

export interface HelpActions {
  readonly changelog: HelpAction;
  readonly documentation: HelpAction;
  readonly license: HelpAction;
  readonly replay: HelpAction;
  /** False until the app's details, which name the files, have been read. */
  readonly ready: boolean;
  /** Whether reading those details failed. */
  readonly unread: boolean;
  /** Whether this copy's license text is a file `/api/open` accepts. */
  readonly licenseOpenable: boolean;
  /** Where the license text is, for a copy that can't open it from here. */
  readonly licensePath: string | undefined;
  /** Whether Replay is wired: a welcome file to restore and a tutorial to re-arm. */
  readonly canReplay: boolean;
  clearErrors(): void;
}

/**
 * The Settings buttons that open one of Tandem's own documents, or replay the
 * tutorial. All but the documentation close Settings when they worked, because
 * what they opened is behind the dialog.
 */
export function createHelpActions(opts: {
  appInfo: AppInfoState;
  /** The page the user is looking at, or `null` while Settings is closed. */
  page: () => string | null;
  onClose: () => void;
  notifyError: (message: string) => void;
  onReplayTutorial: () => ((resetSeedIds: readonly string[]) => void) | undefined;
}): HelpActions {
  // Counts closings, so a slow success never closes a Settings opened since.
  let closings = 0;
  $effect(() => {
    if (opts.page() === null) closings += 1;
  });

  function createAction(
    perform: () => Promise<Outcome>,
    closes = true,
  ): HelpAction & { clearError(): void } {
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
          if (closes && closings === closingsBefore) opts.onClose();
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
  // there rather than one that always fails. The License page then shows where it is.
  const licensePath = $derived.by(() => {
    const p = opts.appInfo.info?.licensePath;
    return p && hasOpenableExtension(p) ? p : undefined;
  });

  /** Why a file has no path to open. */
  const noPath = (missing: string): Outcome => ({
    ok: false,
    error: opts.appInfo.info === null ? DETAILS_UNREAD : missing,
  });

  async function handleViewChangelog(): Promise<Outcome> {
    const filePath = opts.appInfo.info?.changelogPath;
    if (!filePath) return noPath("Changelog file not found.");
    return openServerPath(filePath, {
      readOnly: true,
      notFoundMessage: "Changelog file not found.",
      failureMessage: "Failed to open changelog.",
    });
  }

  async function handleViewDocumentation(): Promise<Outcome> {
    const filePath = opts.appInfo.info?.workflowsPath;
    if (!filePath) return noPath("Documentation file not found.");
    return openServerPath(filePath, {
      readOnly: true,
      notFoundMessage: "Documentation file not found.",
      failureMessage: "Failed to open documentation.",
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
  const documentation = createAction(handleViewDocumentation, false);
  const license = createAction(handleViewLicense);
  const replay = createAction(handleReplayTutorial);

  return {
    changelog,
    documentation,
    license,
    replay,
    get ready() {
      return !opts.appInfo.loading;
    },
    get unread() {
      return !opts.appInfo.loading && opts.appInfo.info === null;
    },
    get licenseOpenable() {
      return licensePath !== undefined;
    },
    get licensePath() {
      return opts.appInfo.info?.licensePath;
    },
    get canReplay() {
      return Boolean(opts.appInfo.info?.welcomePath && opts.onReplayTutorial());
    },
    clearErrors() {
      for (const action of [changelog, documentation, license, replay]) action.clearError();
    },
  };
}
