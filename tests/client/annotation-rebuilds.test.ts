// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { heldBefore } from "../../src/client/editor/extensions/annotation-auto-dismiss-plan";
import { onlyCopy } from "../../src/client/editor/extensions/annotation-rebuilds";
import { loadMarkdown } from "../../src/server/file-io/markdown";
import type { RelativeRange } from "../../src/shared/positions/types";
import { anchorFlatRange } from "../../src/shared/positions/ydoc";
import { off } from "../helpers/positions";

/** What auto-dismiss reads of a comment whose block was rebuilt, when an undo takes its anchor. */

describe("the text an anchor held just before an undo", () => {
  it("has what was typed inside it, not what was deleted from it or what the undo put in", () => {
    // The undo manager keeps deleted text; nothing else here would.
    const ydoc = new Y.Doc({ gc: false });
    loadMarkdown(ydoc, "The brown fox jumps\n");
    const rel = anchorFlatRange(ydoc, off(4), off(13));
    if (!rel) throw new Error("anchor did not mint");
    const text = (ydoc.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText;
    text.insert(10, "big ");
    text.delete(4, 2);
    expect(text.toString()).toBe("The own big fox jumps");

    let undo: Parameters<typeof heldBefore>[2] | undefined;
    ydoc.on("beforeObserverCalls", (tr: Y.Transaction) => {
      undo = { ds: tr.deleteSet, since: tr.beforeState.get(ydoc.clientID) ?? 0 };
    });
    ydoc.transact(() => {
      text.delete(4, 11);
      text.insert(4, "brown fox");
    });
    expect(text.toString()).toBe("The brown fox jumps");
    if (!undo) throw new Error("no transaction");
    expect(heldBefore(ydoc, rel, undo)).toBe("own big fox");
  });
});

describe("a rebuilt comment none of whose anchors is on its words", () => {
  const rel = {} as RelativeRange;
  const known = { now: "big fox", past: [{ rel, text: "fox" }] };

  it("goes to the only copy of a text it held", () => {
    expect(onlyCopy(known, "a fox runs", "so a fox runs")).toEqual({
      range: { from: 5, to: 8 },
      text: "fox",
    });
  });

  it("prefers the text it held last", () => {
    expect(onlyCopy(known, "big fox", "a big fox")?.text).toBe("big fox");
  });

  it("goes nowhere when there are two copies, or there were", () => {
    expect(onlyCopy(known, "a fox b fox", "a fox b fox")).toBeNull();
    expect(onlyCopy(known, "a fox b fox", "a fox b ")).toBeNull();
    expect(onlyCopy(known, "a fox b", "a b")).toBeNull();
  });
});
