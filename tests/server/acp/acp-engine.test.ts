import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { AcpSettingsStore } from "../../../src/server/acp/acp-settings.js";
import { createCodexAdapter } from "../../../src/server/acp/adapters/codex.js";
import { createOpenCodeAdapter } from "../../../src/server/acp/adapters/opencode.js";
import { strayProjectFile } from "../../../src/server/acp/agent-process.js";
import { STOP_TIMINGS } from "../../../src/server/acp/child-stop.js";
import type { AcpGateDeps } from "../../../src/server/acp/gates.js";
import {
  resetManagedAgentForTests,
  selectManagedAgent,
} from "../../../src/server/acp/managed-agent.js";
import {
  type AcpSupervisor,
  type AcpSupervisorDeps,
  createAcpSupervisor,
} from "../../../src/server/acp/supervisor.js";
import { ACP_WAKE_PROMPT } from "../../../src/server/acp/turns.js";
import type { AcpNotice } from "../../../src/server/acp/wake.js";
import { childEnv } from "../../../src/server/launcher/child-env.js";
import {
  ReaperNeedsDesktopAppError,
  resolveLauncherReaperPath,
} from "../../../src/server/launcher/reaper-path.js";
import {
  ACP_UNBOUND_GRACE_MS,
  confirmAcpBind,
  judgeAcpBind,
  noteAcpBoundTransportRemoved,
  resetAcpHandleBindForTests,
} from "../../../src/server/sessions/acp-handle-bind.js";
import { type AcpSettings, TANDEM_ACP_HANDLE_HEADER } from "../../../src/shared/acp/contract.js";

const stop = vi.hoisted(() => ({ stuck: false }));
vi.mock("../../../src/server/acp/child-stop.js", async (load) => {
  const real = await load<typeof import("../../../src/server/acp/child-stop.js")>();
  return {
    ...real,
    stopAcpChild: async (...args: Parameters<typeof real.stopAcpChild>) =>
      !stop.stuck && (await real.stopAcpChild(...args)),
  };
});

/**
 * The managed agent's engine against a stand-in agent, started through the real
 * `tandem-reaper` (ADR-060), once as each agent speaks. `mock-acp-agent.mjs` plays a script and keeps a
 * log; what these tests assert is what the agent saw and what the user is told.
 */

const MOCK_AGENT = path.resolve(import.meta.dirname, "../../helpers/mock-acp-agent.mjs");
const launchOverride = { command: process.execPath, args: [MOCK_AGENT] };
const AGENTS = {
  opencode: {
    adapter: createOpenCodeAdapter({ launchOverride }),
    projectFolder: ".opencode",
    signInError: "Invalid API key",
  },
  codex: {
    adapter: createCodexAdapter({ launchOverride }),
    projectFolder: ".codex",
    signInError: "Authentication required",
  },
} as const;
type Agent = keyof typeof AGENTS;

/**
 * Whether a reaper that can run is built. A fresh clone holds none, or an empty
 * file standing in for the desktop bundle's. CI's `check` job builds one and
 * sets TANDEM_REQUIRE_REAPER, so there a missing reaper fails, never skips.
 */
function realReaperBuilt(): boolean {
  if (process.env.TANDEM_REQUIRE_REAPER === "1") return true;
  try {
    return fs.statSync(resolveLauncherReaperPath()).size > 0;
  } catch {
    return false;
  }
}

type LogEntry = {
  start?: number;
  prompt?: string;
  answer?: string;
  cancel?: true;
  reply?: number | string;
  cwd?: string;
};

type Gates = { [K in keyof AcpGateDeps]?: boolean };

