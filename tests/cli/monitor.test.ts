import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `tandem monitor` was removed in 1.5. A plugin from before 1.3 runs it pinned to
 * its own version, so it never reaches this branch; whoever types it is told
 * what replaced it. stdout stays empty: that plugin's host turned each stdout
 * line into a model turn.
 */
describe("tandem monitor, removed in 1.5", () => {
  it("says so on stderr, writes nothing on stdout, and exits 1", async () => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", resolve(__dirname, "../../src/cli/index.ts"), "monitor"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    const code = await new Promise<number | null>((r) => child.on("close", r));

    expect(stderr).toContain("`tandem monitor` was removed in Tandem 1.5");
    expect(stderr).toContain("Update the Tandem plugin");
    expect(stdout).toBe("");
    expect(code).toBe(1);
  }, 30_000);
});
