import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Ctrl+C must leave the `tandem` command alive until its server has saved and
 * exited: on Windows the server dies with it. `update-notifier` is loaded as
 * the real command loads it, because the listener that killed this process
 * came from there (`when-exit`), not from `runStart`.
 */

const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: () => child,
}));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  existsSync: () => true,
}));

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
type Listener = NodeJS.SignalsListener;
let before: Map<(typeof SIGNALS)[number], Listener[]>;

beforeEach(() => {
  before = new Map(SIGNALS.map((s) => [s, process.listeners(s) as Listener[]]));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  for (const [sig, listeners] of before) {
    process.removeAllListeners(sig);
    for (const l of listeners) process.on(sig, l);
  }
  vi.restoreAllMocks();
});

describe("tandem's signals", () => {
  it("wait for the server, however often they come and whatever a package installed", async () => {
    await import("update-notifier");
    for (const sig of SIGNALS) {
      expect(process.listenerCount(sig), `${sig}: when-exit is loaded`).toBeGreaterThan(
        before.get(sig)?.length ?? 0,
      );
    }
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);

    const { runStart } = await import("../../src/cli/start.js");
    runStart();
    for (const sig of SIGNALS) {
      process.emit(sig, sig);
      process.emit(sig, sig);
      expect(process.listenerCount(sig), sig).toBe(1);
    }
    expect(kill).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledTimes(process.platform === "win32" ? 0 : 6);

    child.emit("exit", 0);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
