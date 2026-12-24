import { describe, expect, it } from "vitest";
import { describeEdit, editCount } from "../../src/client/editor/direct-edits/describe";
import type { ReviewItem } from "../../src/client/editor/direct-edits/put-back";
import type { DirectEditRecord, NodeJson } from "../../src/shared/direct-edits/record";

const text = (value: string, marks?: NodeJson["marks"]): NodeJson[] =>
  value ? [{ type: "text", text: value, ...(marks && { marks }) }] : [];

const item = (before: NodeJson[] | null, after: NodeJson[], found = true): ReviewItem => ({
  record: { before, after } as DirectEditRecord,
  range: found ? { from: 1, to: 2 } : null,
  near: { from: 1, to: 2 },
});

describe("describeEdit", () => {
  it("shows what was there before", () => {
    expect(describeEdit(item(text("old"), text("new")))).toEqual({
      label: "Before the AI's edit:",
      before: "old",
      blocked: undefined,
    });
    expect(describeEdit(item(text("old"), []))).toMatchObject({
      label: "The AI removed:",
      before: "old",
    });
  });

  it("does not show an empty box when there was nothing to read", () => {
    expect(describeEdit(item([], text("new"))).before).toBeUndefined();
    const bold = describeEdit(item(text("same"), text("same", [{ type: "bold" }])));
    expect(bold).toEqual({ label: "The AI changed only the formatting here.", blocked: undefined });
  });

  it("says why an edit can't be put back, and still shows the earlier text", () => {
    const changed = describeEdit(item(text("old"), text("new"), false));
    expect(changed.before).toBe("old");
    expect(changed.blocked).toMatch(/changed since/);
    expect(describeEdit(item(null, [])).blocked).toMatch(/too large/);
  });
});

it("counts in words", () => {
  expect([editCount(1), editCount(2)]).toEqual(["1 edit", "2 edits"]);
});
