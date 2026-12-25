import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rename = vi.hoisted(() => ({ refusals: 0, onRefusal: () => {} }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    rename: async (from: string, to: string) => {
      if (rename.refusals > 0) {
        rename.refusals--;
        rename.onRefusal();
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      }
      return real.rename(from, to);
    },
  };
});

import { applyCodexConfig } from "../../../src/server/integrations/codex-config.js";
import { codexEntryLines } from "../../../src/shared/integrations/codex-entry-lines.js";

const URL = "http://127.0.0.1:3479/mcp";

describe("a rename Windows refuses because Codex has the file open", () => {
  let home: string;
  let configPath: string;

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), ".tandem-rename-")));
    configPath = path.join(home, "config.toml");
    fs.writeFileSync(configPath, "a = 1\n");
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rename.refusals = 0;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const apply = () => applyCodexConfig(configPath, URL, { appDataDir: path.join(home, "app") });

  it("is tried again when the file is still as it was", async () => {
    rename.refusals = 1;
    rename.onRefusal = () => {};
    expect(await apply()).toMatchObject({ changed: true });
  });

  it("never replaces what Codex saved meanwhile", async () => {
    rename.refusals = 1;
    rename.onRefusal = () => fs.writeFileSync(configPath, "a = 2\n");
    await apply();
    expect(fs.readFileSync(configPath, "utf8")).toBe(`a = 2\n\n${codexEntryLines(URL)}`);
  });
});
