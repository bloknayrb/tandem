/**
 * Tandem's Claude's controls (`hooks/useClaudeControls.svelte.ts`, tech-debt
 * step D3.8), driven by a reactive stand-in for the readiness they read. The
 * launcher actions are mocked: what is under test is which action each handler
 * reaches (and that a click's event never reaches it as an argument), the
 * dismissal of the failure button, the re-reads after a launcher action, the
 * Start / Turn off control's table, the palette sentence, and the dispatcher.
 *
 * What App.svelte hands the factory and takes from it is pinned as text in
 * `app-launcher-wiring.test.ts`.
 */
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const actions = vi.hoisted(() => ({
  carryOnAfterAccountSwitch: vi.fn(),
  relaunchClaudeCode: vi.fn(),
  retryTandemClaude: vi.fn(),
  startFreshClaudeCode: vi.fn(),
  startTandemClaude: vi.fn(),
  turnOffTandemClaude: vi.fn(),
}));
vi.mock("../../src/client/actions/builtin.svelte.js", () => actions);

import {
  type ClaudeControlsDeps,
  createClaudeControls,
} from "../../src/client/hooks/useClaudeControls.svelte";
import {
  AI_CTA,
  type AiCtaAction,
  type AiRemedy,
  type LauncherFailure,
} from "../../src/client/status/ai-cta";
import type { LauncherStandby } from "../../src/shared/launcher/contract";
import type { ChatMessage } from "../../src/shared/types";

/** Any notice: the controls read only whether there is one. */
const A_NOTICE = {} as NonNullable<ClaudeControlsDeps["aiReadiness"]["aiNotice"]>;
const FAILURE_A: LauncherFailure = "setup";
const FAILURE_B: LauncherFailure = "sign-in";

function rig() {
  const r = $state({
    launcherRunning: false,
    launcherRestarting: false,
    launcherStarting: false,
    launcherStandby: null as LauncherStandby | null,
    launcherStartsOnMessage: true,
    launcherRemedy: null as AiRemedy | null,
    serverUnreachable: false,
    launcherFailure: null as LauncherFailure | null,
    launcherRunEpoch: 0,
    aiNotice: null as ClaudeControlsDeps["aiReadiness"]["aiNotice"],
    greetingLate: false,
    launcherBusy: false,
    acpRunning: false,
    messages: [] as ChatMessage[],
    localPeriod: false,
    takeBack: null as string | null,
  });
  const spies = {
    refresh: vi.fn(),
    refreshLauncherStatus: vi.fn(),
    driftRefresh: vi.fn(),
    openSection: vi.fn(),
    openLicenseSettings: vi.fn(),
  };
  const deps: ClaudeControlsDeps = {
    aiReadiness: {
      get launcherRunning() {
        return r.launcherRunning;
      },
      get launcherRestarting() {
        return r.launcherRestarting;
      },
      get launcherStarting() {
        return r.launcherStarting;
      },
      get launcherStandby() {
        return r.launcherStandby;
      },
      get launcherStartsOnMessage() {
        return r.launcherStartsOnMessage;
      },
      get launcherRemedy() {
        return r.launcherRemedy;
      },
      get serverUnreachable() {
        return r.serverUnreachable;
      },
      get launcherFailure() {
        return r.launcherFailure;
      },
      get launcherRunEpoch() {
        return r.launcherRunEpoch;
      },
      get aiNotice() {
        return r.aiNotice;
      },
      get greetingLate() {
        return r.greetingLate;
      },
      get launcherBusy() {
        return r.launcherBusy;
      },
      refresh: spies.refresh,
      refreshLauncherStatus: spies.refreshLauncherStatus,
    },
    cwdDriftNudge: { refresh: spies.driftRefresh },
    acp: {
      get running() {
        return r.acpRunning;
      },
    },
    chatMessages: () => r.messages,
    localPeriodNow: () => r.localPeriod,
    ownerTakeBackText: () => r.takeBack,
    openSection: spies.openSection,
    openLicenseSettings: spies.openLicenseSettings,
  };
  return { r, deps, spies };
}

let dispose: (() => void) | null = null;
function mount(deps: ClaudeControlsDeps) {
  let made!: ReturnType<typeof createClaudeControls>;
  dispose = $effect.root(() => {
    made = createClaudeControls(deps);
  });
  flushSync();
  return made;
}

