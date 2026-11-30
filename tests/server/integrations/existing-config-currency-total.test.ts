/**
 * #1610 review: the currency fields are an addition only. If what this build
 * would write cannot be worked out (`currentEntryExpectation` throws), the
 * reader must still answer, with the currency fields absent: both GETs read it,
 * and a 500 from first-run-needed would silently stop a real first-run user's
 * wizard from opening.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/server/integrations/entry-expectation.js", () => ({
  currentEntryExpectation: () => {
    throw new Error("expectation unavailable");
  },
}));

const { readExistingTandemEntries } = await import(
  "../../../src/server/integrations/existing-config.js"
);

describe("readExistingTandemEntries when the expectation throws", () => {
  let tmpHome: string;
  let prevAppData: string | undefined;

  beforeEach(async () => {
    tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tandem-existing-exp-"));
    prevAppData = process.env.APPDATA;
    process.env.APPDATA = tmpHome;
  });

  afterEach(async () => {
    if (prevAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prevAppData;
    await fs.promises.rm(tmpHome, { recursive: true, force: true });
  });

  it("still reads and validates the entries, leaving the currency fields absent", async () => {
    await fs.promises.writeFile(
      path.join(tmpHome, ".claude.json"),
      JSON.stringify({
        mcpServers: { tandem: { type: "http", url: "http://127.0.0.1:3479/mcp" } },
      }),
    );
    const installs = await readExistingTandemEntries({
      homeOverride: tmpHome,
      localAppDataOverride: tmpHome,
    });
    const cc = installs.find((i) => i.target.kind === "claude-code");
    expect(cc?.status).toBe("ok");
    expect(cc?.tandemValidation?.status).toBe("valid");
    expect(cc?.tandemCurrency).toBeUndefined();
    expect(cc?.channelCurrency).toBeUndefined();
  });
});
