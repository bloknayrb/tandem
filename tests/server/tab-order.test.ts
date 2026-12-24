/** A restart brings the tabs back in the order they were in. */

import { describe, expect, it } from "vitest";
import {
  inTabOrder,
  previousActiveId,
  readPreviousTabs,
} from "../../src/server/documents/tab-order.js";

const at = (...names: string[]) => names.map((filePath) => ({ filePath }));
const paths = (sessions: { filePath: string }[]) => sessions.map((s) => s.filePath);
const tabs = [
  { id: "1", filePath: "/a.md" },
  { id: "2", filePath: "/b.md" },
  { id: "3", filePath: "/c.md" },
];

describe("tab order across a restart", () => {
  it("opens the sessions in the previous tab order, whatever order they were written in", () => {
    const previous = readPreviousTabs(tabs, "2");
    expect(paths(inTabOrder(at("/c.md", "/a.md", "/b.md"), previous))).toEqual([
      "/a.md",
      "/b.md",
      "/c.md",
    ]);
  });

  it("puts sessions the list did not hold last, oldest-written first", () => {
    const previous = readPreviousTabs(tabs.slice(0, 1), null);
    expect(paths(inTabOrder(at("/new.md", "/old.md", "/a.md"), previous))).toEqual([
      "/a.md",
      "/old.md",
      "/new.md",
    ]);
    expect(paths(inTabOrder(at("/new.md", "/old.md"), null))).toEqual(["/old.md", "/new.md"]);
  });

  it("survives a list that isn't what it should be", () => {
    for (const bad of [undefined, null, "x", {}, [null, 1, { id: "1" }, { filePath: 5 }]]) {
      expect(readPreviousTabs(bad, 7)).toEqual({ paths: [], activeId: null, activePath: null });
    }
  });

  it("finds the active document by id, or by path after a rename gave it a new one", () => {
    const previous = readPreviousTabs(tabs, "2");
    expect(previousActiveId(new Map([["2", { filePath: "/b.md" }]]), previous)).toBe("2");
    expect(previousActiveId(new Map([["new", { filePath: "/b.md" }]]), previous)).toBe("new");
    expect(previousActiveId(new Map([["1", { filePath: "/a.md" }]]), previous)).toBeNull();
    // An active document the list didn't hold has no path to match a pathless one by.
    expect(previousActiveId(new Map(), readPreviousTabs([], "2"))).toBeNull();
  });
});
