import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountHome } from "../../src/shared/integrations/account-home.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const redirect = () => {
  vi.stubEnv("HOME", "/elsewhere");
  vi.stubEnv("USERPROFILE", "/elsewhere");
};

describe("the home folder Codex uses", () => {
  it("is the account's own on Windows, whatever USERPROFILE says", () => {
    redirect();
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    expect(accountHome()).toBe(os.userInfo().homedir);
    expect(accountHome()).not.toBe("/elsewhere");
  });

  it("is HOME elsewhere", () => {
    redirect();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    expect(accountHome()).toBe(os.homedir());
  });
});
