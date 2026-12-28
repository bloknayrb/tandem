import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ownership = vi.hoisted(() => ({
  presence: [] as boolean[],
  runStart: 0,
  present: (): boolean => false,
  requestWake: () => {},
  startOrWake: (_cause: string) => {},
}));
// Three files, one mock each. They go through `forwardingMock`: `seams.ts` exports variables it
// reassigns, and a spread of the real module would freeze them for every other ownership file.
vi.mock("../../../src/server/ownership/seams.js", async (load) => {
  const { forwardingMock } = await import("../../helpers/forwarding-mock.js");
  return forwardingMock(await load<object>(), {
    setTandemPresenceSource: (source: () => boolean) => {
      ownership.present = source;
    },
    setRequestWakeSink: (sink: () => void) => {
      ownership.requestWake = sink;
    },
    setStartOrWakeSink: (sink: (cause: string) => void) => {
      ownership.startOrWake = sink;
    },
  });
});
vi.mock("../../../src/server/ownership/changes.js", async (load) => {
  const { forwardingMock } = await import("../../helpers/forwarding-mock.js");
  return forwardingMock(await load<object>(), {
    noteTandemPresence: (on: boolean) => ownership.presence.push(on),
  });
});
vi.mock("../../../src/server/ownership/published.js", async (load) => {
  const { forwardingMock } = await import("../../helpers/forwarding-mock.js");
  return forwardingMock(await load<object>(), {
    noteTandemRunStart: () => {
      ownership.runStart += 1;
    },
  });
});

import {
  createAcpSettingsStore,
  defaultAcpSettings,
} from "../../../src/server/acp/acp-settings.js";
import {
  connectAcp,
  connectClaude,
  installAgentSeam,
  noteAcpChanged,
  resetAgentSeamForTests,
} from "../../../src/server/acp/agent-seam.js";
import { claudeHold, switchManagedAgent } from "../../../src/server/acp/agent-switch.js";
import {
  getManagedAgent,
  isAgentSwitching,
  primeManagedAgent,
  resetManagedAgentForTests,
  selectManagedAgent,
} from "../../../src/server/acp/managed-agent.js";
import type { AcpSupervisor } from "../../../src/server/acp/supervisor.js";
import type { Supervisor } from "../../../src/server/launcher/supervisor-types.js";
import { tandemAgentName } from "../../../src/server/sessions/tandem-agent-name.js";
import {
  markShuttingDown,
  resetShutdownStateForTests,
} from "../../../src/server/shutdown-state.js";

/** Changing the agent, and what ownership hears of the two (ADR-060). */

let dir: string;
let steps: string[];
let claude: { present: boolean; stuck: boolean; say: () => void; run: () => void };
let acp: { present: boolean; stuck: boolean };
let unhold: () => void;

const deps = () => ({
  baseDir: dir,
  acp: () => acpSupervisor,
  claudeWouldNotStop: () => claude.stuck,
});

const acpSupervisor = {
  isPresent: () => acp.present,
  launcherFacts: () => undefined,
  wake: () => steps.push("acp woken"),
  gateOpened: () => {
    steps.push(`acp may start, selected ${getManagedAgent()}`);
    acp.present = true;
    noteAcpChanged();
  },
  release: async () => {
    steps.push(`acp stops, present ${ownership.present()}, switching ${isAgentSwitching()}`);
    if (acp.stuck) return false;
    acp.present = false;
    return true;
  },
} as unknown as AcpSupervisor;

beforeEach(() => {
  vi.stubEnv("TANDEM_ACP", "1");
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-acp-switch-"));
  steps = [];
  ownership.presence = [];
  ownership.runStart = 0;
  acp = { present: false, stuck: false };
  claude = { present: true, stuck: false, say: () => {}, run: () => {} };
  installAgentSeam();
  connectClaude({
    tandemPresence: () => ({
      isPresent: () => claude.present,
      launcherFacts: () => undefined,
      subscribe: (cb: () => void) => {
        claude.say = cb;
      },
      onRunStart: (cb: () => void) => {
        claude.run = cb;
      },
      onSpawnStarted: () => {},
      onFailedBind: () => {},
      onFactsChanged: () => {},
    }),
    requestWake: () => steps.push("claude woken"),
    startOrWake: () => steps.push("claude started or woken"),
  } as unknown as Supervisor);
  connectAcp(acpSupervisor);
  unhold = claudeHold.subscribe(async (held) => {
    steps.push(held ? `claude stops, present ${ownership.present()}` : "claude may start");
    if (!claude.stuck) claude.present = !held;
    claude.say();
  });
  claude.say();
});

