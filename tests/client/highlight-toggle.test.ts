import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  clearHighlight,
  type Decline,
  type RemoveHighlights,
  toggleHighlight as toggleWith,
} from "../../src/client/editor/toolbar/highlight-toggle";
import { getAnnotationsMap, makeAnnotation, makeEmptyDoc } from "../helpers/ydoc-factory";

const RANGE = { from: 0, to: 10 };
const OTHER_RANGE = { from: 20, to: 30 };

/** A remover that removes nothing: the server's delete is not this unit's concern. */
const noopRemove: RemoveHighlights = async () => ({});
const toggleHighlight = (doc: Y.Doc, range: typeof RANGE, color: "yellow" | "blue" | "pink") =>
  toggleWith(doc, range, color, noopRemove);

function userHighlight(id: string, color: "yellow" | "blue" = "yellow") {
  return makeAnnotation({
    id,
    author: "user",
    type: "highlight",
    range: RANGE as ReturnType<typeof makeAnnotation>["range"],
    color,
    content: "",
    status: "pending",
  });
}

describe("toggleHighlight", () => {
  it("empty map — inserts a new annotation, returns 'added'", () => {
    const doc = makeEmptyDoc();
    const result = toggleHighlight(doc, RANGE, "yellow");
    expect(result).toBe("added");
    expect(getAnnotationsMap(doc).size).toBe(1);
    const ann = [...getAnnotationsMap(doc).values()][0] as ReturnType<typeof makeAnnotation>;
    expect(ann.type).toBe("highlight");
    expect(ann.color).toBe("yellow");
    expect(ann.author).toBe("user");
    expect(ann.status).toBe("pending");
    expect(ann.content).toBe("");
  });

  it("same range + same color + pending + empty content — removes highlight, returns 'removed'", () => {
    const doc = makeEmptyDoc();
    // Insert a matching highlight manually
    const existing = makeAnnotation({
      id: "ann_existing",
      author: "user",
      type: "highlight",
      range: RANGE as ReturnType<typeof makeAnnotation>["range"],
      color: "yellow",
      content: "",
      status: "pending",
    });
    getAnnotationsMap(doc).set("ann_existing", existing);
    expect(getAnnotationsMap(doc).size).toBe(1);

    // #2553: the browser never deletes; it asks the server, naming the color it matched.
    const remove = vi.fn<RemoveHighlights>(async () => ({}));
    const result = toggleWith(doc, RANGE, "yellow", remove);
    expect(result).toBe("removed");
    expect(remove).toHaveBeenCalledWith(["ann_existing"], "yellow");
    expect(getAnnotationsMap(doc).size, "the local map is untouched").toBe(1);
  });

  it("same range + different color — recolors, returns 'recolored', exactly 1 annotation with new color", () => {
    const doc = makeEmptyDoc();
    const existing = makeAnnotation({
      id: "ann_existing",
      author: "user",
      type: "highlight",
      range: RANGE as ReturnType<typeof makeAnnotation>["range"],
      color: "yellow",
      content: "",
      status: "pending",
    });
    getAnnotationsMap(doc).set("ann_existing", existing);

    const result = toggleHighlight(doc, RANGE, "blue");
    expect(result).toBe("recolored");
    expect(getAnnotationsMap(doc).size).toBe(1);
    // #2553: recolored in place — same key, so the server's arbiter can order it.
    const ann = getAnnotationsMap(doc).get("ann_existing") as ReturnType<typeof makeAnnotation>;
    expect(ann.color).toBe("blue");
    expect(ann.id).toBe("ann_existing");
    expect(ann.rev).toBe((existing.rev ?? 0) + 1);
  });

  it("different ranges — both kept, returns 'added'", () => {
    const doc = makeEmptyDoc();
    const existing = makeAnnotation({
      id: "ann_existing",
      author: "user",
      type: "highlight",
      range: RANGE as ReturnType<typeof makeAnnotation>["range"],
      color: "yellow",
      content: "",
      status: "pending",
    });
    getAnnotationsMap(doc).set("ann_existing", existing);

    const result = toggleHighlight(doc, OTHER_RANGE, "yellow");
    expect(result).toBe("added");
    expect(getAnnotationsMap(doc).size).toBe(2);
  });

  it("status guard: accepted highlight at same range+color — not removed, returns 'added', count = 2", () => {
    const doc = makeEmptyDoc();
    const existing = makeAnnotation({
      id: "ann_accepted",
      author: "user",
      type: "highlight",
      range: RANGE as ReturnType<typeof makeAnnotation>["range"],
      color: "yellow",
      content: "",
      status: "accepted",
    });
    getAnnotationsMap(doc).set("ann_accepted", existing);

    const result = toggleHighlight(doc, RANGE, "yellow");
    expect(result).toBe("added");
    expect(getAnnotationsMap(doc).size).toBe(2);
  });

  it("status guard: dismissed highlight at same range+color — not removed, returns 'added', count = 2", () => {
    const doc = makeEmptyDoc();
    const existing = makeAnnotation({
      id: "ann_dismissed",
      author: "user",
      type: "highlight",
      range: RANGE as ReturnType<typeof makeAnnotation>["range"],
      color: "yellow",
      content: "",
      status: "dismissed",
    });
    getAnnotationsMap(doc).set("ann_dismissed", existing);

    const result = toggleHighlight(doc, RANGE, "yellow");
    expect(result).toBe("added");
    expect(getAnnotationsMap(doc).size).toBe(2);
  });

  it("content guard: highlight with non-empty content — not deleted, returns 'added', count = 2", () => {
    const doc = makeEmptyDoc();
    const existing = makeAnnotation({
      id: "ann_edited",
      author: "user",
      type: "highlight",
      range: RANGE as ReturnType<typeof makeAnnotation>["range"],
      color: "yellow",
      content: "some note",
      status: "pending",
    });
    getAnnotationsMap(doc).set("ann_edited", existing);

    const result = toggleHighlight(doc, RANGE, "yellow");
    expect(result).toBe("added");
    expect(getAnnotationsMap(doc).size).toBe(2);
  });

  it("author guard: Claude annotation at same range — not deleted, returns 'added'", () => {
    const doc = makeEmptyDoc();
    const existing = makeAnnotation({
      id: "ann_claude",
      author: "claude",
      type: "comment",
      range: RANGE as ReturnType<typeof makeAnnotation>["range"],
      content: "Claude comment",
      status: "pending",
    });
    getAnnotationsMap(doc).set("ann_claude", existing);

    const result = toggleHighlight(doc, RANGE, "yellow");
    expect(result).toBe("added");
    expect(getAnnotationsMap(doc).size).toBe(2);
  });

  it("a re-click while the removal is in flight adds, rather than removing twice", () => {
    const doc = makeEmptyDoc();
    getAnnotationsMap(doc).set("ann_existing", userHighlight("ann_existing"));
    // The server has not answered and the delete has not synced back.
    const remove = vi.fn<RemoveHighlights>(() => new Promise(() => {}));

    expect(toggleWith(doc, RANGE, "yellow", remove)).toBe("removed");
    expect(toggleWith(doc, RANGE, "yellow", remove)).toBe("added");
    expect(remove).toHaveBeenCalledTimes(1);
    expect(getAnnotationsMap(doc).size).toBe(2);
  });

  it("a removal the server declined makes the record a candidate again", async () => {
    const doc = makeEmptyDoc();
    getAnnotationsMap(doc).set("ann_existing", userHighlight("ann_existing"));
    const remove = vi.fn<RemoveHighlights>(async (ids) =>
      Object.fromEntries(ids.map((id) => [id, "kept" as const])),
    );

    expect(toggleWith(doc, RANGE, "yellow", remove)).toBe("removed");
    await Promise.resolve();
    await Promise.resolve();
    expect(toggleWith(doc, RANGE, "yellow", remove)).toBe("removed");
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it("a key released by its delete stays released when the server re-creates it before the next click", async () => {
    const doc = makeEmptyDoc();
    const map = getAnnotationsMap(doc);
    const record = userHighlight("ann_existing");
    map.set("ann_existing", record);
    const remove = vi.fn<RemoveHighlights>(async () => ({}));

    expect(toggleWith(doc, RANGE, "yellow", remove)).toBe("removed");
    // The server deletes, then re-creates the key (loadAndMerge's insert,
    // rename recovery) before the user clicks again.
    map.delete("ann_existing");
    map.set("ann_existing", record);
    await flush();
    expect(toggleWith(doc, RANGE, "yellow", remove), "not stuck in flight").toBe("removed");
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it("a declined removal also removes the same-color highlight re-added while it was in flight", async () => {
    const doc = makeEmptyDoc();
    getAnnotationsMap(doc).set("ann_existing", userHighlight("ann_existing"));
    let decline: (declined: Record<string, Decline>) => void = () => {};
    const remove = vi.fn<RemoveHighlights>(async () => ({}));
    remove.mockImplementationOnce(() => new Promise((r) => (decline = r)));

    expect(toggleWith(doc, RANGE, "yellow", remove)).toBe("removed");
    expect(toggleWith(doc, RANGE, "yellow", remove)).toBe("added");
    const readded = [...getAnnotationsMap(doc).keys()].find((k) => k !== "ann_existing");
    decline({ ann_existing: "kept" });
    await flush();

    expect(remove).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenLastCalledWith([readded], "yellow");
  });

  it("a removal that succeeds keeps the highlight re-added while it was in flight", async () => {
    const doc = makeEmptyDoc();
    const map = getAnnotationsMap(doc);
    map.set("ann_existing", userHighlight("ann_existing"));
    const remove = vi.fn<RemoveHighlights>(async () => ({}));

    expect(toggleWith(doc, RANGE, "yellow", remove)).toBe("removed");
    expect(toggleWith(doc, RANGE, "yellow", remove)).toBe("added");
    map.delete("ann_existing");
    await flush();

    expect(remove).toHaveBeenCalledTimes(1);
    expect(map.size).toBe(1);
  });

  describe("a delete and a server re-create of the key arriving in one update", () => {
    /** A server replica of `browser`, and a way to deliver its changes in one update. */
    function serverOf(browser: Y.Doc) {
      const server = new Y.Doc();
      Y.applyUpdate(server, Y.encodeStateAsUpdate(browser));
      const deliver = () =>
        Y.applyUpdate(browser, Y.encodeStateAsUpdate(server, Y.encodeStateVector(browser)));
      return { sMap: getAnnotationsMap(server), deliver };
    }

    it("after the server's answer: the key is released, and a same-color click toggles off", async () => {
      const doc = makeEmptyDoc();
      const record = userHighlight("ann_existing");
      getAnnotationsMap(doc).set("ann_existing", record);
      const { sMap, deliver } = serverOf(doc);
      const remove = vi.fn<RemoveHighlights>(async () => ({}));

      expect(toggleWith(doc, RANGE, "yellow", remove)).toBe("removed");
      await flush();
      sMap.delete("ann_existing");
      sMap.set("ann_existing", record);
      deliver();

      expect(toggleWith(doc, RANGE, "yellow", remove), "not a duplicate add").toBe("removed");
      expect(remove).toHaveBeenCalledTimes(2);
      expect(getAnnotationsMap(doc).size).toBe(1);
    });

    it("before the server's answer: released when the answer arrives", async () => {
      const doc = makeEmptyDoc();
      const record = userHighlight("ann_existing");
      getAnnotationsMap(doc).set("ann_existing", record);
      const { sMap, deliver } = serverOf(doc);
      let answer: (declined: Record<string, Decline>) => void = () => {};
      const remove = vi.fn<RemoveHighlights>(async () => ({}));
      remove.mockImplementationOnce(() => new Promise((r) => (answer = r)));

      expect(toggleWith(doc, RANGE, "yellow", remove)).toBe("removed");
      sMap.delete("ann_existing");
      sMap.set("ann_existing", record);
      deliver();
      answer({});
      await flush();

      expect(toggleWith(doc, RANGE, "yellow", remove)).toBe("removed");
      expect(remove).toHaveBeenCalledTimes(2);
    });
  });

  it("a removal the server reports but whose delete never arrives is released by the backstop", async () => {
    vi.useFakeTimers();
    try {
      const doc = makeEmptyDoc();
      getAnnotationsMap(doc).set("ann_existing", userHighlight("ann_existing"));
      const remove = vi.fn<RemoveHighlights>(async () => ({}));

      expect(toggleWith(doc, RANGE, "yellow", remove)).toBe("removed");
      await flush();
      expect(toggleWith(doc, RANGE, "yellow", remove), "still in flight").toBe("added");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(clearHighlight(doc, RANGE, remove)).toBe("removed");
      expect(remove.mock.lastCall?.[0], "the backstop released it").toContain("ann_existing");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a declined removal with a different-color re-add ends with one highlight in the latest color", async () => {
    const doc = makeEmptyDoc();
    const map = getAnnotationsMap(doc);
    map.set("ann_existing", userHighlight("ann_existing", "yellow"));
    let decline: (declined: Record<string, Decline>) => void = () => {};
    const remove = vi.fn<RemoveHighlights>(async () => ({}));
    remove.mockImplementationOnce(() => new Promise((r) => (decline = r)));

    expect(toggleWith(doc, RANGE, "yellow", remove)).toBe("removed");
    expect(toggleWith(doc, RANGE, "blue", remove), "in flight: not recolored").toBe("added");
    const readded = [...map.keys()].find((k) => k !== "ann_existing");
    decline({ ann_existing: "kept" });
    await flush();

    const stayed = map.get("ann_existing") as ReturnType<typeof makeAnnotation>;
    expect(stayed.color, "the stayed record carries the latest color").toBe("blue");
    expect(remove).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenLastCalledWith([readded], "blue");
  });

  it("a 'changed' decline drops no re-add: this window's copy of the record may be stale", async () => {
    const doc = makeEmptyDoc();
    const map = getAnnotationsMap(doc);
    map.set("ann_existing", userHighlight("ann_existing"));
    let decline: (declined: Record<string, Decline>) => void = () => {};
    const remove = vi.fn<RemoveHighlights>(async () => ({}));
    remove.mockImplementationOnce(() => new Promise((r) => (decline = r)));

    expect(toggleWith(doc, RANGE, "yellow", remove)).toBe("removed");
    expect(toggleWith(doc, RANGE, "yellow", remove)).toBe("added");
    decline({ ann_existing: "changed" });
    await flush();

    expect(remove).toHaveBeenCalledTimes(1);
    expect(map.size).toBe(2);
  });

  it("a recolor writes the record under its map key, never a stale stored id", () => {
    const doc = makeEmptyDoc();
    getAnnotationsMap(doc).set("ann_key", userHighlight("ann_stale_id"));

    expect(toggleHighlight(doc, RANGE, "blue")).toBe("recolored");
    const ann = getAnnotationsMap(doc).get("ann_key") as ReturnType<typeof makeAnnotation>;
    expect(ann.id).toBe("ann_key");
    expect(ann.color).toBe("blue");
  });
});

/** Let resolved remover promises run their settlement. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("clearHighlight", () => {
  it("asks for every matching key, without a color, and leaves the map to the server", () => {
    const doc = makeEmptyDoc();
    getAnnotationsMap(doc).set("a", userHighlight("a", "yellow"));
    getAnnotationsMap(doc).set("b", userHighlight("b", "blue"));
    getAnnotationsMap(doc).set(
      "c",
      makeAnnotation({
        id: "c",
        author: "user",
        type: "highlight",
        range: RANGE as ReturnType<typeof makeAnnotation>["range"],
        color: "yellow",
        content: "kept: edited",
        status: "pending",
      }),
    );
    const remove = vi.fn<RemoveHighlights>(async () => ({}));

    expect(clearHighlight(doc, RANGE, remove)).toBe("removed");
    expect(remove).toHaveBeenCalledWith(["a", "b"], undefined);
    expect(getAnnotationsMap(doc).size).toBe(3);
  });

  it("a miss is a noop and asks for nothing", () => {
    const doc = makeEmptyDoc();
    const remove = vi.fn<RemoveHighlights>(async () => ({}));
    expect(clearHighlight(doc, RANGE, remove)).toBe("noop");
    expect(remove).not.toHaveBeenCalled();
  });
});
