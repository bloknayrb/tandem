import { describe, expect, it } from "vitest";

import { createOpenCodeAdapter } from "../../../src/server/acp/adapters/opencode.js";
import { opencodeArgs, opencodeEnv } from "../../../src/server/acp/adapters/opencode-policy.js";

describe("the command line for an OpenCode version", () => {
  it.each(["1.19.6", "v1.19.6", "opencode v1.19.6\n"])("%j is version 1", (version) => {
    expect(opencodeArgs(version)).toContain("--hostname");
  });

  it.each(["2.6.6", "v2.6.6", "opencode 2.6.6"])("%j is version 2", (version) => {
    expect(opencodeArgs(version)).toEqual(["acp"]);
  });

  it.each(["3.0.0", "12.0.0", "0.0.0-snapshot", "", "dev1.2.3"])("%j is refused", (version) => {
    expect(opencodeArgs(version)).toBeNull();
  });
});

it("tells the user's wake plugin to stay out of the OpenCode that Tandem runs", () => {
  const ctx = { env: {}, serverName: "tandem", agentName: "tandem", mcpUrl: "http://127.0.0.1:1" };
  const env = opencodeEnv(ctx as unknown as Parameters<typeof opencodeEnv>[0], "pw");
  expect(env.TANDEM_MANAGED_AGENT).toBe("1");
});

it("gives a first start, which may download helper files, minutes to answer", () => {
  expect(createOpenCodeAdapter().firstAnswerMs).toBeGreaterThanOrEqual(4 * 60_000);
});
