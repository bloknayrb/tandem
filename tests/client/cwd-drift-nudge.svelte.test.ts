// @vitest-environment happy-dom

/**
 * The working-folder drift nudge (`hooks/useCwdDriftNudge.svelte.ts`) against
 * stand-in state. The probe itself (`createCwdDrift`) is replaced by a stand-in
 * whose answer the test sets; it has its own suite in
 * `useCwdDrift.svelte.test.ts`. The dismissal store and the pill rule are real.
 */
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface Drift {
  suggestedCwd: string;
  claudeCwd: string;
  label: string;
  claudeLabel: string;
}

const probe = vi.hoisted(() => ({
  getCwd: null as (() => string | null) | null,
  refresh: null as unknown as ReturnType<typeof import("vitest").vi.fn>,
  set: null as unknown as (d: unknown) => void,
  created: 0,
}));

vi.mock("../../src/client/hooks/useCwdDrift.svelte", async () => {
  const mod = await import("./helpers/cwd-drift-stand-in.svelte");
  return {
    createCwdDrift: (getCwd: () => string | null) => {
      probe.created += 1;
      probe.getCwd = getCwd;
      const s = mod.makeDriftStandIn();
      probe.set = s.set;
      probe.refresh = vi.fn();
      return {
        get drift() {
          return s.drift;
        },
        refresh: probe.refresh,
      };
    },
  };
});

import {
  type CwdDriftNudgeDeps,
  createCwdDriftNudge,
} from "../../src/client/hooks/useCwdDriftNudge.svelte";
import type { AiChip } from "../../src/client/status/ai-cta";
import {
  _resetDriftDismissForTests,
  SESSION_DISMISS_LIMIT,
} from "../../src/client/status/cwdDriftDismiss.svelte";

const DRIFT: Drift = {
  suggestedCwd: "~/projects/alpha",
  claudeCwd: "~/elsewhere",
  label: "alpha",
  claudeLabel: "elsewhere",
};

function setup() {
  const s = $state({
    tabs: [{ id: "a", filePath: "/home/u/projects/alpha/notes.md" }] as {
      id: string;
      filePath: string;
    }[],
    activeId: "a" as string | null,
    chip: null as AiChip,
    failure: null as CwdDriftNudgeDeps["aiReadiness"]["launcherFailure"],
    restarting: false,
    standby: null as CwdDriftNudgeDeps["aiReadiness"]["launcherStandby"],
  });
  const push = vi.fn();
  const relaunchHere = vi.fn();
  let nudge!: ReturnType<typeof createCwdDriftNudge>;
  const destroy = $effect.root(() => {
    nudge = createCwdDriftNudge({
      activeDocPath: () => s.tabs.find((t) => t.id === s.activeId)?.filePath ?? null,
      aiReadiness: {
        get chip() {
          return s.chip;
        },
        get launcherFailure() {
          return s.failure;
        },
        get launcherRestarting() {
          return s.restarting;
        },
        get launcherStandby() {
          return s.standby;
        },
      },
      notifications: { push },
      relaunchHere,
    });
  });
  flushSync();
  return { s, push, relaunchHere, nudge, destroy };
}

let h: ReturnType<typeof setup>;

beforeEach(() => {
  _resetDriftDismissForTests();
  probe.created = 0;
  h = setup();
});

afterEach(() => {
  h.destroy();
  _resetDriftDismissForTests();
});

function setDrift(d: Drift | null): void {
  probe.set(d);
  flushSync();
}

describe("the folder the probe is asked about", () => {
  it("is the active document's folder, and null for a scratchpad or no document", () => {
    expect(probe.created).toBe(1);
    expect(probe.getCwd?.()).toBe("/home/u/projects/alpha");
    h.s.tabs = [{ id: "a", filePath: "upload://scratch.md" }];
    expect(probe.getCwd?.()).toBeNull();
    h.s.activeId = null;
    expect(probe.getCwd?.()).toBeNull();
  });

  it("a new tabs array naming the same folder does not re-run a reader of it", () => {
    let runs = 0;
    const stop = $effect.root(() => {
      $effect(() => {
        probe.getCwd?.();
        runs += 1;
      });
    });
    flushSync();
    expect(runs).toBe(1);
    h.s.tabs = [
      { id: "a", filePath: "/home/u/projects/alpha/notes.md" },
      { id: "b", filePath: "/home/u/other/b.md" },
    ];
    flushSync();
    h.s.tabs = [{ id: "a", filePath: "/home/u/projects/alpha/second.md" }];
    flushSync();
    expect(runs).toBe(1);
    h.s.activeId = "b";
    h.s.tabs = [{ id: "b", filePath: "/home/u/other/b.md" }];
    flushSync();
    expect(runs).toBe(2);
    stop();
  });
});

