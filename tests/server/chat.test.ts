import { describe, expect, it } from "vitest";
import { generateMessageId } from "../../src/shared/utils.js";

describe("generateMessageId", () => {
  it("produces msg_ prefixed IDs", () => {
    const id = generateMessageId();
    expect(id).toMatch(/^msg_\d+_[a-z0-9]+$/);
  });

  it("produces unique IDs", () => {
    const ids = new Set(Array.from({ length: 100 }, () => generateMessageId()));
    expect(ids.size).toBe(100);
  });
});
