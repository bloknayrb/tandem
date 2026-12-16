import type { Editor } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import {
  COWORK_ENABLED,
  TUTORIAL_ANNOTATION_PREFIX,
  TUTORIAL_COMPLETED_KEY,
  TUTORIAL_PROGRESS_KEY,
} from "../../shared/constants.js";
import { type Annotation, type ChatMessage, isReviewTarget } from "../../shared/types.js";
import {
  isTauriRuntime,
  readCoworkOnboardingSkipped,
  shouldShowCoworkOnboarding,
} from "../cowork/cowork-helpers.js";
import { AUTHORSHIP_ORIGIN_META } from "../editor/extensions/authorship.js";
import type { CoworkStatus } from "../types.js";
import { createCoalescingTick } from "../utils/coalescing-tick.js";
import { createCoworkStatus } from "./useCoworkStatus.svelte.js";

export interface TutorialState {
  readonly tutorialActive: boolean;
  /** "Accept or dismiss a comment from Claude" — ticked. */
  readonly reviewed: boolean;
  /** "Ask Claude something" — ticked. */
  readonly asked: boolean;
  /** "Make an edit" — ticked. */
  readonly edited: boolean;
  /** Show the Cowork row: part of this run and not yet done (dark while `COWORK_ENABLED` is false). */
  readonly showCowork: boolean;
  /** Every item ticked and the Cowork status settled: the strip shows "You're ready!". */
  readonly allDone: boolean;
  readonly coworkStatus: CoworkStatus | null;
  dismissTutorial: () => void;
  completeCowork: () => void;
  /** Re-arm the checklist for replay: clears the completed flag and every tick.
   *  The caller must first have run `POST /api/replay-tutorial` (#2605), which
   *  opens welcome.md (so the basename gate re-activates) and resets the seeds
   *  to pending; `resetSeedIds` is that route's answer. */
  restartTutorial: (resetSeedIds?: readonly string[]) => void;
}

function clearCompleted(): void {
  try {
    localStorage.removeItem(TUTORIAL_COMPLETED_KEY);
  } catch {
    // Storage unavailable — the in-memory reset below still re-arms this session
  }
}

function readCompleted(): boolean {
  try {
    return localStorage.getItem(TUTORIAL_COMPLETED_KEY) === "true";
  } catch {
    return false;
  }
}

/**
 * True iff the annotation is authored by the user AND is not a tutorial seed.
 *
 * Load-bearing: used by the "Ask Claude something" tick. A tutorial-seeded
 * annotation must NOT trip this predicate even though tutorial seeds carry
 * `author="user"` (the note, per ADR-027, and since #1725 the highlight). The
 * `TUTORIAL_ANNOTATION_PREFIX` marker is the ONLY thing distinguishing a seed
 * from a real user annotation — renaming that constant without updating this
 * predicate silently re-introduces the auto-tick bug from PR #621 PR-A2b.
 */
export function isNonTutorialUserAnnotation(a: Annotation): boolean {
  return a.author === "user" && !a.id.startsWith(TUTORIAL_ANNOTATION_PREFIX);
}

/**
 * A user annotation that reaches Claude: a non-tutorial outbound comment —
 * the server's `isClaudeFacing` rule (`audience === "outbound"`, never the
 * looser `!== "private"`). A note is never shown to Claude (ADR-027), so
 * making one is not asking Claude anything.
 */
function isQuestionForClaude(a: Annotation): boolean {
  return isNonTutorialUserAnnotation(a) && a.type === "comment" && a.audience === "outbound";
}

interface Progress {
  reviewed: boolean;
  asked: boolean;
  edited: boolean;
}

function readProgress(): Progress {
  const none = { reviewed: false, asked: false, edited: false };
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(TUTORIAL_PROGRESS_KEY) ?? "null");
    if (typeof raw !== "object" || raw === null) return none;
    const p = raw as Record<string, unknown>;
    return { reviewed: p.reviewed === true, asked: p.asked === true, edited: p.edited === true };
  } catch {
    return none;
  }
}