describe("what the status bar may show", () => {
  it("nothing without a drift; the pill once the probe reports one", () => {
    expect(h.nudge.view).toBeNull();
    setDrift(DRIFT);
    expect(h.nudge.view).toMatchObject({
      label: "Claude in elsewhere",
      actionLabel: "Restart Claude in alpha…",
    });
  });

  it.each([
    ["a chip", (s: ReturnType<typeof setup>["s"]) => (s.chip = "restart")],
    ["a launcher failure", (s: ReturnType<typeof setup>["s"]) => (s.failure = "restart")],
    ["a restart in progress", (s: ReturnType<typeof setup>["s"]) => (s.restarting = true)],
    [
      "standby",
      (s: ReturnType<typeof setup>["s"]) => (s.standby = "idle" as unknown as typeof s.standby),
    ],
  ])(
    "%s hides the pill and does not spend the one-time explainer; it fires once later",
    (_n, hide) => {
      hide(h.s);
      setDrift(DRIFT);
      expect(h.nudge.view).toBeNull();
      expect(h.push).not.toHaveBeenCalled();
      h.s.chip = null;
      h.s.failure = null;
      h.s.restarting = false;
      h.s.standby = null;
      flushSync();
      expect(h.nudge.view).not.toBeNull();
      expect(h.push).toHaveBeenCalledTimes(1);
    },
  );
});

describe("the one-time explainer", () => {
  it("is pushed once, on the first drift shown, and names where Claude is", () => {
    setDrift(DRIFT);
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.push.mock.calls[0][0]).toMatchObject({ type: "launcher", severity: "info" });
    expect(h.push.mock.calls[0][0].message).toContain("Claude is running in ~/elsewhere.");
    expect(h.push.mock.calls[0][0].id).toEqual(expect.any(String));
    setDrift(null);
    setDrift({ ...DRIFT, claudeCwd: "~/third" });
    expect(h.push).toHaveBeenCalledTimes(1);
  });
});

describe("the pill's actions", () => {
  it("relaunch and refresh forward", () => {
    h.nudge.relaunch();
    expect(h.relaunchHere).toHaveBeenCalledTimes(1);
    h.nudge.refresh();
    expect(probe.refresh).toHaveBeenCalledTimes(1);
  });

  it("dismiss with no drift does nothing", () => {
    h.nudge.dismiss();
    expect(h.push).not.toHaveBeenCalled();
  });

  it("dismiss hides this pair without a notice, until the session backstop trips, which says so once", () => {
    setDrift(DRIFT);
    h.push.mockClear();
    h.nudge.dismiss();
    flushSync();
    expect(h.nudge.view).toBeNull();
    expect(h.push).not.toHaveBeenCalled();
    for (let i = 1; i < SESSION_DISMISS_LIMIT; i++) {
      setDrift({ ...DRIFT, claudeCwd: `~/place-${i}` });
      expect(h.nudge.view).not.toBeNull();
      h.nudge.dismiss();
      flushSync();
    }
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.push.mock.calls[0][0]).toMatchObject({ severity: "info" });
    expect(h.push.mock.calls[0][0].message).toContain("for the rest of this session");
    setDrift({ ...DRIFT, claudeCwd: "~/yet-another" });
    expect(h.nudge.view).toBeNull();
  });

  it("opt out says the reminders are off, and hides the pill", () => {
    setDrift(DRIFT);
    h.push.mockClear();
    h.nudge.optOut();
    flushSync();
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.push.mock.calls[0][0]).toMatchObject({ severity: "info" });
    expect(h.push.mock.calls[0][0].message.startsWith("Working-folder reminders are off.")).toBe(
      true,
    );
  });

  it("opt out that cannot be saved warns that it holds for this session only", () => {
    const set = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    h.nudge.optOut();
    set.mockRestore();
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.push.mock.calls[0][0]).toMatchObject({ severity: "warning" });
    expect(h.push.mock.calls[0][0].message).toContain("back next launch");
  });
});
