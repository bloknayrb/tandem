import type { EditorView } from "@tiptap/pm/view";
import { describe, expect, it } from "vitest";
import { clickedLine } from "../../src/client/editor/context-menu/clicked-line";

describe("clickedLine", () => {
  it("is null, never an error, while the text is being redrawn", () => {
    const view = {
      state: { selection: { from: 1, to: 4, head: 4, empty: false }, doc: {} },
      posAtCoords: () => {
        throw new RangeError("Position out of range");
      },
    } as unknown as EditorView;
    expect(clickedLine(view, { x: 10, y: 10 })).toBeNull();
  });
});
