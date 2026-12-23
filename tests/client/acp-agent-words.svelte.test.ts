// @vitest-environment happy-dom

/**
 * Tandem runs one agent at a time (ADR-060). While that is OpenCode, every
 * label that names it says so, and Start and Turn off act on it, never on a
 * Claude that is not running.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { startTandemClaude, turnOffTandemClaude } from "../../src/client/actions/builtin.svelte";
import { getActionsMap } from "../../src/client/actions/registry.svelte";
import {
  type AcpStatusBadgeView,
  agentIndicatorView,
} from "../../src/client/status/acp-status-view";
import {
  isTandemAgentKind,
  otherAgent,
  setOtherAgentSource,
  tandemAgentName,
} from "../../src/client/status/tandem-agent.svelte";
import { chatReplyRefusal } from "../../src/server/sessions/ownership-refusal";
import { setTandemAgentName } from "../../src/server/sessions/tandem-agent-name";

const BUSY: AcpStatusBadgeView = {
  label: "OpenCode working",
  tone: "busy",
  detail: "OpenCode is working.",
  pendingPermissions: 0,
};
type Indicator = Parameters<typeof agentIndicatorView>[1];

const INPUT: Indicator = {
  state: "ready",
  liveIndicator: null,
  soloMode: false,
  pushDelivery: "unknown",
  launcherRunning: true,
  launcherCwd: null,
  launcherBusy: false,
  launcherAttached: false,
  launcherRestarting: false,
  launcherStarting: false,
  launcherStandby: null,
  launcherStandbyRecent: false,
  docSyncConnected: true,
  sessionCount: null,
  aiNotice: null,
};

const label = (id: string) => getActionsMap().get(id)?.label;

let undo: () => void = () => {};
function choose() {
  const agent = { view: BUSY, start: vi.fn(), turnOff: vi.fn() };
  undo = setOtherAgentSource(() => agent);
  return agent;
}

afterEach(() => {
  undo();
  setTandemAgentName("Tandem's Claude");
  vi.unstubAllGlobals();
});

describe("the agent Tandem runs, by name", () => {
  it("is Tandem's Claude until another is chosen, and again after", () => {
    expect(tandemAgentName()).toBe("Tandem's Claude");
    choose();
    expect(tandemAgentName()).toBe("OpenCode");
    undo();
    expect(otherAgent()).toBeNull();
    expect(tandemAgentName()).toBe("Tandem's Claude");
  });

  it("an old window's clean-up leaves a newer choice alone", () => {
    choose();
    const stale = undo;
    choose();
    stale();
    expect(tandemAgentName()).toBe("OpenCode");
  });

  it("is the same record under either name, and no other session is", () => {
    expect(isTandemAgentKind("OpenCode")).toBe(true);
    expect(isTandemAgentKind("Tandem's Claude")).toBe(true);
    expect(isTandemAgentKind("terminal")).toBe(false);
    expect(isTandemAgentKind(null)).toBe(false);
  });

  it("names the palette's Start and Turn off, which act on that agent only", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect(label("launcher-start")).toBe("Start Tandem's Claude");
    const agent = choose();
    expect(label("launcher-start")).toBe("Start OpenCode");
    startTandemClaude();
    expect(agent.start).toHaveBeenCalledOnce();
    turnOffTandemClaude();
    expect(agent.turnOff).toHaveBeenCalledOnce();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("is what the server's refusals call it", () => {
    const words = (why: "not-present" | "unbound-child") =>
      chatReplyRefusal({ reason: why, holder: null, why }).message;
    expect(words("not-present")).toContain("Tandem's Claude");
    setTandemAgentName("OpenCode");
    for (const text of [words("not-present"), words("unbound-child")]) {
      expect(text).toContain("OpenCode");
      expect(text).not.toContain("Tandem's Claude");
    }
  });
});

describe("the status pill while OpenCode is chosen", () => {
  it("shows OpenCode's own state, not the stopped Claude's", () => {
    const pill = agentIndicatorView(BUSY, INPUT);
    expect(pill).toMatchObject({
      label: "OpenCode working",
      dataState: "other-agent",
      pulse: true,
    });
    expect(agentIndicatorView(null, INPUT)?.dataState).not.toBe("other-agent");
  });

  it("gives way to Solo, a local model answering chat, and a licence notice", () => {
    const gives: Partial<Indicator>[] = [
      { soloMode: true },
      { localChat: "local" },
      { aiNotice: "unlicensed" },
    ];
    for (const over of gives) {
      expect(agentIndicatorView(BUSY, { ...INPUT, ...over })?.dataState).not.toBe("other-agent");
    }
  });
});