afterEach(() => {
  unhold();
  resetAgentSeamForTests();
  resetManagedAgentForTests();
  resetShutdownStateForTests();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const savedChoice = () => {
  resetManagedAgentForTests();
  return primeManagedAgent(dir);
};

describe("switching the agent", () => {
  it("starts the new one only after the old one has gone", async () => {
    expect(await switchManagedAgent("opencode", deps())).toEqual({ ok: true });
    expect(steps).toEqual(["claude stops, present false", "acp may start, selected opencode"]);
    expect(ownership.presence).toEqual([true, false, true]);
    expect(tandemAgentName()).toBe("OpenCode");
    steps = [];
    expect(await switchManagedAgent("claude", deps())).toEqual({ ok: true });
    expect(steps).toEqual(["acp stops, present false, switching true", "claude may start"]);
    expect(tandemAgentName()).toBe("Tandem's Claude");
    expect(claudeHold.held()).toBe(false);
    expect(savedChoice()).toBe("claude");
  });

  it("goes back when the old one will not exit, and starts nothing", async () => {
    claude.stuck = true;
    expect(await switchManagedAgent("opencode", deps())).toEqual({
      ok: false,
      stillRunning: "claude",
    });
    // Its launcher hears that the switch is over; that one starts nothing by itself.
    expect(steps).toEqual(["claude stops, present false", "claude may start"]);
    expect(isAgentSwitching()).toBe(false);
    expect(savedChoice()).toBe("claude");
  });

  it("goes back when stopping the old one throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    selectManagedAgent("opencode");
    const release = vi.spyOn(acpSupervisor, "release").mockRejectedValue(new Error("boom"));
    expect(await switchManagedAgent("claude", deps())).toEqual({
      ok: false,
      stillRunning: "opencode",
    });
    release.mockRestore();
    expect(getManagedAgent()).toBe("opencode");
    expect(savedChoice()).toBe("opencode");
  });

  it("does the same for a managed agent that will not exit", async () => {
    selectManagedAgent("opencode");
    acp = { present: true, stuck: true };
    const result = await switchManagedAgent("claude", deps());
    expect(result).toEqual({ ok: false, stillRunning: "opencode" });
    expect(getManagedAgent()).toBe("opencode");
    expect(claudeHold.held()).toBe(true);
  });

  it("changes nothing when the choice cannot be saved", async () => {
    const missing = path.join(dir, "file");
    fs.writeFileSync(missing, "");
    const saving = switchManagedAgent("opencode", { ...deps(), baseDir: path.join(missing, "x") });
    await expect(saving).rejects.toThrow();
    expect(steps).toEqual([]);
    expect(getManagedAgent()).toBe("claude");
    expect(isAgentSwitching()).toBe(false);
  });

  it("takes quick changes of mind in order", async () => {
    const there = switchManagedAgent("opencode", deps());
    const back = switchManagedAgent("claude", deps());
    expect(await Promise.all([there, back])).toEqual([{ ok: true }, { ok: true }]);
    expect(getManagedAgent()).toBe("claude");
    expect(steps.at(-1)).toBe("claude may start");
  });
});

describe("Codex beside OpenCode", () => {
  it("takes over from either agent and gives way to it", async () => {
    vi.stubEnv("TANDEM_CODEX_AGENT", "1");
    for (const agent of ["codex", "opencode", "codex", "claude"] as const) {
      steps = [];
      expect(await switchManagedAgent(agent, deps())).toEqual({ ok: true });
      expect(getManagedAgent()).toBe(agent);
      expect(steps).toHaveLength(2);
      expect(steps[0]).toContain("stops, present false");
      expect(savedChoice()).toBe(agent);
      selectManagedAgent(agent);
    }
  });

  it("is named apart from a Codex the user opened", async () => {
    vi.stubEnv("TANDEM_CODEX_AGENT", "1");
    await switchManagedAgent("codex", deps());
    expect(tandemAgentName()).toBe("Tandem's Codex");
  });

  it("reads as Claude in a build that cannot run it", async () => {
    vi.stubEnv("TANDEM_CODEX_AGENT", "1");
    await switchManagedAgent("codex", deps());
    vi.stubEnv("TANDEM_CODEX_AGENT", "");
    expect(savedChoice()).toBe("claude");
  });

  it("keeps its own start mode", async () => {
    let agent: "opencode" | "codex" = "opencode";
    const store = createAcpSettingsStore(() => agent, dir);
    await store.update({ startMode: "off" });
    agent = "codex";
    expect(store.read().startMode).toBe(defaultAcpSettings().startMode);
    await store.update({ startMode: "on-click" });
    agent = "opencode";
    expect(store.read().startMode).toBe("off");
    expect(createAcpSettingsStore(() => "codex", dir).read().startMode).toBe("on-click");
  });
});

describe("what ownership hears", () => {
  it("only what the chosen agent says", () => {
    claude.run();
    ownership.requestWake();
    ownership.startOrWake("message");
    expect(steps).toEqual(["claude woken", "claude started or woken"]);
    acp.present = true;
    noteAcpChanged();
    expect(ownership.presence).toEqual([true]);
    selectManagedAgent("opencode");
    claude.present = false;
    claude.say();
    claude.run();
    ownership.requestWake();
    ownership.startOrWake("document");
    expect(steps.slice(2)).toEqual(["acp woken", "acp woken"]);
    expect(ownership.presence).toEqual([true]);
    expect(ownership.runStart).toBe(1);
  });

  it("no departure while Tandem closes: the documents keep their owner", () => {
    markShuttingDown();
    claude.present = false;
    claude.say();
    expect(ownership.presence).toEqual([true]);
  });
});
