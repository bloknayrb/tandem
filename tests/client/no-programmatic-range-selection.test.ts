import { describe, expect, it } from "vitest";
import { SRC_FILES, stripComments } from "../helpers/src-tree.js";

/**
 * Bug class: client code that SELECTS text on the user's behalf. Why that is
 * harmful (toolbar popup, a fake selection published to Claude) is in
 * `src/client/editor/reveal-range.ts`; show a range with `revealRange`.
 *
 * Every selection-setting call in `src/client` must carry a trailing
 * `// selection-ok: <reason>` on its own line, stating why it is safe — a
 * collapsed caret, or a command the user invoked. A new call fails here until
 * someone writes that reason, and the marker sits on the call itself, so
 * changing a marked caret into a range is in the reviewer's view.
 *
 * Not caught: a selection set through a call shape not in PATTERN (a new
 * Selection subclass, a Tiptap command not named here, a helper outside
 * `src/client` imported into it).
 */

const PATTERN =
  /setTextSelection\(|TextSelection\.(?:create|between)\(|new TextSelection\(|\.setSelection\(|setNodeSelection\(|selectParentNode\(|selectAll\(/;
const MARKER = /\/\/ selection-ok: \S/;

const calls: string[] = [];
const unmarked: string[] = [];
for (const [file, source] of SRC_FILES) {
  if (!file.startsWith("src/client/")) continue;
  // stripComments keeps line breaks, so line i is the same line in both.
  const code = stripComments(source).split("\n");
  const raw = source.split("\n");
  code.forEach((line, i) => {
    if (!PATTERN.test(line)) return;
    calls.push(`${file}:${i + 1}`);
    if (!MARKER.test(raw[i])) unmarked.push(`${file}:${i + 1}: ${raw[i].trim()}`);
  });
}

describe("no programmatic range selection in src/client", () => {
  it("finds the known selection-setting calls (the scan is live)", () => {
    expect(calls.length).toBeGreaterThanOrEqual(8);
  });

  it("every selection-setting call is marked safe", () => {
    expect(
      unmarked,
      "A selection-setting call has no `// selection-ok: <reason>`. If it selects a RANGE " +
        "to show the user something, use revealRange instead (src/client/editor/reveal-range.ts). " +
        "If it is a collapsed caret or a user-invoked command, add the marker with the reason.",
    ).toEqual([]);
  });
});
