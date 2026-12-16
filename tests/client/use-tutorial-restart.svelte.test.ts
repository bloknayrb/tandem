// @vitest-environment happy-dom
import { flushSync } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TUTORIAL_COMPLETED_KEY } from "../../src/shared/constants.js";
import type { Annotation } from "../../src/shared/types.js";

// createTutorial spins up a createCoworkStatus poller that registers onDestroy —
// illegal under $effect.root (no component instance). Stub it inert; the Cowork
// step is irrelevant to the replay re-arm this file tests.
vi.mock(import("../../src/client/hooks/useCoworkStatus.svelte.js"), () => ({
  createCoworkStatus: () => ({
    get status() {
      return null;
    },
    get error() {
      return null;
    },
    loading: false,
    refetch: vi.fn(async () => true),
  }),
}));

import { createTutorial } from "../../src/client/hooks/useTutorial.svelte.js";

/**
 * Mount-level test for restartTutorial (WS-E replay re-arm). Needs the Svelte
 * compiler (.svelte.test.ts) so `$effect.root` + the hook's runes work, plus
 * happy-dom for localStorage. The pure predicates live in use-tutorial.test.ts.
 */
describe("restartTutorial (replay re-arm)", () => {
  afterEach(() => {
    localStorage.clear();
  });

  it("clears the completed flag + re-activates on the welcome tab", () => {
    // A returning user who already completed the tutorial.
    localStorage.setItem(TUTORIAL_COMPLETED_KEY, "true");

    const dispose = $effect.root(() => {
      const tut = createTutorial(
        () => [],
        () => null,
        () => "welcome.md",
        () => [],
        () => new Set(),
      );
      flushSync();
      // Completed → not active despite welcome.md being the active tab.
      expect(tut.tutorialActive).toBe(false);

      tut.restartTutorial();
      flushSync();

      // Re-armed: the persisted flag is cleared and the checklist is active
      // again with every item unticked, so a full replay runs.
      expect(localStorage.getItem(TUTORIAL_COMPLETED_KEY)).toBeNull();
      expect(tut.tutorialActive).toBe(true);
      expect([tut.reviewed, tut.asked, tut.edited, tut.allDone]).toEqual([
        false,
        false,
        false,
        false,
      ]);
    });
    dispose();
  });

  /**
   * #2605: Replay resets the seeds to pending on the server. The route's HTTP
   * answer can arrive before the WebSocket update carrying the reset, and a
   * seed accepted earlier in this page load is still in `recentlyResolved`.
   */
  describe("after a replay that reset the seeds", () => {
    const SEED = "tutorial-suggest-1";
    const seed = (status: Annotation["status"]): Annotation =>
      ({
        id: SEED,
        author: "claude",
        type: "comment",
        audience: "outbound",
        status,
        content: "More precise verb choice",
        suggestedText: "streamline onboarding",
        range: { from: 0, to: 1 },
        timestamp: 1,
        rev: 1,
      }) as Annotation;

    function mount(initial: Annotation[], resolved: Set<string>) {
      let annotations = $state(initial);
      let recentlyResolved = $state(resolved);
      const tut = createTutorial(
        () => annotations,
        () => null,
        () => "welcome.md",
        () => [],
        () => recentlyResolved,
      );
      return {
        tut,
        setAnnotations: (next: Annotation[]) => {
          annotations = next;
        },
        setResolved: (next: Set<string>) => {
          recentlyResolved = next;
        },
      };
    }

    it("the pre-reset accepted seed does not tick 'Accept or dismiss'", () => {
      const dispose = $effect.root(() => {
        // Accepted earlier in this page load; the reset has not arrived yet.
        const m = mount([seed("accepted")], new Set([SEED]));
        m.tut.restartTutorial([SEED]);
        flushSync();
        expect(m.tut.reviewed).toBe(false);
      });
      dispose();
    });

    it("re-accepting the reset seed ticks it, though its id was already resolved", () => {
      const dispose = $effect.root(() => {
        const m = mount([seed("accepted")], new Set([SEED]));
        m.tut.restartTutorial([SEED]);
        flushSync();
        // The reset arrives.
        m.setAnnotations([seed("pending")]);
        flushSync();
        expect(m.tut.reviewed).toBe(false);
        // The user accepts it again; the id is still in the set from before.
        m.setAnnotations([seed("accepted")]);
        m.setResolved(new Set([SEED]));
        flushSync();
        expect(m.tut.reviewed).toBe(true);
      });
      dispose();
    });

    it("a reset that arrived before the route answered is seen, so the next accept ticks", () => {
      const dispose = $effect.root(() => {
        // Mid-checklist, nothing reviewed: the WebSocket reset has already landed, so the
        // restart changes no state the effects read and neither re-runs.
        const m = mount([seed("pending")], new Set());
        flushSync();
        m.tut.restartTutorial([SEED]);
        flushSync();
        expect(m.tut.reviewed).toBe(false);
        m.setAnnotations([seed("accepted")]);
        m.setResolved(new Set([SEED]));
        flushSync();
        expect(m.tut.reviewed).toBe(true);
      });
      dispose();
    });

    it("Claude resolving the reset seed, or its text being deleted, does not tick it", () => {
      for (const after of [
        { ...seed("accepted"), resolvedBy: "claude" },
        { ...seed("dismissed"), dismissReason: "text-deleted" },
      ] as Annotation[]) {
        const dispose = $effect.root(() => {
          const m = mount([seed("accepted")], new Set([SEED]));
          m.tut.restartTutorial([SEED]);
          m.setAnnotations([seed("pending")]);
          flushSync();
          m.setAnnotations([after]);
          flushSync();
          expect(m.tut.reviewed).toBe(false);
        });
        dispose();
      }
    });
  });
});
