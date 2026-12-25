/**
 * `addedBlankLines` answers exactly what the line diff would, without its budget.
 */

import { describe, expect, it } from "vitest";
import { lineHunks } from "../../src/server/documents/reload-remap.js";
import { addedBlankLines } from "../../src/server/documents/stale-session-anchors.js";

describe("addedBlankLines", () => {
  it.each([
    ["in the middle", "a\nb\n1\nend", "a\nb\n1\n\n\nend"],
    ["in two places", "a\nb\n1\n2\nend", "a\nb\n1\n\n2\n\nend"],
    ["at the start", "a\nb", "\na\nb"],
    ["after the last line", "a\n1", "a\n1\n\n"],
    ["nowhere", "a\n\nb", "a\n\nb"],
  ])("%s", (_name, oldText, newText) => {
    expect(addedBlankLines(oldText, newText)).toEqual(lineHunks(oldText, newText));
  });

  it.each([
    ["another line", "a\nb", "a\nx\nb"],
    ["a changed line", "a\nb", "a\n\nc"],
    ["a line gone", "a\nb", "a"],
  ])("leaves %s to the line diff", (_name, oldText, newText) => {
    expect(addedBlankLines(oldText, newText)).toBeNull();
  });
});
