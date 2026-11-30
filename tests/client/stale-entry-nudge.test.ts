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
import { describe, expect, it, vi } from "vitest";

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
  planStaleEntryNudge({ ...base, nudgedForVersion: null, wizardOpened: false, ...over });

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

function setup(storage = mem()) {
  const push = vi.fn();
  const dismiss = vi.fn();
  const openWizard = vi.fn();
  const nudge = createStaleEntryNudge({ push, dismiss }, openWizard, storage);
  return { push, dismiss, openWizard, nudge, storage };
}

describe("planStaleEntryNudge", () => {
  it("pushes only when every condition holds", () => {
    expect(plan()).toBe(true);
    expect(plan({ clients: [] })).toBe(false);
    expect(plan({ pending: true })).toBe(false);
    expect(plan({ serverVersion: null })).toBe(false);
    expect(plan({ nudgedForVersion: "1.0.0" })).toBe(false);
    expect(plan({ suppressed: true })).toBe(false);
    expect(plan({ wizardOpened: true })).toBe(false);
    // Another version's mark does not hold this one.
    expect(plan({ nudgedForVersion: "0.9.0" })).toBe(true);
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

describe("App wiring", () => {
  it("clears the hook's re-check timer when App is destroyed", () => {
    const app = readFileSync(join(process.cwd(), "src/client/App.svelte"), "utf-8");
    expect(app).toContain("onDestroy(() => firstRun.dispose());");
  });
});
