import { describe, expect, it } from "vitest";
import { SRC_FILES, stripComments } from "../helpers/src-tree.js";

/**
 * Bug class: a redraw that comes on its own time (an answer from the server, a timer,
 * a change in the shared document) puts the caret back where it was a moment before,
 * because the browser had not yet said that the user moved it. `redrawPlugin` in
 * `src/client/editor/read-selection-now.ts` reads the caret first.
 *
 * So a transaction that only carries a plugin's meta is sent with `redrawPlugin`. The files
 * below send some of their own: each has the number of them and why they are safe. A new
 * one fails here until it uses `redrawPlugin`, or someone raises the number and looks.
 *
 * Not caught: a transaction that another helper fills in, one that changes the document
 * too, y-tiptap's own (another window's or the AI's edit), and `setEditable`.
 */

const META_ONLY = /\.state\s*\.tr\s*\.setMeta\(|dispatch\(\s*setEditMarks\(/g;

const PRESS = "answers a press or a typed key, which ProseMirror has just read";
const PAGE_EDIT =
  "page editing, left as it was: a layout carries places already worked out, and the passes come after typing";
const OWN: Record<string, [count: number, why: string]> = {
  "src/client/editor/read-selection-now.ts": [1, "redrawPlugin itself"],
  "src/client/editor/direct-edits/review.ts": [
    2,
    "refresh, whose timers and first run catch up before the places are worked out, and the editor closing",
  ],
  "src/client/editor/extensions/heading-collapse.ts": [
    2,
    `${PRESS}, or opens a section for a reveal, which catches up first when nobody pressed`,
  ],
  "src/client/editor/extensions/pmd-pairs.ts": [1, PRESS],
  "src/client/editor/extensions/pmd-view.ts": [4, `${PRESS}, or a composition starts or ends`],
  "src/client/editor/pmd-page-edit/apply-layout.ts": [1, PAGE_EDIT],
  "src/client/editor/pmd-page-edit/pass-queue.ts": [1, PAGE_EDIT],
  "src/client/editor/pmd-page-edit/plugin.ts": [2, PAGE_EDIT],
  "src/client/editor/properties/properties-commands.ts": [1, PRESS],
  "src/client/editor/slash-menu/extension.ts": [5, PRESS],
};

describe("a redraw that comes on its own reads the caret first", () => {
  it("every other redraw is one that is known to be safe", () => {
    const found: Record<string, number> = {};
    for (const [file, source] of SRC_FILES) {
      if (!file.startsWith("src/client/")) continue;
      const count = stripComments(source).match(META_ONLY)?.length ?? 0;
      if (count > 0) found[file] = count;
    }
    expect(
      found,
      "Send a redraw with `redrawPlugin` (src/client/editor/read-selection-now.ts), or give the reason here.",
    ).toEqual(Object.fromEntries(Object.entries(OWN).map(([file, [count]]) => [file, count])));
  });
});
