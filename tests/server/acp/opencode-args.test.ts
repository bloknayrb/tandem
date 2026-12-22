import { describe, expect, it } from "vitest";

import { opencodeArgs } from "../../../src/server/acp/adapters/opencode-policy.js";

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
