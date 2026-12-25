import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  executableName,
  HEALTH_APP_ID,
  isDesktopSidecarName,
  PORT_HELD_PREFIX,
  portHeldLines,
  type ReclaimDeps,
  readTandemHealth,
  reclaimPorts,
  systemReclaimDeps,
  type TandemHealth,
} from "../../src/server/port-reclaim.js";

const WS = 3478;
const MCP = 3479;

interface FakeProgram {
  port: number;
  pid: number;
  name: string | null;
  /** Survives being ended, like another account's process. */
  protected?: boolean;
  /** Lets go of the port by itself at this time. */
  leavesAt?: number;
  /** Listed on the port without being in the way, like a `[::1]` listener. */
  harmless?: boolean;
}

/** A computer with a clock that only moves when the code waits. */
function computer(programs: FakeProgram[], extra: Partial<ReclaimDeps> = {}) {
  let time = 0;
  const ended: number[] = [];
  const onPort = (port: number) =>
    programs.filter(
      (p) =>
        p.port === port &&
        (p.protected || !ended.includes(p.pid)) &&
        (p.leavesAt === undefined || time < p.leavesAt),
    );
  const deps: ReclaimDeps = {
    desktop: true,
    canBind: async (port) => onPort(port).every((p) => p.harmless),
    listeners: async (port) => ({ pids: onPort(port).map((p) => p.pid), hidden: false }),
    executableName: async (pid) => programs.find((p) => p.pid === pid)?.name ?? null,
    health: async () => null,
    end: async (pid) => {
      ended.push(pid);
    },
    sleep: async (ms) => {
      time += ms;
    },
    now: () => time,
    ...extra,
  };
  return { deps, ended, elapsed: () => time };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("reclaimPorts", () => {
  it("returns at once when the ports are free", async () => {
    const pc = computer([]);
    expect(await reclaimPorts([WS, MCP], pc.deps)).toEqual([]);
    expect(pc.elapsed()).toBe(0);
  });

  it("ends a leftover desktop server, known by its program name alone", async () => {
    const pc = computer([{ port: WS, pid: 50, name: "node-sidecar.exe" }]);
    expect(await reclaimPorts([WS, MCP], pc.deps)).toEqual([]);
    expect(pc.ended).toEqual([50]);
  });

  // `tandem` in a terminal, or `npm run dev:server`: it may hold unsaved work.
  it("leaves a running Tandem that is not the desktop app's, and says what it is", async () => {
    const pc = computer(
      [
        { port: WS, pid: 50, name: "node" },
        { port: MCP, pid: 50, name: "node" },
      ],
      { health: async () => ({ pid: 50, closing: false }) },
    );
    expect(await reclaimPorts([WS, MCP], pc.deps)).toEqual([
      { port: WS, pid: 50, name: "another Tandem" },
      { port: MCP, pid: 50, name: "another Tandem" },
    ]);
    expect(pc.ended).toEqual([]);
  });

  it("ends the desktop app's leftover server even while it still answers", async () => {
    const pc = computer([{ port: MCP, pid: 50, name: "node-sidecar" }], {
      health: async () => ({ pid: 50, closing: false }),
    });
    expect(await reclaimPorts([MCP], pc.deps)).toEqual([]);
    expect(pc.ended).toEqual([50]);
  });

  it.each([
    ["another program", "python.exe"],
    ["somebody's Node program", "node.exe"],
    ["a program the system will not name", null],
  ])("never ends %s, and names it", async (_what, name) => {
    const pc = computer([{ port: MCP, pid: 60, name }]);
    expect(await reclaimPorts([WS, MCP], pc.deps)).toEqual([{ port: MCP, pid: 60, name }]);
    expect(pc.ended).toEqual([]);
  });

  it("reports a holder the system hides", async () => {
    const pc = computer([{ port: MCP, pid: 60, name: "x" }], {
      listeners: async (port) => ({ pids: [], hidden: port === MCP }),
    });
    expect(await reclaimPorts([WS, MCP], pc.deps)).toEqual([{ port: MCP, pid: null, name: null }]);
  });

  it("does not take a health answer as cover for a different process on the port", async () => {
    const pc = computer([{ port: WS, pid: 60, name: "node" }], {
      health: async () => ({ pid: 50, closing: false }),
    });
    expect(await reclaimPorts([WS], pc.deps)).toHaveLength(1);
    expect(pc.ended).toEqual([]);
  });

  it("names every holder when both ports are taken", async () => {
    const pc = computer([
      { port: WS, pid: 60, name: "python" },
      { port: MCP, pid: 61, name: "ruby" },
    ]);
    const held = await reclaimPorts([WS, MCP], pc.deps);
    expect(held.map((h) => h.name)).toEqual(["python", "ruby"]);
  });

  it("ends the leftover on one port and reports the stranger on the other", async () => {
    const pc = computer([
      { port: WS, pid: 50, name: "node-sidecar" },
      { port: MCP, pid: 61, name: "ruby" },
    ]);
    expect(await reclaimPorts([WS, MCP], pc.deps)).toEqual([{ port: MCP, pid: 61, name: "ruby" }]);
    expect(pc.ended).toEqual([50]);
  });

  it("ignores a listener that is not in the way", async () => {
    const pc = computer([{ port: MCP, pid: 60, name: "python", harmless: true }]);
    expect(await reclaimPorts([WS, MCP], pc.deps)).toEqual([]);
    expect(pc.ended).toEqual([]);
  });

  it("waits for a program that is already closing", async () => {
    const pc = computer([{ port: MCP, pid: 60, name: "python", leavesAt: 2_000 }]);
    expect(await reclaimPorts([MCP], pc.deps)).toEqual([]);
    expect(pc.ended).toEqual([]);
  });

  it("lets a closing Tandem finish saving, and ends one that never does", async () => {
    const health = async (): Promise<TandemHealth> => ({ pid: 50, closing: true });
    const saving = computer([{ port: MCP, pid: 50, name: "node", leavesAt: 6_000 }], { health });
    expect(await reclaimPorts([MCP], saving.deps)).toEqual([]);
    expect(saving.ended).toEqual([]);

    const stuck = computer([{ port: MCP, pid: 50, name: "node" }], { health });
    expect(await reclaimPorts([MCP], stuck.deps)).toEqual([]);
    expect(stuck.ended).toEqual([50]);
  });

  // It closes the port that answers first, then saves with the other still open.
  it("waits for a closing Tandem that no longer answers", async () => {
    const pc = computer(
      [
        { port: WS, pid: 50, name: "node", leavesAt: 6_000 },
        { port: MCP, pid: 50, name: "node", leavesAt: 600 },
      ],
      { health: async () => (pc.elapsed() < 600 ? { pid: 50, closing: true } : null) },
    );
    expect(await reclaimPorts([WS, MCP], pc.deps)).toEqual([]);
    expect(pc.ended).toEqual([]);
  });

  it("gives a stranger its few seconds from when it stands alone in the way", async () => {
    const pc = computer(
      [
        { port: MCP, pid: 50, name: "node", leavesAt: 5_000 },
        { port: MCP, pid: 60, name: "python", leavesAt: 6_000 },
      ],
      { health: async () => (pc.elapsed() < 5_000 ? { pid: 50, closing: true } : null) },
    );
    expect(await reclaimPorts([MCP], pc.deps)).toEqual([]);
  });

  it("ends a leftover that holds both ports only once", async () => {
    const pc = computer([
      { port: WS, pid: 50, name: "node-sidecar" },
      { port: MCP, pid: 50, name: "node-sidecar" },
    ]);
    expect(await reclaimPorts([WS, MCP], pc.deps)).toEqual([]);
    expect(pc.ended).toEqual([50]);
  });

  it("reports a leftover that will not end, after trying once, by a name people know", async () => {
    const pc = computer([{ port: MCP, pid: 50, name: "node-sidecar", protected: true }]);
    expect(await reclaimPorts([MCP], pc.deps)).toEqual([
      { port: MCP, pid: 50, name: "another Tandem server" },
    ]);
    expect(pc.ended).toEqual([50]);
  });

  // Windows after an update: refused, with nobody listed. The bind decides.
  it("gives up quietly after 15s when nothing is listed", async () => {
    const pc = computer([], { canBind: async () => false });
    expect(await reclaimPorts([MCP], pc.deps)).toEqual([]);
    expect(pc.elapsed()).toBeGreaterThanOrEqual(15_000);
    // `HEALTH_TIMEOUT` in src-tauri/src/sidecar.rs (30s) has to stay above this.
    expect(pc.elapsed()).toBeLessThan(16_000);
  });

  it("never ends this process", async () => {
    const pc = computer([{ port: MCP, pid: process.pid, name: "node-sidecar" }]);
    await reclaimPorts([MCP], pc.deps);
    expect(pc.ended).toEqual([]);
  });

  // An npm `tandem` can reach here when only the WebSocket port is shared.
  it("leaves the desktop app's server alone unless the desktop app is starting", async () => {
    const pc = computer([{ port: WS, pid: 50, name: "node-sidecar" }], { desktop: false });
    expect(await reclaimPorts([WS], pc.deps)).toEqual([
      { port: WS, pid: 50, name: "the Tandem desktop app" },
    ]);
    expect(pc.ended).toEqual([]);
  });
});

describe("isDesktopSidecarName", () => {
  it("knows only the desktop app's own Node", () => {
    for (const name of [
      "node-sidecar",
      "node-sidecar.exe",
      "Node-Sidecar.EXE",
      "node-sidecar-x86_64-unknown-linux-gnu",
    ]) {
      expect(isDesktopSidecarName(name), name).toBe(true);
    }
    for (const name of [null, "", "node", "node.exe", "my-node-sidecar", "node-sidecars.exe"]) {
      expect(isDesktopSidecarName(name), String(name)).toBe(false);
    }
  });
});

describe("readTandemHealth", () => {
  let server: http.Server;
  let answer: unknown;
  let port: number;
  beforeEach(async () => {
    server = http.createServer((_req, res) => res.end(JSON.stringify(answer)));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as AddressInfo).port;
  });
  afterEach(() => new Promise((resolve) => server.close(resolve)));

  it("reads a Tandem, live or closing", async () => {
    answer = { app: HEALTH_APP_ID, status: "ok", pid: 7 };
    expect(await readTandemHealth(port)).toEqual({ pid: 7, closing: false });
    answer = { app: HEALTH_APP_ID, status: "shutting-down", pid: 7 };
    expect(await readTandemHealth(port)).toEqual({ pid: 7, closing: true });
  });

  it("refuses every other program's health answer", async () => {
    for (const other of [
      { status: "ok", version: "1.0.0", transport: "http", pid: 7 },
      { app: "other", status: "ok", pid: 7 },
      { app: HEALTH_APP_ID, status: "ok" },
      { app: HEALTH_APP_ID, status: "ok", pid: "7" },
      null,
      "tandem",
    ]) {
      answer = other;
      expect(await readTandemHealth(port), JSON.stringify(other)).toBeNull();
    }
  });
});

