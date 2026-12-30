/**
 * A real server, its real signals: the open documents and their
 * tab order survive a signal and a restart. Hocuspocus installs its own
 * SIGINT/SIGTERM handlers unless told not to, and theirs exits the process
 * before Tandem has written a session.
 */

import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { ATOMIC_TEMP_PREFIX } from "../../src/server/file-io/index.js";
import {
  CTRL_ROOM,
  Y_MAP_DOCUMENT_META,
  Y_MAP_OPEN_DOCUMENTS,
} from "../../src/shared/constants.js";
import { allocPort } from "../helpers/alloc-port.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER_ENTRY = path.join(REPO_ROOT, "src/server/index.ts");
const CTRL_SESSION = `${CTRL_ROOM}.json`;
const NAMES = ["one.md", "two.md", "three.md"];

let child: ChildProcess | undefined;
let tmp: string | undefined;

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const gone = new Promise((resolve) => child?.once("close", resolve));
    child.kill("SIGKILL");
    await gone;
  }
  child = undefined;
  if (tmp) await fs.rm(tmp, { recursive: true, force: true });
});

/** Start the server on `tmp`'s app data; resolves once it answers. */
async function start(): Promise<{ base: string; proc: ChildProcess }> {
  const home = tmp as string;
  const [wsPort, mcpPort] = [await allocPort(), await allocPort()];
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("TANDEM_")) env[key] = value;
  }
  Object.assign(env, {
    TANDEM_APP_DATA_DIR: path.join(home, "app-data"),
    TANDEM_PORT: String(wsPort),
    TANDEM_MCP_PORT: String(mcpPort),
    TANDEM_NO_SAMPLE: "1",
    TANDEM_DISABLE_LAUNCHER: "1",
    HOME: home,
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
  });
  const proc = spawn(process.execPath, ["--import", "tsx", SERVER_ENTRY], {
    env,
    cwd: REPO_ROOT,
    stdio: "ignore",
  });
  child = proc;
  const base = `http://127.0.0.1:${mcpPort}`;
  await expect
    .poll(async () => (await fetch(`${base}/health`).catch(() => null))?.ok, { timeout: 30_000 })
    .toBe(true);
  return { base, proc };
}

const post = (base: string, route: string, body: unknown) =>
  fetch(`${base}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify(body),
  });

function terminate(proc: ChildProcess, signal: "SIGTERM" | "SIGHUP"): Promise<number | null> {
  const exited = new Promise<number | null>((resolve) => proc.once("close", resolve));
  proc.kill(signal);
  return exited;
}

/** The tabs a stopped server had open, in order, from the session it saved. */
async function tabNames(sessions: string): Promise<string[]> {
  const saved = JSON.parse(await fs.readFile(path.join(sessions, CTRL_SESSION), "utf-8"));
  const ctrl = new Y.Doc();
  Y.applyUpdate(ctrl, Buffer.from(saved.ydocState, "base64"));
  const list = ctrl.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_OPEN_DOCUMENTS);
  return (list as { fileName: string }[]).map((doc) => doc.fileName);
}

// Windows has no POSIX signals to send another process: `kill` ends it outright.
describe.skipIf(process.platform === "win32")("SIGTERM and SIGHUP", () => {
  it("saves the open documents, and the next start has the same tabs in the same order", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-signals-"));
    const first = await start();
    for (const name of NAMES) {
      const filePath = path.join(tmp, name);
      await fs.writeFile(filePath, `# ${name}\n`);
      expect((await post(first.base, "/api/open", { filePath })).ok).toBe(true);
    }
    expect(await terminate(first.proc, "SIGHUP")).toBe(0);
    const sessions = path.join(tmp, "app-data", "sessions");
    expect(await tabNames(sessions)).toEqual(NAMES);
    // The exit can cut off a background write and leave its temp file, which the next start sweeps.
    const saved = (await fs.readdir(sessions)).filter(
      (f) => f !== CTRL_SESSION && !f.startsWith(ATOMIC_TEMP_PREFIX),
    );
    expect(saved).toHaveLength(NAMES.length);

    const second = await start();
    expect(await terminate(second.proc, "SIGTERM")).toBe(0);
    expect(await tabNames(sessions)).toEqual(NAMES);
  }, 90_000);
});
