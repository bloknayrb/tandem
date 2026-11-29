/**
 * #1610 PR 2 — the boot sweep's "settled" mark, which gates the first-run
 * route's `staleEntryClients`. It must be set whatever the sweep does: run,
 * throw, or be skipped for a read-only store. A mark that is never set fails
 * safe (no nudge ever), so nothing else would notice it going missing.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const refresh = vi.fn(async () => {});
vi.mock("../../../src/server/integrations/apply.js", () => ({
  refreshAllMcpEntryBinaries: () => refresh(),
}));

const { _resetBootSweepForTests, bootSweepSettled, runBootSweep } = await import(
  "../../../src/server/integrations/stale-entry-nudge.js"
);

describe("runBootSweep", () => {
  afterEach(() => {
    _resetBootSweepForTests();
    refresh.mockReset();
  });

  it("runs the sweep, then marks it settled", async () => {
    let settledDuring: boolean | undefined;
    refresh.mockImplementation(async () => {
      settledDuring = bootSweepSettled();
    });
    expect(bootSweepSettled()).toBe(false);
    await runBootSweep(false);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(settledDuring).toBe(false);
    expect(bootSweepSettled()).toBe(true);
  });

  it("marks it settled when the sweep throws, and passes the error on", async () => {
    refresh.mockRejectedValue(new Error("EPERM"));
    await expect(runBootSweep(false)).rejects.toThrow("EPERM");
    expect(bootSweepSettled()).toBe(true);
  });

  it("skips the sweep for a read-only store and still marks it settled", async () => {
    await runBootSweep(true);
    expect(refresh).not.toHaveBeenCalled();
    expect(bootSweepSettled()).toBe(true);
  });

  it("is what the server's boot runs (no other caller marks the sweep settled)", () => {
    const index = fs.readFileSync(path.join(process.cwd(), "src/server/index.ts"), "utf-8");
    expect(index).toMatch(/runBootSweep\(isStoreReadOnly\(\)\)/);
    expect(index).not.toMatch(/refreshAllMcpEntryBinaries/);
  });
});
