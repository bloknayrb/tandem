import { describe, expect, it } from "vitest";
import { serverDownMessage } from "../../src/cli/mcp-stdio-messages.js";
import { licenseRefusalRpcError } from "../../src/server/license/ai-refusal.js";
import { fileActionRefusal, readOnlyError } from "../../src/server/mcp/read-only-error.js";
import { TANDEM_PURCHASE_URL } from "../../src/shared/constants.js";
import {
  AI_REFUSAL_STATE_UNREADABLE_MESSAGE,
  AI_REFUSAL_UNLICENSED_MESSAGE,
  AI_REFUSAL_UNLICENSED_OPENING,
  AI_REFUSAL_UNVERIFIABLE_OPENING,
  aiRefusalUnverifiableMessage,
  LICENSE_REQUIRED,
} from "../../src/shared/license-copy.js";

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
    expect(serverDownMessage("unhealthy")).toMatch(elsewhere);
    expect(fileActionRefusal("READ_ONLY", "No.")).toMatch(
      /^No\. .*Don't change the file on disk unless the user asks/,
    );
    expect(fileActionRefusal("ALREADY_EXISTS", "No.")).toBe("No.");
  });

  // Claude Code cut a refused handshake's message at 200 characters, measured
  // once (ADR-040). Its own prefix may count towards that, so it does here.
  it("says so within the part of a licence refusal that reaches Claude, and keeps the link", () => {
    const seen = (kind: "unlicensed" | "unverifiable", message: string) =>
      `tandem (-32003): "${licenseRefusalRpcError({ error: LICENSE_REQUIRED, kind, message }).message}`.slice(
        0,
        200,
      );
    const unlicensed = seen("unlicensed", AI_REFUSAL_UNLICENSED_MESSAGE);
    expect(unlicensed).toContain(`"${AI_REFUSAL_UNLICENSED_OPENING}. `);
    expect(unlicensed).toContain(TANDEM_PURCHASE_URL);
    const unreadable = seen("unverifiable", AI_REFUSAL_STATE_UNREADABLE_MESSAGE);
    for (const text of [unlicensed, unreadable]) {
      expect(text).toContain("don't edit their file another way.");
    }
    // A license that failed its check: why it failed has to fit as well.
    for (const [code, why] of [
      ["BAD_SIGNATURE", "it wasn't signed for this build"],
      ["UNSUPPORTED_VERSION", "it needs a newer version"],
      ["MALFORMED", "Tandem couldn't read it"],
      ["UNKNOWN", "Tandem couldn't read it"],
    ] as const) {
      const text = seen("unverifiable", aiRefusalUnverifiableMessage(code));
      expect(text).toContain(
        `"${AI_REFUSAL_UNVERIFIABLE_OPENING}. Don't edit the file another way. A license is`,
      );
      expect(text).toContain(why);
    }
  });

  it("offers a comment on a read-only document, not a suggestion, whose Accept never reaches the file", () => {
    expect(text("html", false)).toContain("Leave a comment instead");
    expect(text("html", false)).not.toMatch(/suggestion/i);
  });
});