describe("with real processes", () => {
  const children: ChildProcess[] = [];
  const dirs: string[] = [];
  afterEach(async () => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
    }
    for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
  });

  /** A program that answers every request with `body`, on a port of its own. */
  async function program(body: string, exe = process.execPath, host = "127.0.0.1", at = 0) {
    const child = spawn(
      exe,
      [
        "-e",
        `require("http").createServer((q, r) => r.end((${body}))).listen(${at}, "${host}", function () { console.log(this.address().port) })`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    children.push(child);
    const [line] = await once(child.stdout as NodeJS.ReadableStream, "data");
    return { child, port: Number(String(line)), pid: child.pid as number };
  }

  const alive = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

  it("leaves another program running and names it", async () => {
    // It copies an older Tandem's answer: only the marker counts.
    const other = await program(
      `JSON.stringify({ status: "ok", version: "1", transport: "http", pid: process.pid })`,
    );
    const held = await reclaimPorts([other.port], {
      ...systemReclaimDeps(other.port),
      desktop: true,
    });
    expect(held).toEqual([
      { port: other.port, pid: other.pid, name: expect.stringMatching(/^node(\.exe)?$/i) },
    ]);
    expect(alive(other.child)).toBe(true);
  }, 30_000);

  // Being named as closing is what lets a start end a process.
  it("believes a closing answer only about the one process on the port", async () => {
    const other = await program(`"x"`);
    const closing = (pid: string) =>
      `JSON.stringify({ app: "tandem", status: "shutting-down", pid: ${pid} })`;
    const liar = await program(closing(String(other.pid)));
    expect(await readTandemHealth(liar.port)).toEqual({ pid: other.pid, closing: true });
    expect(await systemReclaimDeps(liar.port).health()).toBeNull();

    // Two programs can share a port number at different addresses.
    if (process.platform === "linux") {
      const neighbour = await program(`"x"`, process.execPath, "127.0.0.2");
      const beside = await program(
        closing(String(neighbour.pid)),
        process.execPath,
        "127.0.0.1",
        neighbour.port,
      );
      expect(beside.port).toBe(neighbour.port);
      expect(await systemReclaimDeps(beside.port).health()).toBeNull();
    }

    const tandem = await program(closing("process.pid"));
    expect(await systemReclaimDeps(tandem.port).health()).toEqual({
      pid: tandem.pid,
      closing: true,
    });
  }, 30_000);

  it("ends a leftover Tandem and gets its port", async () => {
    const leftover = await program(
      `JSON.stringify({ app: "tandem", status: "ok", pid: process.pid })`,
    );
    const exited = once(leftover.child, "exit");
    const deps = {
      ...systemReclaimDeps(leftover.port),
      desktop: true,
      executableName: async () => "node-sidecar",
    };
    expect(await reclaimPorts([leftover.port], deps)).toEqual([]);
    await exited;
    expect(await deps.canBind(leftover.port)).toBe(true);
  }, 30_000);

  it.skipIf(process.platform !== "linux")(
    "reads the program's file name, also after an update replaced it",
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-exe-"));
      dirs.push(dir);
      const exe = path.join(dir, "node-sidecar");
      await fs.copyFile(process.execPath, exe);
      await fs.chmod(exe, 0o755);
      const { pid } = await program(`"x"`, exe);
      expect(await executableName(pid)).toBe("node-sidecar");
      await fs.rm(exe);
      expect(await executableName(pid)).toBe("node-sidecar");
    },
    30_000,
  );
});

