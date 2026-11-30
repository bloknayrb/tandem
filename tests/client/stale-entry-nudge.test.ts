/**
 * #1610 PR 2 — the one-time "Review setup" nudge: when the server says a
 * client holds a Tandem entry an older version wrote, one toast per server
 * version offers the wizard. App is never mounted in tests, so the decision is
 * the pure `planStaleEntryNudge`, and the effect's body is `createStaleEntryNudge`.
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
  serverVersion: "1.0.0",
  wizardShowing: false,
  suppressed: false,
  gen: 0,
};
const plan = (over: Partial<StaleEntryNudgeInput> = {}) =>
  planStaleEntryNudge({
    ...base,
    nudgedForVersion: null,
    openedAfterNamed: true,
    waitingForFresh: false,
    ...over,
  });

describe("planStaleEntryNudge", () => {
  it("pushes once for a version, then not again", () => {
    expect(plan()).toEqual({ push: true, mark: true });
    expect(plan({ nudgedForVersion: "1.0.0" })).toEqual({ push: false, mark: false });
    // A new server version nudges again.
    expect(plan({ nudgedForVersion: "0.9.0" })).toEqual({ push: true, mark: true });
  });

  it("does not push with nothing stale, or before the server version is known", () => {
    expect(plan({ clients: [] })).toEqual({ push: false, mark: false });
    expect(plan({ serverVersion: null })).toEqual({ push: false, mark: false });
  });

  it("holds while the walkthrough, a closed-this-launch wizard or the model window suppress it (M1)", () => {
    // Held, not spent: it may still show later in this version.
    expect(plan({ suppressed: true })).toEqual({ push: false, mark: false });
  });

  it("marks the version on a wizard open once clients are named, so closing it does not nudge (B3)", () => {
    // Open (auto or manual) with the list unchanged: the user has seen the
    // wizard, which shows the same entries.
    expect(plan({ wizardShowing: true })).toEqual({ push: false, mark: true });

    // Then the wizard closes, the list unchanged: already marked, no push.
    expect(plan({ nudgedForVersion: "1.0.0" })).toEqual({ push: false, mark: false });
  });

  // Cloud review of 73a82e23, item 2: B3 means "opened the wizard after being
  // told about stale clients" — nothing else spends the version.
  it("does not spend the version on a wizard open with nothing named yet", () => {
    // The server names nothing while its check is pending (or nothing is stale).
    expect(plan({ wizardShowing: true, clients: [] })).toEqual({ push: false, mark: false });
  });

  it("does not spend the version on the walkthrough's wizard (Keep rewrites nothing)", () => {
    expect(plan({ wizardShowing: true, suppressed: true })).toEqual({ push: false, mark: false });
  });
});

describe("createStaleEntryNudge", () => {
  function storage(initial: string | null = null, throws = false) {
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

  it("pushes one info toast naming the clients, whose action opens the wizard", () => {
    const push = vi.fn();
    const openWizard = vi.fn();
    const store = storage();
    const nudge = createStaleEntryNudge(
      { push, dismiss: vi.fn(), dismissActivity: vi.fn() },
      openWizard,
      { storage: store },
    );
    nudge.update({ ...base, clients: ["claude-desktop", "claude-code"] });
    expect(push).toHaveBeenCalledTimes(1);
    const [n, action] = push.mock.calls[0];
    expect(n).toMatchObject({
      type: "integration-stale",
      severity: "info",
      dedupKey: "integration-stale:1.0.0",
    });
    expect(typeof n.id).toBe("string");
    expect(typeof n.timestamp).toBe("number");
    expect(n.message).toContain("Claude Desktop and Claude Code");
    expect(action).toMatchObject({ label: "Review setup", stay: true });
    action.onClick();
    expect(openWizard).toHaveBeenCalledTimes(1);
    expect(store.value).toBe("1.0.0");
    // The same version again: nothing.
    nudge.update(base);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("respects a version already nudged in an earlier page load", () => {
    const push = vi.fn();
    createStaleEntryNudge({ push, dismiss: vi.fn(), dismissActivity: vi.fn() }, vi.fn(), {
      storage: storage("1.0.0"),
    }).update(base);
    expect(push).not.toHaveBeenCalled();
  });

  it("remembers in memory when storage throws, so it is not re-shown at once", () => {
    const push = vi.fn();
    const nudge = createStaleEntryNudge(
      { push, dismiss: vi.fn(), dismissActivity: vi.fn() },
      vi.fn(),
      {
        storage: storage(null, true),
      },
    );
    nudge.update(base);
    nudge.update(base);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("a wizard open marks the version, and its close then pushes nothing (B3)", () => {
    const push = vi.fn();
    const store = storage();
    const nudge = createStaleEntryNudge(
      { push, dismiss: vi.fn(), dismissActivity: vi.fn() },
      vi.fn(),
      { storage: store },
    );
    nudge.update({ ...base, wizardShowing: true });
    expect(store.value).toBe("1.0.0");
    nudge.update({ ...base, wizardShowing: false });
    expect(push).not.toHaveBeenCalled();
  });

  it("takes another tab's nudge for this version, so this tab does not toast too", () => {
    const push = vi.fn();
    const nudge = createStaleEntryNudge(
      { push, dismiss: vi.fn(), dismissActivity: vi.fn() },
      vi.fn(),
      {
        storage: storage(),
      },
    );
    nudge.onStorage({ key: STALE_ENTRY_NUDGED_KEY, newValue: "1.0.0" } as StorageEvent);
    nudge.update(base);
    expect(push).not.toHaveBeenCalled();
    // An unrelated key changes nothing.
    const other = createStaleEntryNudge(
      { push, dismiss: vi.fn(), dismissActivity: vi.fn() },
      vi.fn(),
      {
        storage: storage(),
      },
    );
    other.onStorage({ key: "something-else", newValue: "1.0.0" } as StorageEvent);
    other.update(base);
    expect(push).toHaveBeenCalledTimes(1);
  });
});

// Second cloud review, item 5: the toast stays (`stay: true`), so it is taken
// down once the user opens the wizard, or another tab has handled the version.
describe("the shown toast is dismissed", () => {
  const mem = () => {
    let v: string | null = null;
    return { getItem: () => v, setItem: (_k: string, x: string) => void (v = x) };
  };

  it("when the wizard opens", () => {
    const push = vi.fn();
    const dismiss = vi.fn();
    const nudge = createStaleEntryNudge({ push, dismiss, dismissActivity: vi.fn() }, vi.fn(), {
      storage: mem(),
    });
    nudge.update(base);
    const id = push.mock.calls[0][0].id;
    nudge.update({ ...base, wizardShowing: true });
    expect(dismiss).toHaveBeenCalledWith(id);
    // Once.
    nudge.update({ ...base, wizardShowing: true });
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it("when another tab marks the version", () => {
    const push = vi.fn();
    const dismiss = vi.fn();
    const nudge = createStaleEntryNudge({ push, dismiss, dismissActivity: vi.fn() }, vi.fn(), {
      storage: mem(),
    });
    nudge.update(base);
    nudge.onStorage({ key: STALE_ENTRY_NUDGED_KEY, newValue: "1.0.0" });
    expect(dismiss).toHaveBeenCalledWith(push.mock.calls[0][0].id);
  });
});

// Third cloud review.
describe("third review", () => {
  const mem = (initial: string | null = null) => {
    let v = initial;
    return {
      getItem: () => v,
      setItem: (_k: string, x: string) => void (v = x),
      set: (x: string) => void (v = x),
    };
  };
  const named = { ...base, clients: ["claude-desktop" as const] };

  // Fifth review item 1, replacing the "seen while open" rule: a wizard marks
  // the version only if it OPENED with clients named (its detection then
  // carried the currency). Any other close refetches first, and decides on the
  // fresh list.
  it("round 4: opened early, list arrives, Apply, close: the fresh list is empty, no toast", () => {
    const push = vi.fn();
    const refetch = vi.fn();
    const store = mem();
    const nudge = createStaleEntryNudge(
      { push, dismiss: vi.fn(), dismissActivity: vi.fn() },
      vi.fn(),
      {
        storage: store,
        refetch,
      },
    );
    nudge.update({ ...named, clients: [], wizardShowing: true }); // opened while pending
    nudge.update({ ...named, wizardShowing: true }); // a re-check names Claude Desktop
    expect(store.getItem()).toBeNull(); // not marked: the cards had no currency
    nudge.update({ ...named, wizardShowing: false }); // (Apply ran) closed
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled(); // waiting for the fresh list
    nudge.update({ ...named, clients: [], gen: 1 }); // fresh: nothing stale
    expect(push).not.toHaveBeenCalled();
  });

  it("round 5: opened early, list arrives, close without Apply: the toast shows once", () => {
    const push = vi.fn();
    const refetch = vi.fn();
    const nudge = createStaleEntryNudge(
      { push, dismiss: vi.fn(), dismissActivity: vi.fn() },
      vi.fn(),
      {
        storage: mem(),
        refetch,
      },
    );
    nudge.update({ ...named, clients: [], wizardShowing: true });
    nudge.update({ ...named, wizardShowing: true });
    nudge.update({ ...named, wizardShowing: false });
    expect(push).not.toHaveBeenCalled(); // still waiting
    nudge.update({ ...named, gen: 1 }); // fresh: still stale, unmarked
    nudge.update({ ...named, gen: 1 });
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("a wizard opened after clients were named spends it", () => {
    const push = vi.fn();
    const store = mem();
    const nudge = createStaleEntryNudge(
      { push, dismiss: vi.fn(), dismissActivity: vi.fn() },
      vi.fn(),
      { storage: store },
    );
    nudge.update({ ...named, wizardShowing: true });
    expect(store.getItem()).toBe("1.0.0");
    nudge.update(named);
    expect(push).not.toHaveBeenCalled();
  });

  // Item 2: Apply rewrites every ticked card, so the toast promises nothing about them.
  it("does not promise that a hand-edited entry is left alone", () => {
    const push = vi.fn();
    createStaleEntryNudge({ push, dismiss: vi.fn(), dismissActivity: vi.fn() }, vi.fn(), {
      storage: mem(),
    }).update(named);
    const message: string = push.mock.calls[0][0].message;
    expect(message).not.toMatch(/left alone/);
    expect(message).toMatch(/edited by hand aren't named/);
  });

  // Item 4: another tab marked the version before its storage event arrived.
  it("re-reads the mark before pushing", () => {
    const push = vi.fn();
    const store = mem();
    const nudge = createStaleEntryNudge(
      { push, dismiss: vi.fn(), dismissActivity: vi.fn() },
      vi.fn(),
      { storage: store },
    );
    store.set("1.0.0");
    nudge.update(named);
    expect(push).not.toHaveBeenCalled();
  });

  // Fourth review item 6: a write for another version adds to what this tab
  // knows was handled; it never replaces the version this tab loaded.
  it("keeps the version it loaded as handled when another tab writes an older one", () => {
    const push = vi.fn();
    const store = mem("1.0.0"); // nudged in an earlier session
    const nudge = createStaleEntryNudge(
      { push, dismiss: vi.fn(), dismissActivity: vi.fn() },
      vi.fn(),
      { storage: store },
    );
    store.set("0.9.0"); // a stale tab, still on a 0.9.0 answer, marks its version
    nudge.onStorage({ key: STALE_ENTRY_NUDGED_KEY, newValue: "0.9.0" });
    nudge.update(named);
    expect(push).not.toHaveBeenCalled();
  });

  // Item 5: a write naming another version neither takes this toast down nor
  // makes this tab show it again.
  it("ignores another tab's write for a different version", () => {
    const push = vi.fn();
    const dismiss = vi.fn();
    const store = mem();
    const nudge = createStaleEntryNudge({ push, dismiss, dismissActivity: vi.fn() }, vi.fn(), {
      storage: store,
    });
    nudge.update(named);
    store.set("0.9.0");
    nudge.onStorage({ key: STALE_ENTRY_NUDGED_KEY, newValue: "0.9.0" });
    expect(dismiss).not.toHaveBeenCalled();
    nudge.update(named);
    expect(push).toHaveBeenCalledTimes(1);
  });
});

// Sixth review item 4: the tray row outlives the toast; once a fresh fetch
// says nothing is stale for that version, it goes too.
describe("the tray row", () => {
  it("is dismissed when a later fetch names nothing for its version", () => {
    const push = vi.fn();
    const dismissActivity = vi.fn();
    let v: string | null = null;
    const storage = { getItem: () => v, setItem: (_k: string, x: string) => void (v = x) };
    const nudge = createStaleEntryNudge({ push, dismiss: vi.fn(), dismissActivity }, vi.fn(), {
      storage,
    });
    nudge.update(base); // pushed at gen 0
    const id = push.mock.calls[0][0].id;
    expect(push.mock.calls[0][0].dedupKey).toBe("integration-stale:1.0.0");
    nudge.update({ ...base, clients: [] }); // same fetch generation: not fresh
    expect(dismissActivity).not.toHaveBeenCalled();
    nudge.update({ ...base, clients: [], gen: 1 }); // a fresh fetch: nothing stale
    expect(dismissActivity).toHaveBeenCalledWith(id);
  });

  it("is dismissed after the toast led to the wizard and an Apply", () => {
    const push = vi.fn();
    const dismissActivity = vi.fn();
    let v: string | null = null;
    const storage = { getItem: () => v, setItem: (_k: string, x: string) => void (v = x) };
    const refetch = vi.fn();
    const nudge = createStaleEntryNudge({ push, dismiss: vi.fn(), dismissActivity }, vi.fn(), {
      storage,
      refetch,
    });
    nudge.update(base);
    const id = push.mock.calls[0][0].id;
    nudge.update({ ...base, wizardShowing: true }); // Review setup: the toast goes
    nudge.update(base); // (Apply) closed: first-run state is re-read
    expect(refetch).toHaveBeenCalledTimes(1);
    nudge.update({ ...base, clients: [], gen: 1 }); // the next fetch: nothing stale
    expect(dismissActivity).toHaveBeenCalledWith(id);
  });
});

describe("App wiring", () => {
  it("forwards storage events to the nudge, so a second tab does not toast again", () => {
    const app = readFileSync(join(process.cwd(), "src/client/App.svelte"), "utf-8");
    expect(app).toContain("staleEntryNudge.onStorage(ev)");
  });

  it("clears the hook's re-check timer when App is destroyed", () => {
    const app = readFileSync(join(process.cwd(), "src/client/App.svelte"), "utf-8");
    expect(app).toContain("onDestroy(() => firstRun.dispose());");
  });
});
