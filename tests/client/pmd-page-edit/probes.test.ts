import { afterEach, describe, expect, it, vi } from "vitest";
import { probeScale, probeWholePixel } from "../../../src/client/editor/pmd-page-edit/probes.js";
import {
  WHOLE_PIXEL_PROBE_REPEAT,
  WHOLE_PIXEL_PROBE_SIZES,
} from "../../../src/shared/pmd/page-readback.js";

const FAMILY = `pmd-${"a".repeat(59)}`;

/** Every probe span measures `advance(size)` per glyph. */
function stubWidths(advance: (size: number) => number) {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const style = (this as HTMLElement).style;
    const size = Number.parseFloat(style.fontSize || "0");
    const width = size ? advance(size) * WHOLE_PIXEL_PROBE_REPEAT : 960;
    return { width, height: 1, left: 0, top: 0, right: width, bottom: 1, x: 0, y: 0 } as DOMRect;
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe("page-edit probes", () => {
  it("finds whole-pixel advances, and fractional ones are not", () => {
    stubWidths((size) => Math.round(size * 0.55));
    expect(probeWholePixel(FAMILY, "n")).toBe(true);
    stubWidths((size) => size * 0.55);
    expect(probeWholePixel(FAMILY, "n")).toBe(false);
    // Every probe box is gone again.
    expect(document.body.children).toHaveLength(0);
  });

  it("asks at every probe size, in the face it is given", () => {
    const sizes: number[] = [];
    stubWidths((size) => {
      sizes.push(size);
      return size * 0.55;
    });
    probeWholePixel(FAMILY, "n");
    expect(sizes).toEqual([...WHOLE_PIXEL_PROBE_SIZES]);
  });

  it("refuses a family that is not a generated face's", () => {
    expect(() => probeWholePixel("serif;color:red", "n")).toThrow();
  });

  it("reads the scale from a 960 px box", () => {
    stubWidths(() => 0);
    expect(probeScale()).toBe(1);
  });
});