describe("portHeldLines", () => {
  it("names each holder for the user and hands the same list to the desktop shell", () => {
    const holders = [
      { port: WS, pid: 9, name: "the Tandem desktop app" },
      { port: MCP, pid: null, name: null },
    ];
    const [human, machine] = portHeldLines(holders);
    expect(human).toContain(
      "the Tandem desktop app (PID 9) is using port 3478, and another program is using port 3479",
    );
    expect(machine.startsWith(PORT_HELD_PREFIX)).toBe(true);
    expect(JSON.parse(machine.slice(PORT_HELD_PREFIX.length))).toEqual(holders);
  });
});

/**
 * The bug class: a start that ends whatever holds its port. A process id read
 * from a port lookup may only be ended here, after `classify` has judged it.
 */
it("port lookups are used only by port-reclaim.ts", async () => {
  const dir = path.resolve(import.meta.dirname, "../../src/server");
  const users: string[] = [];
  for (const file of await fs.readdir(dir, { recursive: true })) {
    if (!file.endsWith(".ts")) continue;
    const src = await fs.readFile(path.join(dir, file), "utf8");
    if (/parseLsofPids|parseSsPid|parseNetstatListeningPids|-sTCP:LISTEN/.test(src)) {
      users.push(file.replaceAll("\\", "/"));
    }
  }
  expect(users.sort()).toEqual(["platform.ts", "port-reclaim.ts"]);
});
