/**
 * The recolor path of toggleHighlight, as the decoration layer sees it.
 *
 * Since #2553 a recolor changes the record IN PLACE (same key, new color,
 * `rev` bumped) instead of deleting it and writing a new id: a browser delete
 * that loses to a concurrent server write is invisible to the server's write
 * arbiter, while an in-place `set` is ordered by it. The decoration rebuilds on
 * every annotations-map observer fire, so one event on the same key repaints.
 */
import { describe, expect, it, vi } from "vitest";
import {
  type RemoveHighlights,
  toggleHighlight,
} from "../../src/client/editor/toolbar/highlight-toggle";
import { getAnnotationsMap, makeAnnotation, makeEmptyDoc } from "../helpers/ydoc-factory";

const RANGE = { from: 5, to: 15 };
const noopRemove: RemoveHighlights = async () => ({});

function seed(id: string, color: "green" | "blue") {
  const doc = makeEmptyDoc();
  getAnnotationsMap(doc).set(
    id,
    makeAnnotation({
      id,
      author: "user",
      type: "highlight",
      range: RANGE as ReturnType<typeof makeAnnotation>["range"],
      color,
      content: "",
      status: "pending",
    }),
  );
  return doc;
}

describe("toggleHighlight — recolor in place", () => {
  it("keeps the key, writes the new color, and fires one observer event naming only that key", () => {
    const doc = seed("ann_recolor_test", "green");
    const events: string[] = [];
    getAnnotationsMap(doc).observe((evt) => {
      events.push([...evt.keysChanged].sort().join(","));
    });

    const result = toggleHighlight(doc, RANGE, "pink", noopRemove);

    expect(result).toBe("recolored");
    expect([...getAnnotationsMap(doc).keys()]).toEqual(["ann_recolor_test"]);
    const ann = getAnnotationsMap(doc).get("ann_recolor_test") as ReturnType<typeof makeAnnotation>;
    expect(ann.color).toBe("pink");
    expect(ann.author).toBe("user");
    expect(ann.status).toBe("pending");
    expect(events).toEqual(["ann_recolor_test"]);
  });

  it("add path results in exactly one new annotation", () => {
    const doc = makeEmptyDoc();

    const result = toggleHighlight(doc, RANGE, "yellow", noopRemove);

    expect(result).toBe("added");
    expect(getAnnotationsMap(doc).size).toBe(1);
    const ann = [...getAnnotationsMap(doc).values()][0] as ReturnType<typeof makeAnnotation>;
    expect(ann.color).toBe("yellow");
  });

  it("remove path writes nothing locally; the server's delete repaints when it syncs back", () => {
    const doc = seed("ann_to_remove", "blue");
    const events: string[] = [];
    getAnnotationsMap(doc).observe((evt) => events.push([...evt.keysChanged].join(",")));
    const remove = vi.fn<RemoveHighlights>(async () => ({}));

    const result = toggleHighlight(doc, RANGE, "blue", remove);

    expect(result).toBe("removed");
    expect(remove).toHaveBeenCalledWith(["ann_to_remove"], "blue");
    expect(events).toEqual([]);
  });
});
