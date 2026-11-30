/**
 * #1610 PR 2 — the one-time "Review setup" nudge. The rule (seventh cloud
 * review, simplified): the toast is pushed at most once per version, and only
 * on a settled, non-empty list, unmarked, unsuppressed, in a page where the
 * wizard has not been opened at all. Only a push marks the version. App is
 * never mounted in tests, so the decision is the pure `planStaleEntryNudge`,
 * and the effect's body is `createStaleEntryNudge`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createStaleEntryNudge,
  type NudgeUpdateInput,
  planStaleEntryNudge,
  STALE_ENTRY_NUDGED_KEY,
  type StaleEntryNudgeInput,
} from "../../src/client/utils/stale-entry-nudge";

const base: NudgeUpdateInput = {
  clients: ["claude-desktop"],
  pending: false,
  serverVersion: "1.0.0",
  wizardShowing: false,
  suppressed: false,
};
const plan = (over: Partial<StaleEntryNudgeInput> = {}) =>
  planStaleEntryNudge({ ...base, marked: false, wizardOpened: false, visible: true, ...over });

function mem(initial: string | null = null, throws = false) {
  let value = initial;
  return {
    getItem: vi.fn((k: string) => {
      if (throws) throw new Error("SecurityError");
      return k === STALE_ENTRY_NUDGED_KEY ? value : null;
    }),
    setItem: vi.fn((k: string, v: string) => {
      if (throws) throw new Error("SecurityError");
      if (k === STALE_ENTRY_NUDGED_KEY) value = v;
    }),
    get value() {
      return value;
    },
  };
}

// Each nudge adds a `visibilitychange` listener to the shared document; dispose
// them all so one test's visibility event never re-runs another test's nudge.
const created: { dispose: () => void }[] = [];
afterEach(() => {
  for (const n of created.splice(0)) n.dispose();
});

function setup(storage = mem()) {
  const push = vi.fn();
  const dismiss = vi.fn();
  const openWizard = vi.fn();
  const refresh = vi.fn();
  const nudge = createStaleEntryNudge({ push, dismiss }, openWizard, refresh, storage);
  created.push(nudge);
  return { push, dismiss, openWizard, refresh, nudge, storage };
}

describe("planStaleEntryNudge", () => {
  it("pushes only when every condition holds", () => {
    expect(plan()).toBe(true);
    expect(plan({ clients: [] })).toBe(false);
    expect(plan({ pending: true })).toBe(false);
    expect(plan({ serverVersion: null })).toBe(false);
    expect(plan({ marked: true })).toBe(false);
    expect(plan({ suppressed: true })).toBe(false);
    expect(plan({ wizardOpened: true })).toBe(false);
    expect(plan({ visible: false })).toBe(false);
  });
});

describe("createStaleEntryNudge", () => {
  it("pushes one info toast naming the clients, once, and marks the version", () => {
    const { push, openWizard, nudge, storage } = setup();
    nudge.update({ ...base, clients: ["claude-desktop", "claude-code"] });
    nudge.update(base);
    expect(push).toHaveBeenCalledTimes(1);
    const [n, action] = push.mock.calls[0];
    expect(n).toMatchObject({ type: "integration-stale", severity: "info" });
    expect(typeof n.id).toBe("string");
    expect(typeof n.timestamp).toBe("number");
    expect(n.message).toContain("Claude Desktop and Claude Code");
    // Apply rewrites every ticked card: the toast promises nothing about them.
    expect(n.message).not.toMatch(/left alone/);
    expect(n.message).toMatch(/edited by hand aren't named/);
    expect(action).toMatchObject({ label: "Review setup", stay: true });
    action.onClick();
    expect(openWizard).toHaveBeenCalledTimes(1);
    expect(storage.value).toBe("1.0.0");
  });

  it("never pushes on a pending answer", () => {
    const { push, nudge, storage } = setup();
    nudge.update({ ...base, pending: true });
    expect(push).not.toHaveBeenCalled();
    expect(storage.value).toBeNull();
  });

  it("no toast after any wizard open this page, and the version is not marked", () => {
    const { push, nudge, storage } = setup();
    nudge.update({ ...base, clients: [], pending: true, wizardShowing: true }); // opened early
    nudge.update({ ...base, wizardShowing: true }); // the list arrives while open
    nudge.update(base); // closed, Apply or not
    expect(push).not.toHaveBeenCalled();
    // The next launch decides on fresh data: empty after an Apply, still named
    // (and unmarked) if the user closed without one.
    expect(storage.value).toBeNull();
  });

  it("dismisses its toast when the wizard opens (Review setup, or any other way)", () => {
    const { push, dismiss, nudge } = setup();
    nudge.update(base);
    nudge.update({ ...base, wizardShowing: true });
    expect(dismiss).toHaveBeenCalledWith(push.mock.calls[0][0].id);
  });

  it("respects a version marked in an earlier page load", () => {
    const { push, nudge } = setup(mem("1.0.0"));
    nudge.update(base);
    expect(push).not.toHaveBeenCalled();
  });

  it("re-reads the mark before pushing (another tab may have pushed)", () => {
    const storage = mem();
    const { push, nudge } = setup(storage);
    storage.setItem(STALE_ENTRY_NUDGED_KEY, "1.0.0");
    nudge.update(base);
    expect(push).not.toHaveBeenCalled();
  });

  it("remembers in memory when storage throws, so it is not re-shown at once", () => {
    const { push, nudge } = setup(mem(null, true));
    nudge.update(base);
    nudge.update(base);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("holds while suppressed, then pushes once the hold lifts", () => {
    const { push, nudge } = setup();
    nudge.update({ ...base, suppressed: true });
    expect(push).not.toHaveBeenCalled();
    nudge.update(base);
    expect(push).toHaveBeenCalledTimes(1);
  });
});

// Eighth cloud review.
describe("eighth review", () => {
  // Item 1: reading the global itself can throw (storage blocked); App must
  // still start.
  it("starts when reading the localStorage global throws", () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError");
      },
    });
    try {
      const push = vi.fn();
      const nudge = createStaleEntryNudge({ push, dismiss: vi.fn() }, vi.fn());
      created.push(nudge);
      nudge.update(base);
      nudge.update(base);
      expect(push).toHaveBeenCalledTimes(1); // the in-memory mark holds
    } finally {
      if (saved) Object.defineProperty(globalThis, "localStorage", saved);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  // Item 2: setItem throws (quota) while getItem still answers an older mark.
  it("pushes once when the write fails and an older version is stored", () => {
    let stored: string | null = "0.9.0";
    const storage = {
      getItem: () => stored,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    const { push, nudge } = setup(storage as never);
    nudge.update(base);
    nudge.update(base);
    nudge.update(base);
    expect(push).toHaveBeenCalledTimes(1);
    stored = null;
  });

  // Item 4: the one push per version is not spent in a tab nobody is looking at.
  it("waits until the page is visible, then re-reads the list before pushing", () => {
    const state = { v: "hidden" as DocumentVisibilityState };
    const spy = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => state.v);
    try {
      const { push, refresh, nudge, storage } = setup();
      nudge.update(base);
      expect(push).not.toHaveBeenCalled();
      expect(storage.value).toBeNull();
      state.v = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      // Tenth review: the list held while hidden is not replayed; a fresh read
      // is asked for, and its answer (App's effect) is what can push.
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(push).not.toHaveBeenCalled();
      nudge.update(base); // the fresh answer still names the client
      expect(push).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not push on becoming visible when the fresh list names no client", () => {
    const state = { v: "hidden" as DocumentVisibilityState };
    const spy = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => state.v);
    try {
      const { push, refresh, nudge } = setup();
      nudge.update(base); // held while hidden
      state.v = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      expect(refresh).toHaveBeenCalledTimes(1);
      nudge.update({ ...base, clients: [] }); // brought up to date meanwhile
      expect(push).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("App wiring", () => {
  it("clears the hook's re-check timer and the nudge's listener when App is destroyed", () => {
    const app = readFileSync(join(process.cwd(), "src/client/App.svelte"), "utf-8");
    expect(app).toMatch(
      /onDestroy\(\(\) => \[firstRun, staleEntryNudge\]\.forEach\(\(x\) => x\.dispose\(\)\)\);/,
    );
  });
});