beforeEach(() => {
  vi.useFakeTimers();
  for (const fn of Object.values(actions)) fn.mockClear();
});

afterEach(() => {
  dispose?.();
  dispose = null;
  vi.useRealTimers();
});

describe("the failure button's dismissal", () => {
  it("shows a failure until it is dismissed, then hides that failure only", () => {
    const { r, deps } = rig();
    const c = mount(deps);
    expect(c.launcherFailureShown).toBeNull();
    r.launcherFailure = FAILURE_A;
    flushSync();
    expect(c.launcherFailureShown).toBe(FAILURE_A);
    c.dismissLauncherFailure();
    flushSync();
    expect(c.launcherFailureShown).toBeNull();
    // A different failure is new information.
    r.launcherFailure = FAILURE_B;
    flushSync();
    expect(c.launcherFailureShown).toBe(FAILURE_B);
  });

  it("the same failure after Tandem's Claude ran again shows again", () => {
    const { r, deps } = rig();
    r.launcherFailure = FAILURE_A;
    const c = mount(deps);
    c.dismissLauncherFailure();
    flushSync();
    expect(c.launcherFailureShown).toBeNull();
    r.launcherRunEpoch = 1;
    flushSync();
    expect(c.launcherFailureShown).toBe(FAILURE_A);
    // And that second outage can be waved away in its turn.
    c.dismissLauncherFailure();
    flushSync();
    expect(c.launcherFailureShown).toBeNull();
  });

  it("dismissing with no failure clears an earlier dismissal", () => {
    const { r, deps } = rig();
    r.launcherFailure = FAILURE_A;
    const c = mount(deps);
    c.dismissLauncherFailure();
    r.launcherFailure = null;
    flushSync();
    c.dismissLauncherFailure();
    r.launcherFailure = FAILURE_A;
    flushSync();
    expect(c.launcherFailureShown).toBe(FAILURE_A);
  });
});

