/**
 * #1610 PR 2 — the boot sweep's "settled" mark, which gates the first-run
 * route's `staleEntryClients`. It must be set whatever the sweep does: run,
 * throw, or be skipped for a read-only store. A mark that is never set fails
 * safe (no nudge ever), so nothing else would notice it going missing.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExistingMcpInstall } from "../../../src/server/integrations/existing-config.js";

const refresh = vi.fn(async () => {});
vi.mock("../../../src/server/integrations/apply.js", () => ({
  refreshAllMcpEntryBinaries: () => refresh(),
}));

const {
  _resetBootSweepForTests,
  markBootSweepSettled,
  runBootSweep,
  staleEntryCheckState,
  staleEntryClients,
} = await import("../../../src/server/integrations/stale-entry-nudge.js");

describe("runBootSweep", () => {
  afterEach(() => {
    _resetBootSweepForTests();
    refresh.mockReset();
  });

  it("runs the sweep, then marks it settled", async () => {
    let settledDuring: boolean | undefined;
    refresh.mockImplementation(async () => {
      settledDuring = staleEntryCheckState() === "ready";
    });
    expect(staleEntryCheckState()).toBe("pending");
    await runBootSweep(false);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(settledDuring).toBe(false);
    expect(staleEntryCheckState()).toBe("ready");
  });

  it("marks it settled when the sweep throws, and passes the error on", async () => {
    refresh.mockRejectedValue(new Error("EPERM"));
    await expect(runBootSweep(false)).rejects.toThrow("EPERM");
    expect(staleEntryCheckState()).toBe("ready");
  });

  // Second cloud review, item 7: a read-only process never ran the sweep (nor
  // the bridge probe), and the instance holding the lock may still be
  // migrating — so it names nothing, rather than reading "settled".
  it("skips the sweep for a read-only store, and then names nothing", async () => {
    await runBootSweep(true);
    expect(refresh).not.toHaveBeenCalled();
    expect(staleEntryCheckState()).toBe("off");
    const stale: ExistingMcpInstall = {
      target: { kind: "claude-desktop", label: "Claude Desktop", configPath: "/x/c.json" },
      status: "ok",
      tandemEntry: { command: "npx", args: ["-y", "tandem-editor@0.0.1", "mcp-stdio"] },
      tandemValidation: { status: "valid" },
      tandemCurrency: { kind: "stale", fields: ["npx-version"] },
    };
    expect(staleEntryClients([stale], [], staleEntryCheckState())).toEqual([]);
  });

  // Item 8: the test seams throw outside vitest, like apply.ts's.
  it("refuses its test seams outside vitest", () => {
    vi.stubEnv("VITEST", "");
    try {
      expect(() => markBootSweepSettled()).toThrow("test seam");
      expect(() => _resetBootSweepForTests()).toThrow("test seam");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("is what the server's boot runs (no other caller marks the sweep settled)", () => {
    const index = fs.readFileSync(path.join(process.cwd(), "src/server/index.ts"), "utf-8");
    expect(index).toMatch(/runBootSweep\(isStoreReadOnly\(\)\)/);
    expect(index).not.toMatch(/refreshAllMcpEntryBinaries/);
  });
});
