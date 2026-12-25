import { describe, expect, it } from "vitest";
import { acpStoppedText } from "../../src/shared/acp/stopped-text.js";

describe("acpStoppedText", () => {
  it("names both remedies when the provider refused: a missing sign-in and a dead key look the same", () => {
    const text = acpStoppedText("auth-required", "opencode");
    expect(text).toContain("Sign in");
    expect(text).toContain("expired");
    expect(text).toContain("replace the key");
  });

  it.each(["opencode", "codex"] as const)(
    "has words of its own for each reason %s's user can act on",
    (agent) => {
      const unknown = acpStoppedText(undefined, agent);
      for (const code of ["needs-desktop-app", "usage-limit", "auth-required"]) {
        expect(acpStoppedText(code, agent)).not.toBe(unknown);
      }
      expect(acpStoppedText("needs-desktop-app", agent)).not.toMatch(/reinstall/i);
    },
  );

  it("says that OpenCode's npm install did not finish", () => {
    expect(acpStoppedText("install-unfinished", "opencode")).toContain("did not finish");
  });
});
