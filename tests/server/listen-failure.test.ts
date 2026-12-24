import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exitOnStartupFailure, portFailureMessage } from "../../src/server/listen-failure.js";
import { closeMcpSession, startMcpServerHttp } from "../../src/server/mcp/server.js";
import { isShuttingDown } from "../../src/server/shutdown-state.js";
import { startHocuspocus } from "../../src/server/yjs/provider.js";
import { allocPort } from "../helpers/alloc-port.js";

vi.mock("../../src/server/shutdown-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/shutdown-state.js")>()),
  isShuttingDown: vi.fn(() => false),
}));

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER_DIR = path.join(REPO_ROOT, "src/server");

/** Another program on `port` that answers every request, like a stranger's web server. */
async function holdPort(port: number): Promise<http.Server> {
  const holder = http.createServer((_req, res) => res.end("other program"));
  holder.listen(port, "127.0.0.1");
  await once(holder, "listening");
  return holder;
}

const release = (holder: http.Server) => new Promise((resolve) => holder.close(resolve));

describe("a bind on a held port rejects", () => {
  let holder: http.Server;
  let port: number;

  beforeEach(async () => {
    holder = await holdPort(0);
    port = (holder.address() as AddressInfo).port;
  });
  afterEach(async () => {
    await closeMcpSession();
    await release(holder);
  });

  it("startMcpServerHttp", async () => {
    await expect(startMcpServerHttp(port, "127.0.0.1")).rejects.toMatchObject({
      code: "EADDRINUSE",
      syscall: "listen",
      port,
    });
  });

  it("startHocuspocus", async () => {
    await expect(startHocuspocus(port)).rejects.toMatchObject({
      code: "EADDRINUSE",
      syscall: "listen",
      port,
    });
  });
});

/**
 * The bug class: a listener whose failure nobody hears. Express 5's
 * `app.listen(port, cb)` calls `cb` for a failed bind too, and Hocuspocus's
 * `listen()` never settles. A new listener in the server has to be added here,
 * with a test like the two above that its failure is reported.
 */
it("only the reviewed listeners exist in src/server", async () => {
  const found: string[] = [];
  for (const file of await fs.readdir(SERVER_DIR, { recursive: true })) {
    if (!file.endsWith(".ts")) continue;
    const src = (await fs.readFile(path.join(SERVER_DIR, file), "utf8"))
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
    for (const [, receiver] of src.matchAll(/([\w$)\]]+)\s*[?!]?\.\s*listen\s*\(/g)) {
      found.push(`${file.replace(/\\/g, "/")}: ${receiver}`);
    }
  }
  expect(found.sort()).toEqual([
    "mcp/server.ts: app",
    "platform.ts: srv",
    "yjs/provider.ts: hocuspocusInstance",
  ]);
});

describe("portFailureMessage", () => {
  const listenError = (code: string) =>
    Object.assign(new Error(`listen ${code}`), { code, syscall: "listen", port: 3479 });

  it("names the port and the way out", () => {
    const message = portFailureMessage(listenError("EADDRINUSE"));
    expect(message).toContain("port 3479 is still in use");
    expect(message).toContain("TANDEM_MCP_PORT");
  });

  it("does not claim a program holds a port the system refused", () => {
    const message = portFailureMessage(listenError("EACCES"), "win32");
    expect(message).toContain("Windows did not let it use port 3479 (EACCES)");
    expect(message).not.toContain("still in use");
  });

  it("suggests a restart only for Windows, which reserves ports", () => {
    expect(portFailureMessage(listenError("EACCES"), "win32")).toContain("Restart the computer");
    for (const code of ["EACCES", "EADDRNOTAVAIL"]) {
      const message = portFailureMessage(listenError(code), "linux");
      expect(message).toContain(`(${code})`);
      expect(message).not.toMatch(/restart/i);
    }
  });

  it("leaves every other error alone", () => {
    expect(portFailureMessage(new Error("boom"))).toBeNull();
    expect(portFailureMessage(Object.assign(new Error("x"), { syscall: "connect", port: 1 }))).toBe(
      null,
    );
    expect(portFailureMessage("listen")).toBeNull();
  });
});

describe("exitOnStartupFailure", () => {
  afterEach(() => vi.restoreAllMocks());

  it("exits 1, but never cuts off a shutdown that is saving", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);

    vi.mocked(isShuttingDown).mockReturnValueOnce(true);
    exitOnStartupFailure(new Error("late"));
    expect(exit).not.toHaveBeenCalled();

    exitOnStartupFailure(new Error("boom"));
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});

/**
 * The real entry point. `freePort` would kill the port's holder, which here is
 * the vitest worker, so its process lookups are made to fail: that is also what
 * a user sees when the holder belongs to another account or respawns.
 */
const NO_PORT_KILL = `data:text/javascript,${encodeURIComponent(`
  import cp from "node:child_process";
  import { syncBuiltinESMExports } from "node:module";
  cp.execSync = cp.execFileSync = () => { throw new Error("no process lookup in this test"); };
  syncBuiltinESMExports();
`)}`;

describe("a full start with a port held", () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function start(transport: "http" | "stdio", held: "mcp" | "ws") {
    const ports = { mcp: await allocPort(), ws: await allocPort() };
    const holder = await holdPort(ports[held]);
    cleanups.push(() => release(holder));
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-busy-port-"));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 }));

    const inherited = Object.entries(process.env).filter(([key]) => !key.startsWith("TANDEM_"));
    const proc: ChildProcess = spawn(
      process.execPath,
      ["--import", NO_PORT_KILL, "--import", "tsx", "src/server/index.ts"],
      {
        cwd: REPO_ROOT,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...Object.fromEntries(inherited),
          TANDEM_TRANSPORT: transport,
          TANDEM_PORT: String(ports.ws),
          TANDEM_MCP_PORT: String(ports.mcp),
          TANDEM_APP_DATA_DIR: path.join(tmp, "app-data"),
          TANDEM_NO_SAMPLE: "1",
          TANDEM_DISABLE_LAUNCHER: "1",
          HOME: tmp,
          USERPROFILE: tmp,
          APPDATA: path.join(tmp, "AppData", "Roaming"),
          LOCALAPPDATA: path.join(tmp, "AppData", "Local"),
          XDG_DATA_HOME: path.join(tmp, ".local", "share"),
          XDG_CONFIG_HOME: path.join(tmp, ".config"),
        },
      },
    );
    let stderr = "";
    let stdout = "";
    proc.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    proc.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    // The old bug never exits, so give up rather than hang; longer than the
    // server's own 15s wait for the port.
    const giveUp = setTimeout(() => proc.kill("SIGKILL"), 60_000);
    const [code] = await once(proc, "close");
    clearTimeout(giveUp);
    return { code, stderr, stdout, port: ports[held] };
  }

  // One test for all three, side by side: each spends 15s waiting for the port.
  it("stops with one plain message, and never prints the ready banner", async () => {
    const runs = await Promise.all([
      start("http", "mcp"),
      start("http", "ws"),
      start("stdio", "ws"),
    ]);
    for (const { code, stderr, stdout, port } of runs) {
      expect(stderr).toContain(`Tandem could not start: port ${port} is still in use`);
      expect(code).toBe(1);
      expect(stderr).not.toContain("Open your AI client");
      expect(stderr).not.toContain("FATAL");
      expect(stdout).toBe("");
    }
  }, 90_000);
});