describe.skipIf(!realReaperBuilt()).each<Agent>(["opencode", "codex"])(
  "the managed agent under the real reaper (%s)",
  (agent) => {
    const { adapter, projectFolder, signInError } = AGENTS[agent];
    let root: string;
    let connections = 0;
    let mcp: http.Server;
    let sup: AcpSupervisor;
    let dir: string;
    let settings: AcpSettings;
    let gates: Gates;
    let notices: AcpNotice[];
    let noticesAbout: string[];
    let work: boolean;
    let unanswered: boolean;
    let otherAi: boolean;
    let reOwed: number;
    let runStarts: number;

    beforeAll(async () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-acp-engine-"));
      // The half of `POST /mcp` that binds a run, without the MCP server.
      mcp = http.createServer((req, res) => {
        const handle = req.headers[TANDEM_ACP_HANDLE_HEADER];
        const candidate = judgeAcpBind(typeof handle === "string" ? handle : undefined);
        const bound = candidate !== null && confirmAcpBind(candidate, `c${++connections}`);
        res.writeHead(bound ? 200 : 403).end();
      });
      await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
    });

    afterAll(async () => {
      await new Promise((resolve) => mcp.close(resolve));
      fs.rmSync(root, { recursive: true, force: true });
    });

    beforeEach(() => {
      vi.stubEnv("TANDEM_ACP", "1");
      vi.stubEnv("TANDEM_CODEX_AGENT", "1");
      selectManagedAgent(agent);
      dir = fs.mkdtempSync(path.join(root, "run-"));
      settings = { startMode: "auto", idleTimeoutMs: 0 };
      gates = {};
      notices = [];
      noticesAbout = [];
      work = true;
      unanswered = false;
      otherAi = false;
      reOwed = 0;
      runStarts = 0;
    });

    afterEach(async () => {
      stop.stuck = false;
      await sup.stop();
      resetManagedAgentForTests();
      resetAcpHandleBindForTests();
      vi.unstubAllEnvs();
    });

    const log = (): LogEntry[] => {
      try {
        const text = fs.readFileSync(path.join(dir, "log.jsonl"), "utf8");
        return text
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as LogEntry);
      } catch {
        return [];
      }
    };
    const starts = () => log().flatMap((e) => e.start ?? []);
    const prompts = () => log().flatMap((e) => e.prompt ?? []);
    const answers = () => log().flatMap((e) => e.answer ?? []);
    const state = () => sup.status().state;
    const eventually = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 15 });
    const settled = () => new Promise((resolve) => setTimeout(resolve, 250));
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    function create(
      script: { start?: object; turns?: object[][] },
      over: Partial<AcpSupervisorDeps> = {},
    ): AcpSupervisor {
      fs.writeFileSync(path.join(dir, "script.json"), JSON.stringify(script));
      const store: AcpSettingsStore = {
        read: () => settings,
        update: async (patch) => {
          settings = { ...settings, ...patch };
          return settings;
        },
      };
      const gate =
        (name: keyof AcpGateDeps, usual = false) =>
        () =>
          gates[name] ?? usual;
      sup = createAcpSupervisor({
        adapter: () => adapter,
        appDataDir: dir,
        settings: store,
        mcpAddress: () => ({ address: "127.0.0.1", port: (mcp.address() as AddressInfo).port }),
        reaperPath: resolveLauncherReaperPath,
        baseEnv: () => ({
          ...childEnv(),
          MOCK_ACP_DIR: dir,
          MOCK_ACP_DIALECT: agent,
          MOCK_ACP_MODE: "read-only",
        }),
        gates: {
          featureOn: gate("featureOn", true),
          shuttingDown: gate("shuttingDown"),
          selected: gate("selected", true),
          launcherDisabled: gate("launcherDisabled"),
          ownershipOn: gate("ownershipOn", true),
          storeReadOnly: gate("storeReadOnly"),
          deferred: gate("deferred"),
          walkthroughPending: gate("walkthroughPending"),
          localModelAnswers: gate("localModelAnswers"),
          refusal: () =>
            gates.refusal
              ? { error: "LICENSE_REQUIRED", kind: "unlicensed", message: "No licence." }
              : null,
        },
        otherAiLive: () => otherAi,
        workWaiting: () => work,
        unanswered: () => unanswered,
        reOwe: () => {
          reOwed += 1;
        },
        ownerOf: () => "tandem",
        notify: (notice, about) => {
          notices.push(notice);
          noticesAbout.push(about);
        },
        onRunStart: () => {
          runStarts += 1;
        },
        onChange: () => {},
        retryMs: 30,
        ...over,
      });
      return sup;
    }

    describe("waking", () => {
      it("starts, binds, and gives one fixed prompt for waiting work", async () => {
        create({ turns: [[{ tool: "tandem_checkInbox" }, { tool: "tandem_reply" }]] });
        sup.gateOpened();
        await eventually(() => expect(prompts()).toEqual([ACP_WAKE_PROMPT]));
        await eventually(() => expect(state()).toBe("ready"));
        await settled();
        // Work the agent left waiting does not earn it another turn.
        expect(prompts()).toHaveLength(1);
        expect(runStarts).toBe(1);
        expect(sup.isPresent()).toBe(true);
        expect(notices).toEqual([]);
        expect(log().find((e) => e.cwd)?.cwd).toBe(path.join(dir, "acp-workdir"));
      });

      it("prompts again for something new, also when it came during a turn", async () => {
        create({ turns: [[{ sleep: 150 }]] });
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(1));
        sup.wake({ work: true });
        await eventually(() => expect(prompts()).toHaveLength(2));
        expect(starts()).toHaveLength(1);
      });

      it("does not start for an event when nothing is waiting", async () => {
        work = false;
        create({});
        sup.wake({ work: true });
        await settled();
        expect(starts()).toEqual([]);
      });

      it("a message starts a stopped agent, unless another AI is there to take it", async () => {
        settings.startMode = "on-click";
        work = false;
        otherAi = true;
        create({});
        sup.gateOpened();
        sup.wake({ direct: true, work: true });
        await settled();
        expect(starts()).toEqual([]);
        otherAi = false;
        sup.wake({ direct: true, work: true });
        await eventually(() => expect(starts()).toHaveLength(1));
      });

      it("a decision on a suggestion reaches a running agent and never starts one", async () => {
        work = false;
        settings.startMode = "on-click";
        create({});
        sup.wake({ news: true });
        await settled();
        expect(starts()).toEqual([]);
        await sup.start();
        await eventually(() => expect(state()).toBe("ready"));
        sup.wake({ news: true });
        await eventually(() => expect(prompts()).toHaveLength(1));
      });

      it("wakes raised while the run is announced are part of that run", async () => {
        create({}, { onRunStart: () => sup.wake({ work: true }) });
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(1));
        await settled();
        expect(prompts()).toHaveLength(1);
      });
    });

    describe("gates", () => {
      const closing: Array<[keyof AcpGateDeps, boolean]> = [
        ["featureOn", false],
        ["shuttingDown", true],
        ["selected", false],
        ["launcherDisabled", true],
        ["ownershipOn", false],
        ["storeReadOnly", true],
        ["deferred", true],
        ["walkthroughPending", true],
        ["localModelAnswers", true],
        ["refusal", true],
      ];

      it("work that came while one was closed starts it in on-click mode too", async () => {
        settings.startMode = "on-click";
        gates.refusal = true;
        create({});
        sup.wake({ direct: true, work: true });
        await settled();
        delete gates.refusal;
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(1));
      });

      it("says that it waits for the setup window, and for nothing else that way", async () => {
        gates.walkthroughPending = true;
        create({});
        expect(sup.status()).toMatchObject({ state: "stopped", waitsForSetup: true });
        delete gates.walkthroughPending;
        gates.storeReadOnly = true;
        expect(sup.status()).not.toHaveProperty("waitsForSetup");
        delete gates.storeReadOnly;
        expect(sup.status()).not.toHaveProperty("waitsForSetup");
      });

      it("a run whose connection is gone is stopped, and the next message starts another", async () => {
        create({});
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(1));
        await eventually(() => expect(state()).toBe("ready"));
        noteAcpBoundTransportRemoved(`c${connections}`);
        await eventually(() => expect(state()).toBe("stopped"));
        expect(sup.isPresent()).toBe(true);
        expect(notices).toEqual([]);
        sup.wake({ direct: true, work: true });
        await eventually(() => expect(starts()).toHaveLength(2));
      });

      it("a licence that runs out ends the turn once its connection is refused", async () => {
        create({ turns: [[{ hang: true }], []] });
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(1));
        gates.refusal = true;
        noteAcpBoundTransportRemoved(`c${connections}`);
        await vi.waitFor(() => expect(alive(starts()[0])).toBe(false), {
          timeout: ACP_UNBOUND_GRACE_MS + 5_000,
        });
        await eventually(() => expect(state()).toBe("unlicensed"));
        delete gates.refusal;
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(2));
      });

      it.each(closing)(
        "%s keeps it from starting, and it starts once that is gone",
        async (gate, shut) => {
          gates[gate] = shut;
          create({});
          sup.gateOpened();
          sup.wake({ direct: true, work: true });
          expect((await sup.start()).ok).toBe(false);
          await settled();
          expect(starts()).toEqual([]);
          delete gates[gate];
          sup.gateOpened();
          await eventually(() => expect(prompts()).toHaveLength(1));
        },
      );

      it("closing one ends the turn, its card and the process; opening it resumes", async () => {
        create({
          turns: [[{ tool: "tandem_edit", args: { documentId: "d" }, ask: true }], []],
        });
        sup.gateOpened();
        await eventually(() => expect(sup.permissions.count()).toBe(1));
        const [pid] = starts();
        gates.refusal = true;
        await sup.gateClosed();
        expect(alive(pid)).toBe(false);
        expect(sup.permissions.count()).toBe(0);
        expect(state()).toBe("unlicensed");
        expect(sup.isPresent()).toBe(false);
        delete gates.refusal;
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(2));
        expect(starts()).toHaveLength(2);
        expect(notices).toEqual([]);
      });

      it("one that closes while it starts stops it before it is prompted", async () => {
        create({ start: { noBind: true } });
        sup.gateOpened();
        await eventually(() => expect(starts()).toHaveLength(1));
        gates.localModelAnswers = true;
        await sup.gateClosed();
        expect(alive(starts()[0])).toBe(false);
        await settled();
        expect(prompts()).toEqual([]);
        expect(notices).toEqual([]);
      });

      it("Off stops it, and Start while Off means on click", async () => {
        create({});
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(1));
        settings.startMode = "off";
        await sup.startModeChanged();
        sup.wake({ direct: true, work: true });
        await settled();
        expect(starts()).toHaveLength(1);
        expect(sup.isPresent()).toBe(false);
        await sup.start();
        await eventually(() => expect(starts()).toHaveLength(2));
        expect(settings.startMode).toBe("on-click");
      });
    });

    describe("Stop and cancel", () => {
      it("Stop during a start takes effect at once and lasts until the user writes", async () => {
        create({ start: { noBind: true } });
        sup.gateOpened();
        await eventually(() => expect(starts()).toHaveLength(1));
        expect(await sup.stop()).toBe(true);
        expect(alive(starts()[0])).toBe(false);
        sup.wake({ work: true });
        sup.gateOpened();
        await settled();
        expect(starts()).toHaveLength(1);
        expect(sup.isPresent()).toBe(false);
        sup.wake({ direct: true, work: true });
        await eventually(() => expect(starts()).toHaveLength(2));
      });

      it("cancel ends the turn, keeps the agent, and is not answered with a new turn", async () => {
        create({ turns: [[{ hang: true }]] });
        sup.gateOpened();
        await eventually(() => expect(state()).toBe("busy"));
        await eventually(() => expect(prompts()).toHaveLength(1));
        expect(sup.cancel()).toBe(true);
        await eventually(() => expect(state()).toBe("ready"));
        await settled();
        expect(prompts()).toHaveLength(1);
        expect(starts()).toHaveLength(1);
        expect(sup.cancel()).toBe(false);
      });

      it("an agent that ignores a cancel is stopped", async () => {
        create(
          { turns: [[{ ignoreCancel: true }]] },
          { turnTimings: { quietMs: 60_000, toolMs: 60_000, cancelMs: 80 } },
        );
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(1));
        sup.cancel();
        await eventually(() => expect(state()).toBe("stopped"));
        await eventually(() => expect(alive(starts()[0])).toBe(false));
        expect(notices).toEqual([]);
      });

      it("one that keeps talking after the cancel, or had a card up, is stopped too", async () => {
        const turnTimings = { quietMs: 60_000, toolMs: 60_000, cancelMs: 120 };
        const late = { sessionUpdate: "agent_message_chunk" };
        const card = { tool: "tandem_edit", args: { documentId: "d" }, ask: true };
        create(
          { turns: [[{ talkAfterCancel: late }], [card, { ignoreCancel: true }]] },
          { turnTimings },
        );
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(1));
        sup.cancel();
        await eventually(() => expect(alive(starts()[0])).toBe(false));
        sup.wake({ direct: true, work: true });
        await eventually(() => expect(sup.permissions.count()).toBe(1));
        sup.cancel();
        await eventually(() => expect(alive(starts()[1])).toBe(false));
        await eventually(() => expect(state()).toBe("stopped"));
      });

      it("a card asked for after a cancel is never shown", async () => {
        create({ turns: [[{ askAfterCancel: true }]] });
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(1));
        sup.cancel();
        await eventually(() => expect(answers()).toEqual(["cancelled"]));
        expect(sup.permissions.count()).toBe(0);
      });

      it("a process that will not exit leaves nothing else to start", async () => {
        create({});
        sup.gateOpened();
        await eventually(() => expect(state()).toBe("ready"));
        stop.stuck = true;
        expect(await sup.stop()).toBe(false);
        expect(sup.status().lastError).toBe("stop-failed");
        expect(notices.at(-1)).toEqual({ kind: "stopped", failure: { code: "stop-failed" } });
        await sup.start();
        await settled();
        expect(starts()).toHaveLength(1);
        // A switch to the other agent that fails on it keeps the reason on show.
        expect(await sup.release()).toBe(false);
        expect(sup.status().lastError).toBe("stop-failed");
        stop.stuck = false;
        expect(await sup.release()).toBe(true);
        expect(sup.status().lastError).toBeUndefined();
        expect(alive(starts()[0])).toBe(false);
      });

      it("an idle agent stops, still counts as present, and comes back", async () => {
        settings.idleTimeoutMs = 60;
        create({});
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(1));
        await eventually(() => expect(state()).toBe("stopped"));
        expect(sup.isPresent()).toBe(true);
        sup.wake({ work: true });
        await eventually(() => expect(prompts()).toHaveLength(2));
      });
    });

    describe("failures", () => {
      it("tries a crashed turn once more, with its work owed again, then says so", async () => {
        create({ turns: [[{ exit: 1 }], [{ error: "boom" }]] });
        sup.gateOpened();
        await eventually(() =>
          expect(notices).toEqual([{ kind: "turn-failed", reason: "error", changed: false }]),
        );
        await settled();
        expect(prompts()).toHaveLength(2);
        expect(starts()).toHaveLength(2);
        expect(reOwed).toBe(2);
        sup.wake({ work: true });
        await eventually(() => expect(prompts()).toHaveLength(3));
      });

      it("never repeats a turn that already changed something", async () => {
        create({ turns: [[{ tool: "tandem_comment" }, { exit: 1 }]] });
        sup.gateOpened();
        await eventually(() =>
          expect(notices).toEqual([{ kind: "turn-failed", reason: "crashed", changed: true }]),
        );
        await eventually(() => expect(starts()).toHaveLength(2));
        await settled();
        expect(prompts()).toHaveLength(1);
      });

      it("stays down after three crashes in a row, until the user starts it", async () => {
        create({ start: { exit: 7, stderr: "mock: bad config" } });
        sup.gateOpened();
        await eventually(() => expect(notices).toHaveLength(1));
        await settled();
        expect(starts()).toHaveLength(3);
        expect(sup.status()).toMatchObject({ state: "error", lastError: "crashed" });
        // Codex's own words are kept back.
        const detail = agent === "codex" ? "in a terminal" : "bad config";
        expect(sup.status().lastErrorDetail).toContain(detail);
        sup.wake({ direct: true, work: true });
        await settled();
        expect(starts()).toHaveLength(3);
        await sup.start();
        await eventually(() => expect(starts().length).toBeGreaterThan(3));
      });

      it("says when the agent needs a sign-in, without trying again", async () => {
        create({ turns: [[{ error: signInError }]] });
        sup.gateOpened();
        await eventually(() => expect(sup.status().lastError).toBe("auth-required"));
        await settled();
        expect(prompts()).toHaveLength(1);
        expect(notices).toHaveLength(1);
        // Signed in meanwhile: the next message is enough.
        sup.wake({ direct: true, work: true });
        await eventually(() => expect(prompts()).toHaveLength(2));
      });

      /** How each agent says that its plan or provider has run out. */
      const overLimit = {
        error: "Internal error: no",
        ...(agent === "codex" ? { code: -32003 } : { data: { errorName: "provider.quota" } }),
      };

      it("says when a usage limit is reached, stops, and says if edits were already made", async () => {
        const refused = overLimit;
        create({ turns: [[{ tool: "tandem_comment" }, refused]] });
        sup.gateOpened();
        const stopped = { kind: "stopped", failure: { code: "usage-limit" }, changed: true };
        await eventually(() => expect(notices).toEqual([stopped]));
        await settled();
        expect(prompts()).toHaveLength(1);
        expect(sup.status()).toMatchObject({ state: "error", lastError: "usage-limit" });
        expect(starts().filter(alive)).toEqual([]);
        expect(reOwed).toBe(1);
        // Another AI may be the one written to; Start always works.
        otherAi = true;
        sup.wake({ direct: true, work: true });
        await settled();
        expect(prompts()).toHaveLength(1);
        await sup.start();
        await eventually(() => expect(prompts()).toHaveLength(2));
      });

      const retry = (value: unknown) => ({
        raw: { sessionUpdate: "session_info_update", _meta: { "opencode/retry": value } },
      });
      const limit = retry({ attempt: 1, error: { type: "provider.rate-limit", status: 429 } });

      it("does not blame a limit when the try after it is only slow", async () => {
        create(
          { turns: [[limit, retry(null), { hang: true }], []] },
          { turnTimings: { quietMs: 200, toolMs: 5_000, cancelMs: 5_000 } },
        );
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(2));
        expect(sup.status().lastError).not.toBe("usage-limit");
      });

      it("gives a try its full time after a long wait", async () => {
        create(
          { turns: [[limit, { sleep: 500 }, retry(null), { sleep: 500 }]] },
          { turnTimings: { quietMs: 800, toolMs: 5_000, cancelMs: 5_000 } },
        );
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(1));
        await eventually(() => expect(state()).toBe("ready"));
        expect(log().some((e) => e.cancel)).toBe(false);
      });

      it("counts a finished edit whose update also carries a retry", async () => {
        const refused = overLimit;
        create({ turns: [[{ tool: "tandem_comment", _meta: limit.raw._meta }, refused]] });
        sup.gateOpened();
        await eventually(() => expect(notices).toHaveLength(1));
        expect(notices[0]).toMatchObject({ changed: true });
      });

      // Codex reports no retries.
      if (agent !== "codex")
        it("ends a turn that does nothing but retry its model", async () => {
          const again = Array.from({ length: 40 }, () => [
            limit,
            { sleep: 25 },
            retry(null),
          ]).flat();
          create(
            { turns: [[...again, { hang: true }]] },
            { turnTimings: { quietMs: 300, toolMs: 5_000, cancelMs: 200 } },
          );
          sup.gateOpened();
          await eventually(() => expect(sup.status().lastError).toBe("usage-limit"));
          expect(prompts()).toHaveLength(1);
        });

      it("tells an install without the desktop app's helper that it can't run the agent", async () => {
        create(
          {},
          {
            reaperPath: () => {
              throw new ReaperNeedsDesktopAppError();
            },
          },
        );
        sup.gateOpened();
        await eventually(() => expect(sup.status().lastError).toBe("needs-desktop-app"));
        expect(sup.launcherFacts().startable).toBe(false);
        expect(sup.status().lastErrorDetail).toBeUndefined();
      });

      it("starts anew when Codex has lost the session", async () => {
        create({ turns: [[{ error: "Start a new session.", code: 1001 }], []] });
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(2));
        expect(starts()).toHaveLength(agent === "codex" ? 2 : 1);
        expect(starts().filter(alive)).toHaveLength(1);
        expect(reOwed).toBe(1);
      });

      it("names the agent whose work failed, whichever is chosen by then", async () => {
        const other = AGENTS[agent === "codex" ? "opencode" : "codex"].adapter;
        let chosen: typeof adapter = adapter;
        create({ turns: [[{ exit: 1 }], [{ error: "boom" }]] }, { adapter: () => chosen });
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(2));
        chosen = other;
        await eventually(() => expect(noticesAbout).toEqual([agent]));
      });

      it("says when the agent asks for a sign-in instead of a session", async () => {
        create({ start: { refuse: { code: -32000, message: "Authentication required" } } });
        sup.gateOpened();
        await eventually(() => expect(sup.status().lastError).toBe("auth-required"));
        await settled();
        expect(starts()).toHaveLength(1);
      });

      it("does not take any refusal that speaks of signing in for that", async () => {
        create({ start: { refuse: { code: -32603, message: "authentication server down" } } });
        sup.gateOpened();
        await eventually(() => expect(sup.status().lastError).toBe("handshake-failed"));
      });

      it("counts a turn the agent ends as cancelled by itself as the agent says", async () => {
        create({ turns: [[{ endAs: "cancelled" }], [{ endAs: "cancelled" }]] });
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(agent === "codex" ? 2 : 1));
        await settled();
        const failed = { kind: "turn-failed", reason: "error", changed: false };
        expect(notices).toEqual(agent === "codex" ? [failed] : []);
      });

      it("waits for a first answer as long as the agent's adapter says", async () => {
        const waits = (firstAnswerMs: number) =>
          create({ start: { silent: true } }, { adapter: () => ({ ...adapter, firstAnswerMs }) });
        waits(100);
        sup.gateOpened();
        await eventually(() => expect(sup.status().lastError).toBeDefined());
        await sup.stop();

        waits(60_000);
        sup.gateOpened();
        const before = starts().length;
        await eventually(() => expect(starts().length).toBeGreaterThan(before));
        await settled();
        expect(state()).toBe("starting");
        // A Stop still takes effect at once, however long the wait may be.
        await sup.stop();
        expect(starts().filter(alive)).toEqual([]);
      });

      it("stops a run that never connects back", async () => {
        create({ start: { noBind: true } }, { bindTimeoutMs: 100 });
        sup.gateOpened();
        await eventually(() => expect(sup.status().lastError).toBe("bind-failed"));
        expect(prompts()).toEqual([]);
        expect(starts().filter(alive)).toEqual([]);
      });

      it("tells the user when a turn ends without an answer", async () => {
        unanswered = true;
        create({ turns: [[{ tool: "tandem_checkInbox" }], [{ tool: "tandem_reply" }]] });
        sup.gateOpened();
        await eventually(() => expect(notices).toEqual([{ kind: "no-answer" }]));
        sup.wake({ work: true });
        await eventually(() => expect(prompts()).toHaveLength(2));
        await eventually(() => expect(state()).toBe("ready"));
        expect(notices).toHaveLength(1);
      });

      it("gives a long tool call its time and cuts off silence", async () => {
        create(
          { turns: [[{ raw: { sessionUpdate: "tool_call", toolCallId: "t" } }, { sleep: 400 }]] },
          { turnTimings: { quietMs: 100, toolMs: 5_000, cancelMs: 5_000 } },
        );
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(1));
        await eventually(() => expect(state()).toBe("ready"));
        expect(log().some((e) => e.cancel)).toBe(false);
        fs.writeFileSync(
          path.join(dir, "script.json"),
          JSON.stringify({ turns: [[], [{ hang: true }], []] }),
        );
        sup.wake({ work: true });
        await eventually(() => expect(log().some((e) => e.cancel)).toBe(true));
        await eventually(() => expect(prompts()).toHaveLength(3));
        expect(notices).toEqual([]);
      });
    });

    describe("limits", () => {
      it("stops an agent that does not run under Tandem's profile", async () => {
        create({ start: { agent: "build" } });
        sup.gateOpened();
        await eventually(() => expect(sup.status().lastError).toBe("policy-not-applied"));
        expect(starts()).toHaveLength(1);
        expect(prompts()).toEqual([]);
      });

      it("asks again once the session is open, and sends nothing when that fails", async () => {
        const resolveLaunch: typeof adapter.resolveLaunch = async (...given) => ({
          ...(await adapter.resolveLaunch(...given)),
          recheck: async () => ({ ok: false, code: "config-conflict", detail: "Look there." }),
        });
        create({}, { adapter: () => ({ ...adapter, resolveLaunch }) });
        sup.gateOpened();
        await eventually(() => expect(sup.status().lastError).toBe("config-conflict"));
        expect(sup.status().lastErrorDetail).toBe("Look there.");
        await eventually(() => expect(starts().filter(alive)).toEqual([]));
        expect(prompts()).toEqual([]);
      });

      it("gives up what it asks before a start when it is stopped", async () => {
        let given: AbortSignal | undefined;
        const resolveLaunch: typeof adapter.resolveLaunch = (_ctx, signal) => {
          given = signal;
          return new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")));
          });
        };
        create({}, { adapter: () => ({ ...adapter, resolveLaunch }) });
        sup.gateOpened();
        await eventually(() => expect(given).toBeDefined());
        await sup.stop();
        expect(given?.aborted).toBe(true);
        expect(state()).toBe("stopped");
        expect(starts()).toEqual([]);
        expect(notices).toEqual([]);
      });

      it("stops one that leaves the profile later", async () => {
        const raw = { sessionUpdate: "current_mode_update", currentModeId: "build" };
        create({ turns: [[{ raw }, { hang: true }]] });
        sup.gateOpened();
        await eventually(() => expect(sup.status().lastError).toBe("policy-not-applied"));
        await settled();
        expect(starts().filter(alive)).toEqual([]);
      });

      it("stops one that ran a tool which is not Tandem's", async () => {
        create({ turns: [[{ foreign: "bash" }, { hang: true }]] });
        sup.gateOpened();
        await eventually(() => expect(sup.status().lastError).toBe("policy-not-applied"));
        await eventually(() => expect(starts().filter(alive)).toEqual([]));
        expect(starts()).toHaveLength(1);
        expect(notices).toEqual([{ kind: "stopped", failure: { code: "policy-not-applied" } }]);
      });

      it("stops one that runs such a tool between two turns", async () => {
        create({ turns: [[{ later: { foreign: "bash" } }]] });
        sup.gateOpened();
        await eventually(() => expect(sup.status().lastError).toBe("policy-not-applied"));
        await eventually(() => expect(alive(starts()[0])).toBe(false));
      });

      it("does not start under a folder with the agent's files, the user's home apart", async () => {
        const stray = path.join(dir, projectFolder);
        fs.mkdirSync(stray);
        create({});
        sup.gateOpened();
        await eventually(() => expect(sup.status().lastError).toBe("workdir-not-empty"));
        expect(sup.status().lastErrorDetail).toContain(stray);
        expect(starts()).toEqual([]);
        const work = path.join(dir, "acp-workdir");
        expect(strayProjectFile(work, [projectFolder], [os.homedir(), dir])).toBeUndefined();
        expect(strayProjectFile(work, [projectFolder], [os.homedir()])).toBe(stray);
      });

      it("gives the reaper time to kill the agent before it is killed itself", () => {
        const reaper = fs.readFileSync(
          path.resolve(import.meta.dirname, "../../../reaper/src/common.rs"),
          "utf8",
        );
        const grace = Number(/GRACE_PERIOD_SECS[^=]*= (\d+)/.exec(reaper)?.[1]);
        expect(STOP_TIMINGS.termMs).toBeGreaterThan(grace * 1_000);
      });

      it("reads a run by the agent that started it, whichever is chosen by then", async () => {
        const other = AGENTS[agent === "codex" ? "opencode" : "codex"].adapter;
        let chosen: typeof adapter = adapter;
        const args = { documentId: "d" };
        const turn = [{ request: "x/y" }, { tool: "tandem_edit", args, ask: true }];
        create({ turns: [turn] }, { adapter: () => chosen });
        sup.gateOpened();
        await eventually(() => expect(prompts()).toHaveLength(1));
        chosen = other;
        await eventually(() => expect(sup.permissions.list().pending[0]?.tool).toBe("tandem_edit"));
      });

      it("refuses a card for a tool that is not Tandem's, and every other request", async () => {
        create({
          turns: [[{ foreign: "bash", ask: true }, { request: "fs/read_text_file" }]],
        });
        sup.gateOpened();
        await eventually(() => expect(answers()).toEqual(["reject"]));
        await eventually(() => expect(log().some((e) => e.reply === -32601)).toBe(true));
        expect(sup.permissions.count()).toBe(0);
      });

      it("does not start in a folder that has something in it", async () => {
        create({});
        fs.mkdirSync(path.join(dir, "acp-workdir"));
        fs.writeFileSync(path.join(dir, "acp-workdir", "plugin.ts"), "");
        sup.gateOpened();
        await eventually(() => expect(sup.status().lastError).toBe("workdir-not-empty"));
        expect(starts()).toEqual([]);
      });

      it("shows the call once its arguments arrive, and Allow lets it run", async () => {
        // `tandem_open` needs no open document to name what it acts on.
        const args = { filePath: path.join(root, "notes.md") };
        create({ turns: [[{ tool: "tandem_open", args, ask: true, lateInput: true }]] });
        sup.gateOpened();
        await eventually(() => expect(sup.permissions.list().pending[0]?.target).toBeDefined());
        const [card] = sup.permissions.list().pending;
        const once = card.options.find((o) => o.kind === "allow_once")?.optionId ?? "";
        expect(card).toMatchObject({ tool: "tandem_open", target: { name: "notes.md" } });
        expect(sup.permissions.allow(card.requestId, once, card.digest).ok).toBe(true);
        await eventually(() => expect(answers()).toEqual(["once"]));
        await eventually(() => expect(state()).toBe("ready"));
      });
    });
  },
);
