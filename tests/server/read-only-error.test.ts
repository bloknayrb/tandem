import { describe, expect, it } from "vitest";
import { serverDownMessage } from "../../src/cli/mcp-stdio-messages.js";
import { readOnlyError } from "../../src/server/mcp/read-only-error.js";
import { AI_REFUSAL_RECONNECT_HINT } from "../../src/shared/license-copy.js";

const text = (format: string, saveable: boolean): string => {
  const body = JSON.parse(readOnlyError(format, saveable).content[0].text);
  expect(body).toMatchObject({ error: true, code: "READ_ONLY" });
  return body.message;
};

describe("what Claude is told when Tandem refuses or is not there", () => {
  it("says why a read-only document can't be written, only where the format is the reason", () => {
    expect(text("md", true)).toMatch(/^Document is read-only\. /);
    expect(text("html", false)).toContain("(html) — this format cannot be written back to disk.");
  });

  // Each of these three was answered by changing the file on disk when no skill
  // was installed (behaviour tests, 2026-12-30).
  it("never leaves out that the user's file is not to be changed another way", () => {
    expect(text("html", false)).toMatch(/Don't change the file on disk unless the user asks/);
    const elsewhere = /don't change a document the user has open in Tandem another way/;
    expect(serverDownMessage("unreachable")).toMatch(elsewhere);
    expect(AI_REFUSAL_RECONNECT_HINT).toMatch(elsewhere);
  });

  it("offers a comment on a read-only document, not a suggestion, whose Accept never reaches the file", () => {
    expect(text("html", false)).toContain("Leave a comment instead");
    expect(text("html", false)).not.toMatch(/suggestion/i);
  });
});
