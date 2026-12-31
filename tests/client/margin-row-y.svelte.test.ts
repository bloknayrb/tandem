// @vitest-environment happy-dom
import { flushSync } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Annotation } from "../../src/shared/types.js";

/** What the one mocked line of text measures; a test changes it and says so. */
let box = { top: 100, bottom: 120, left: 0 };
vi.mock(import("../../src/client/editor/drawn-box.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  drawnBox: () => box as never,
  isTightAbove: () => false,
}));
vi.mock("../../src/client/positions.js", () => ({
  annotationToPmRange: () => ({ from: 1, to: 5, method: "rel" }),
  pmAnchorLookup: () => ({}),
}));

const { createMarginPositions } = await import(
  "../../src/client/hooks/useMarginPositions.svelte.js"
);

const comment = { id: "a", type: "comment", status: "pending" } as unknown as Annotation;

function mountPositions() {
  let onTransaction = (): void => {};
  const editor = {
    state: { doc: { content: { size: 9 } } },
    view: {},
    on: (_name: string, fn: () => void) => {
      onTransaction = fn;
    },
    off: () => {},
  };
  const layer = document.createElement("div");
  let api!: ReturnType<typeof createMarginPositions>;
  const stop = $effect.root(() => {
    api = createMarginPositions({
      getEditor: () => editor as never,
      getYdoc: () => ({}) as never,
      getAnnotations: () => [comment],
      getLayerEl: () => layer,
      getEnabled: () => true,
      getTextVisibility: () => null,
      getReachIds: () => null,
      getRowEndIds: () => new Set(["a"]),
    });
  });
  flushSync();
  return { api, stop, transact: () => onTransaction() };
}

const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));

describe("where a leader line meets the text", () => {
  beforeEach(() => {
    box = { top: 100, bottom: 120, left: 0 };
  });

  it("follows the bottom of the row when its top stays where it was", async () => {
    const { api, stop, transact } = mountPositions();
    await frame();
    expect(api.byId.get("a")).toBe(100);
    expect(api.rowYById.get("a")).toBe(125);
    const tops = api.byId;

    box = { top: 100, bottom: 130, left: 0 };
    transact();
    await frame();
    expect(api.rowYById.get("a")).toBe(135);
    // The cards' own input is untouched, so nothing is laid out again.
    expect(api.byId).toBe(tops);
    stop();
  });
});
