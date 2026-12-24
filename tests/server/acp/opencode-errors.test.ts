import { describe, expect, it } from "vitest";
import {
  classifyOpencodeError,
  opencodeRetry,
} from "../../../src/server/acp/adapters/opencode-errors.js";
import { AcpRpcError } from "../../../src/server/acp/transport.js";

const rpc = (message: string, data?: unknown) => new AcpRpcError(-32603, message, data);

describe("what a failed OpenCode turn means", () => {
  // The first five are what 1.19.6 and 2.6.6 answered, word for word.
  it.each([
    [
      "Internal error: Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
      { service: "session", errorName: "provider.free-limit", status: 429 },
      "usage-limit",
    ],
    [
      "Internal error: You exceeded your current quota, please check your plan and billing details.",
      { service: "session", errorName: "provider.quota", status: 429 },
      "usage-limit",
    ],
    [
      "Internal error: Insufficient credits. Add more using https://x/credits",
      { service: "session", errorName: "APIError" },
      "usage-limit",
    ],
    ["Internal error: Incorrect API key provided", { errorName: "APIError" }, "auth-required"],
    ["Authentication required: provider authentication required", {}, "auth-required"],
    ["Internal error: context limit exceeded, too many tokens", undefined, "error"],
    ["Internal error: model not found", { errorName: "APIError" }, "error"],
    ["no", null, "error"],
    ["no", "text", "error"],
    ["no", [402], "error"],
  ])("%s", (message, data, expected) => {
    expect(classifyOpencodeError(rpc(message, data))).toBe(expected);
  });

  it("never throws on what is not an error at all", () => {
    for (const odd of [undefined, null, 1, "x", {}, { message: 5, data: { status: {} } }]) {
      expect(classifyOpencodeError(odd)).toBe("error");
    }
  });
});

describe("OpenCode's own retries", () => {
  const update = (retry: unknown) => ({ _meta: { "opencode/retry": retry } });
  it("tells a limit from another reason, and knows the pause between two tries", () => {
    expect(opencodeRetry(update({ error: { type: "provider.rate-limit" } }))).toEqual({
      limit: true,
    });
    expect(opencodeRetry(update({ error: { type: "provider.overloaded", status: 529 } }))).toEqual({
      limit: false,
    });
    expect(opencodeRetry(update(null))).toEqual({ limit: false });
    expect(opencodeRetry(update("odd"))).toEqual({ limit: false });
  });
  it("is nothing for any other update", () => {
    expect(opencodeRetry({ sessionUpdate: "tool_call" })).toBeNull();
    expect(opencodeRetry({ _meta: null })).toBeNull();
    expect(opencodeRetry({ _meta: { other: 1 } })).toBeNull();
  });
});