function writeProgress(p: Progress): void {
  try {
    localStorage.setItem(TUTORIAL_PROGRESS_KEY, JSON.stringify(p));
  } catch {
    // Storage unavailable — ticks last for this page load only
  }
}

function clearProgress(): void {
  try {
    localStorage.removeItem(TUTORIAL_PROGRESS_KEY);
  } catch {
    // Storage unavailable — the in-memory reset still re-arms this session
  }
}

function writeCompleted(): void {
  try {
    localStorage.setItem(TUTORIAL_COMPLETED_KEY, "true");
  } catch {
    // Storage unavailable — tutorial will reappear next session
  }
}

/**
 * The first-run getting-started checklist (#1711).
 *
 * Three independent items, each ticked only by the real action, in any order:
 * accept or dismiss an annotation, ask Claude something, make an edit. There is
 * no Next button — the 4-step card it replaced was clicked through without
 * being read. When every item is ticked (and the Cowork row, if present, is
 * done) the checklist reports `allDone`, and completes itself 3 s later.
 *
 * Accepts getter functions for reactive inputs.
 */
export function createTutorial(
  getAnnotations: () => Annotation[],
  getEditor: () => Editor | null,
  getActiveTabFileName: () => string | undefined,
  getChatMessages: () => ChatMessage[],
  getRecentlyResolved: () => ReadonlySet<string>,
): TutorialState {
  let completed = $state(readCompleted());
  // Saved, so a reload or desktop restart mid-checklist keeps what is done:
  // the signals below are page-load state and cannot all be re-earned.
  const saved = readProgress();
  let reviewed = $state(saved.reviewed);
  let asked = $state(saved.asked);
  let edited = $state(saved.edited);
  let coworkDone = $state(false);
  // The baseline for the chat and annotation terms of "Ask Claude something".
  // Set here and in `restartTutorial`, never from an effect: an arming effect
  // that ran after the `asked` effect in the same flush would leave it at 0,
  // and every earlier chat message would tick the item (#1965). Plain `let`,
  // so reading it adds no dependency.
  let armedAt = Date.now();
  // Every id in `recentlyResolved` when the checklist was (re)armed. That set
  // has no time-based expiry — an entry leaves it only through the Undo paths — so this
  // is every resolve the user made earlier in this page load. Plain `let`, like
  // `armedAt`.
  let resolvedAtArm: ReadonlySet<string> = new Set();
  // Seeds a replay reset to pending (#2605), and which of them this hook has
  // since SEEN pending. Until a reset seed is seen pending, the state on this
  // tab is the pre-reset one: the route's HTTP answer can beat the WebSocket
  // update carrying the reset, and a seed accepted earlier in this page load is
  // still in `recentlyResolved`. So neither the accept from before the replay
  // nor the stale accepted record may tick "Accept or dismiss". Plain values,
  // like `armedAt`; `seenPending` only grows between restarts, so the order in
  // which the two effects below record into it does not matter.
  let awaitingReset: ReadonlySet<string> = new Set();
  const seenPending = new Set<string>();
  const notePending = (annotations: readonly Annotation[]): void => {
    if (seenPending.size === awaitingReset.size) return; // nothing left to see (or no replay)
    for (const a of annotations) {
      if (a.status === "pending" && awaitingReset.has(a.id)) seenPending.add(a.id);
    }
  };
  const resetNotYetSeen = (id: string): boolean => awaitingReset.has(id) && !seenPending.has(id);
  // A reset seed that a user resolved again since it was seen pending (on this tab or another
  // window of theirs: the record carries no tab): not Claude, not the text-deleted
  // dismiss, and not a re-created note or highlight, which is the user's own (#2360).
  const resolvedByUserAgain = (seed: Annotation | undefined): boolean =>
    seed !== undefined &&
    seed.author !== "user" &&
    seed.status !== "pending" &&
    seed.resolvedBy !== "claude" &&
    seed.dismissReason !== "text-deleted";
  const coworkSkipped = readCoworkOnboardingSkipped();

  const isWelcome = $derived(getActiveTabFileName() === "welcome.md");
  const tutorialActive = $derived(!completed && isWelcome);

  // One value feeds all three readers below. While Cowork ships dark the
  // poller never runs, so a `coworkStatusSettled` still keyed on Tauri alone
  // would wait forever on a status that cannot arrive and the desktop
  // checklist would never complete.
  const cowork = COWORK_ENABLED && isTauriRuntime();

  // Cowork row eligibility — part of `allDone` when present.
  const coworkState = createCoworkStatus(() => cowork && tutorialActive);

  const coworkStatusSettled = $derived(
    !cowork || coworkState.status !== null || coworkState.error !== null,
  );
  const includeCoworkStep = $derived(
    cowork && shouldShowCoworkOnboarding(coworkState.status, coworkSkipped),
  );
  const allDone = $derived(
    coworkStatusSettled && reviewed && asked && edited && (!includeCoworkStep || coworkDone),
  );

  // "Accept or dismiss a comment from Claude": the user resolved an annotation.
  // `useAnnotationReview`'s `recentlyResolved` is that signal: every Accept or
  // Dismiss the user makes (card, keyboard, bulk, reply suggestion) adds to it,
  // and nothing else does — not Claude's `tandem_resolveAnnotation`. A seed a
  // replay reset (#2605) ticks only once it has been seen pending and is
  // resolved again, so the accept from before the replay does not count. The set is App-level, not
  // per-document, and an entry leaves it only through the Undo paths, so a resolve made
  // on another tab earlier in this page load ticks this once welcome.md is
  // active. It is also page-load state: after a reload it starts empty.
  $effect(() => {
    if (!tutorialActive || reviewed) return;
    // Read the set first and bail while it is empty, so this effect does not
    // subscribe to (and re-map) every annotation change before any resolve.
    const resolved = getRecentlyResolved();
    if (resolved.size === 0) return;
    const annotations = getAnnotations();
    notePending(annotations);
    const live = new Map(annotations.map((a) => [a.id, a]));
    for (const id of resolved) {
      if (resetNotYetSeen(id)) continue;
      if (awaitingReset.has(id)) {
        // Reset, seen pending since: its id is still in the set from the resolve before the
        // replay, so the set cannot tell a new resolve apart. Read the record instead: only a
        // user's resolve of it on this tab ticks, not Claude's, not the text-deleted dismiss,
        // and not a record this tab no longer holds.
        if (resolvedByUserAgain(live.get(id))) {
          reviewed = true;
          return;
        }
        continue;
      }
      // The user resolving their OWN comment (#2360) is not reviewing Claude's.
      // Keyed on user + dismissed, the only state Resolve produces, so a user's
      // ACCEPT of a Claude reply rewrite on their own comment still ticks. An id
      // not on this tab (a cross-tab resolve, per the contract above) is not
      // found here and ticks as before.
      const a = live.get(id);
      if (a?.author === "user" && a.status === "dismissed") continue;
      if (!resolvedAtArm.has(id)) {
        reviewed = true;
        return;
      }
    }
  });

  // Nothing left to review: welcome.md's Claude seeds are all resolved, at
  // least one of them by the user. The injector skips ids already in the map,
  // so without this a reload without saved progress leaves an item no action
  // can tick. After a replay (which resets the seeds, #2605) it waits until
  // every reset seed has been seen pending, so the pre-reset state this tab may
  // still hold when the route answers cannot tick it at once. The old
  // card counted resolved seeds the same way. Claude's resolves are stamped
  // `resolvedBy: "claude"` (#1770); a user's resolve of a pending record has no
  // stamp. Residuals: seeds Claude resolved before #1770 carry no stamp and
  // read as the user's, and if Claude resolved every seed this never fires
  // (× still closes the checklist).
  $effect(() => {
    if (!tutorialActive || reviewed) return;
    const annotations = getAnnotations();
    notePending(annotations);
    const seeds = annotations.filter(
      (a) => a.id.startsWith(TUTORIAL_ANNOTATION_PREFIX) && isReviewTarget(a),
    );
    if (
      seeds.length > 0 &&
      !seeds.some((a) => resetNotYetSeen(a.id)) &&
      seeds.every((a) => a.status !== "pending") &&
      // A seed whose text the user deleted was not reviewed either.
      seeds.some((a) => a.resolvedBy !== "claude" && a.dismissReason !== "text-deleted")
    ) {
      reviewed = true;
    }
  });

  $effect(() => {
    if (!tutorialActive) return;
    writeProgress({ reviewed, asked, edited });
  });

  // "Ask Claude something": a question comment (see isQuestionForClaude) or a
  // chat message the user sent after arming (#1965). The `timestamp > armedAt`
  // terms are required, not a refinement: chat is durable and app-global (the
  // session manager snapshots and restores Y_MAP_CHAT, `useChatState`
  // repopulates from the ctrl Y.Doc on connect, and `documentId` is optional),
  // `restartTutorial` cannot clear chat history, and a replay keeps every
  // annotation on welcome.md — so without them a replay ticks this at once.
  // Both timestamps are the browser's `Date.now()`, like `armedAt`.
  $effect(() => {
    if (!tutorialActive || asked) return;
    if (
      getAnnotations().some((a) => isQuestionForClaude(a) && a.timestamp > armedAt) ||
      getChatMessages().some((m) => m.author === "user" && m.timestamp > armedAt)
    ) {
      asked = true;
    }
  });

  // "Make an edit": a focused, local, user-authored change. Skipped:
  // - ySync-tagged transactions — a remote change, including Claude's
  //   `tandem_edit`, which Tiptap reports through the same `update` event;
  // - Claude-authored local writes — accepting a suggestion applies it as a
  //   local transaction tagged `AUTHORSHIP_ORIGIN_META: "claude"` (#1388), and
  //   that accept is pressed from inside the editor, so focus alone would let
  //   it tick this item too.
  // The `$state` write is deferred through a coalescing tick: never write
  // `$state` synchronously from a Tiptap event handler (src/client/CLAUDE.md).
  const markEdited = createCoalescingTick(() => {
    if (tutorialActive && !edited) edited = true;
  });
  $effect(() => {
    if (!tutorialActive || edited) return;
    const editor = getEditor();
    if (!editor) return;

    const handler = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged) return;
      if (transaction.getMeta(ySyncPluginKey)) return;
      if (transaction.getMeta(AUTHORSHIP_ORIGIN_META) === "claude") return;
      if (!editor.isFocused) return;
      markEdited();
    };

    editor.on("update", handler);
    return () => {
      editor.off("update", handler);
    };
  });

  // Every item ticked: show "You're ready!" for 3 s, then complete.
  $effect(() => {
    if (!tutorialActive || !allDone) return;
    const timer = setTimeout(() => {
      writeCompleted();
      clearProgress();
      completed = true;
    }, 3000);
    return () => clearTimeout(timer);
  });

  const dismissTutorial = () => {
    writeCompleted();
    clearProgress();
    completed = true;
  };

  const completeCowork = () => {
    coworkDone = true;
  };

  const restartTutorial = (resetSeedIds: readonly string[] = []) => {
    awaitingReset = new Set(resetSeedIds);
    seenPending.clear();
    clearCompleted();
    clearProgress();
    completed = false;
    reviewed = false;
    asked = false;
    edited = false;
    coworkDone = false;
    armedAt = Date.now();
    resolvedAtArm = new Set(getRecentlyResolved());
    // The reset usually reaches this tab over the WebSocket before the route answers, and then
    // nothing above re-runs to see it; record what this tab already holds.
    notePending(getAnnotations());
  };

  return {
    get tutorialActive() {
      return tutorialActive;
    },
    get reviewed() {
      return reviewed;
    },
    get asked() {
      return asked;
    },
    get edited() {
      return edited;
    },
    get showCowork() {
      return includeCoworkStep && !coworkDone;
    },
    get allDone() {
      return allDone;
    },
    get coworkStatus() {
      return coworkState.status;
    },
    dismissTutorial,
    completeCowork,
    restartTutorial,
  };
}