describe("the click handlers", () => {
  it("each reaches its own launcher action, with no argument", () => {
    const { deps } = rig();
    const c = mount(deps);
    const table: Array<[(e?: unknown) => void, keyof typeof actions]> = [
      [c.restartClaude, "relaunchClaudeCode"],
      [c.startFreshClaude, "startFreshClaudeCode"],
      [c.retryClaude, "retryTandemClaude"],
      [c.carryOnClaude, "carryOnAfterAccountSwitch"],
      [c.startClaude, "startTandemClaude"],
      [c.turnOffClaude, "turnOffTandemClaude"],
    ];
    for (const [handler, action] of table) {
      for (const fn of Object.values(actions)) fn.mockClear();
      // A click passes its event; the action must not take it for `onDone`.
      handler(new Event("click"));
      expect(actions[action], action).toHaveBeenCalledTimes(1);
      expect(actions[action], action).toHaveBeenCalledWith();
      for (const [name, fn] of Object.entries(actions)) {
        if (name !== action) expect(fn, `${action} also called ${name}`).not.toHaveBeenCalled();
      }
    }
  });

  it("Connect AI asks for the setup wizard through the manual-reopen event", () => {
    const { deps } = rig();
    const c = mount(deps);
    const heard = vi.fn();
    window.addEventListener("tandem:open-integration-wizard", heard);
    try {
      c.connectAi();
    } finally {
      window.removeEventListener("tandem:open-integration-wizard", heard);
    }
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("Claude's settings open the Tandem's Claude section", () => {
    const { deps, spies } = rig();
    mount(deps).openClaudeSettings();
    expect(spies.openSection).toHaveBeenCalledWith("tandem-claude");
    expect(spies.openSection).toHaveBeenCalledTimes(1);
  });
});

describe("the re-reads after a launcher action", () => {
  it("reads readiness and the working-folder nudge at 2 s and again at 5 s", () => {
    const { deps, spies } = rig();
    const c = mount(deps);
    c.refreshAiReadinessAfterLauncherAction();
    vi.advanceTimersByTime(1_999);
    expect(spies.refresh).not.toHaveBeenCalled();
    expect(spies.driftRefresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(spies.refresh).toHaveBeenCalledTimes(1);
    expect(spies.driftRefresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_999);
    expect(spies.refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(spies.refresh).toHaveBeenCalledTimes(2);
    expect(spies.driftRefresh).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the chat panel's Start / Turn off control", () => {
  it("Turn off while running, Start in standby, hidden otherwise", () => {
    const { r, deps } = rig();
    const c = mount(deps);
    // No launcher state at all.
    expect(c.startStopControl).toBeNull();
    r.launcherStandby = "off";
    flushSync();
    expect(c.startStopControl).toBe("start");
    r.launcherRestarting = true;
    flushSync();
    expect(c.startStopControl).toBeNull();
    r.launcherRestarting = false;
    r.aiNotice = A_NOTICE;
    flushSync();
    expect(c.startStopControl).toBeNull();
    // Running wins over everything.
    r.launcherRunning = true;
    flushSync();
    expect(c.startStopControl).toBe("turn-off");
  });

  it("Start hides beside the resume row, and the row reads the local period", () => {
    const { r, deps } = rig();
    r.launcherStandby = "off";
    r.launcherRemedy = "start";
    const c = mount(deps);
    expect(c.startStopControl).toBe("start");
    c.resume.noteSent();
    flushSync();
    expect(c.resume.view).toEqual({ kind: "resuming", verb: "starting" });
    expect(c.resume.pending).toBe(true);
    expect(c.startStopControl).toBeNull();
    // In the local period there is no row, so Start comes back.
    r.localPeriod = true;
    flushSync();
    expect(c.resume.view).toBeNull();
    expect(c.startStopControl).toBe("start");
  });

  it("a Claude reply after the send clears the row; a user message does not", () => {
    const { r, deps } = rig();
    r.launcherStandby = "off";
    const c = mount(deps);
    vi.setSystemTime(10_000);
    c.resume.noteSent();
    flushSync();
    expect(c.resume.view).not.toBeNull();
    r.messages = [{ id: "u", author: "user", text: "hi", timestamp: 20_000, read: false }];
    flushSync();
    expect(c.resume.view).not.toBeNull();
    // The newest Claude message counts, wherever it sits in the list.
    r.messages = [
      { id: "c2", author: "claude", text: "new", timestamp: 20_001, read: false },
      { id: "c1", author: "claude", text: "old", timestamp: 1, read: false },
    ];
    flushSync();
    expect(c.resume.view).toBeNull();
  });

  it("a message start takes the same re-reads as any launcher action", () => {
    const { r, deps, spies } = rig();
    r.launcherStandby = "off";
    const c = mount(deps);
    c.resume.noteSent();
    flushSync();
    vi.advanceTimersByTime(5_000);
    expect(spies.refresh).toHaveBeenCalledTimes(2);
    expect(spies.driftRefresh).toHaveBeenCalledTimes(2);
  });
});

describe("the palette's take-back sentence", () => {
  it("goes to launcher-start only while a Start would start Tandem's Claude", () => {
    const { r, deps } = rig();
    const c = mount(deps);
    expect(c.paletteDetails.size).toBe(0);
    r.takeBack = "Starting takes back “a.md”";
    flushSync();
    expect([...c.paletteDetails]).toEqual([["launcher-start", "Starting takes back “a.md”"]]);
    r.acpRunning = true;
    flushSync();
    expect(c.paletteDetails.size).toBe(0);
    r.acpRunning = false;
    r.launcherRunning = true;
    flushSync();
    expect(c.paletteDetails.size).toBe(0);
  });

  it("hands back one shared empty map while there is no sentence", () => {
    const { r, deps } = rig();
    const c = mount(deps);
    const empty = c.paletteDetails;
    r.takeBack = "Starting takes back “a.md”";
    flushSync();
    expect(c.paletteDetails).not.toBe(empty);
    // Recomputed to empty twice over: the same map both times.
    r.launcherRunning = true;
    flushSync();
    expect(c.paletteDetails).toBe(empty);
    r.launcherRunning = false;
    r.takeBack = null;
    flushSync();
    expect(c.paletteDetails).toBe(empty);
  });
});

describe("the late-greeting note", () => {
  it("offers a relaunch while Claude runs, the launcher's remedy while stopped", () => {
    const { r, deps } = rig();
    const c = mount(deps);
    expect(c.greetingAction).toBeNull();
    r.greetingLate = true;
    r.launcherRunning = true;
    flushSync();
    expect(c.greetingAction).toBe("relaunch");
    r.launcherRunning = false;
    r.launcherRemedy = "sign-in";
    flushSync();
    expect(c.greetingAction).toBe("sign-in");
  });

  it("each gate from readiness hides it", () => {
    for (const gate of ["serverUnreachable", "aiNotice", "launcherStandby", "launcherBusy"]) {
      const { r, deps } = rig();
      r.greetingLate = true;
      r.launcherRunning = true;
      const c = mount(deps);
      expect(c.greetingAction, gate).toBe("relaunch");
      if (gate === "serverUnreachable") r.serverUnreachable = true;
      if (gate === "aiNotice") r.aiNotice = A_NOTICE;
      if (gate === "launcherStandby") r.launcherStandby = "off";
      if (gate === "launcherBusy") r.launcherBusy = true;
      flushSync();
      expect(c.greetingAction, gate).toBeNull();
      dispose?.();
      dispose = null;
    }
  });

  it("relaunch restarts; any other action goes through the dispatcher", () => {
    const { deps, spies } = rig();
    const c = mount(deps);
    c.onGreetingAction("relaunch");
    expect(actions.relaunchClaudeCode).toHaveBeenCalledTimes(1);
    c.onGreetingAction("start");
    expect(actions.startTandemClaude).toHaveBeenCalledTimes(1);
    c.onGreetingAction("ai-off");
    expect(spies.openLicenseSettings).toHaveBeenCalledTimes(1);
    expect(actions.relaunchClaudeCode).toHaveBeenCalledTimes(1);
  });
});

describe("the one dispatcher", () => {
  /** How many times each action's handler has run, read live. */
  function reachedTable(
    spies: ReturnType<typeof rig>["spies"],
    heard: { mock: { calls: unknown[] } },
  ) {
    const reached: Record<AiCtaAction, () => number> = {
      connect: () => heard.mock.calls.length,
      restart: () => actions.relaunchClaudeCode.mock.calls.length,
      retry: () => actions.retryTandemClaude.mock.calls.length,
      start: () => actions.startTandemClaude.mock.calls.length,
      "open-claude-settings": () => spies.openSection.mock.calls.length,
      "open-license-settings": () => spies.openLicenseSettings.mock.calls.length,
    };
    const all = Object.keys(reached) as AiCtaAction[];
    /** Runs `act` and asserts only `expected`'s handler ran, once. */
    return (expected: AiCtaAction, label: string, act: () => void) => {
      const before = Object.fromEntries(all.map((a) => [a, reached[a]()]));
      act();
      for (const other of all) {
        expect(reached[other]() - before[other], `${label} -> ${other}`).toBe(
          other === expected ? 1 : 0,
        );
      }
    };
  }

  it("sends every action to its own handler", () => {
    const { deps, spies } = rig();
    const c = mount(deps);
    const heard = vi.fn();
    window.addEventListener("tandem:open-integration-wizard", heard);
    const only = reachedTable(spies, heard);
    try {
      for (const action of [
        "connect",
        "restart",
        "retry",
        "start",
        "open-claude-settings",
        "open-license-settings",
      ] as const) {
        only(action, action, () => c.aiCtaHandler(action)());
      }
    } finally {
      window.removeEventListener("tandem:open-integration-wizard", heard);
    }
    // Carry on and Start fresh are never a CTA's handler.
    expect(actions.carryOnAfterAccountSwitch).not.toHaveBeenCalled();
    expect(actions.startFreshClaudeCode).not.toHaveBeenCalled();
  });

  it("a resume remedy runs the action its CTA names, and no other", () => {
    const { deps, spies } = rig();
    const c = mount(deps);
    const heard = vi.fn();
    window.addEventListener("tandem:open-integration-wizard", heard);
    const only = reachedTable(spies, heard);
    try {
      for (const remedy of Object.keys(AI_CTA) as AiRemedy[]) {
        only(AI_CTA[remedy].action, remedy, () => c.onResumeRemedy(remedy));
      }
    } finally {
      window.removeEventListener("tandem:open-integration-wizard", heard);
    }
    // `start` is a remedy, and it must reach Start, not the wizard (#1268).
    expect(AI_CTA.start.action).toBe("start");
  });
});
