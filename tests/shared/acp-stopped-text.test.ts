import { describe, expect, it } from "vitest";
import { acpStoppedText } from "../../src/shared/acp/stopped-text.js";

describe("acpStoppedText", () => {
  it("names both remedies when the provider refused: a missing sign-in and a dead key look the same", () => {
    const text = acpStoppedText("auth-required");
    expect(text).toContain("Sign in");
    expect(text).toContain("expired");
    expect(text).toContain("replace the key");
  });

  it("has words of its own for each reason the user can act on", () => {
    const unknown = acpStoppedText(undefined);
    for (const code of ["needs-desktop-app", "usage-limit", "install-unfinished"]) {
      expect(acpStoppedText(code)).not.toBe(unknown);
    }
    expect(acpStoppedText("needs-desktop-app")).not.toMatch(/reinstall/i);
  });
});
