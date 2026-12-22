import { describe, expect, it } from "vitest";
import { pagesNotices, readPages } from "../../src/client/utils/pmd-pages.js";

/** The Pages view's reading of `GET /api/pmd/pages` (pmd-render page-layout plan, PR 2). */

const key = `${"a".repeat(64)}:${"b".repeat(16)}`;
const base = {
  key,
  pages: 2,
  width: 612,
  height: 792,
  labels: ["1", "2"],
  problems: [],
  replacedImages: 0,
};

describe("readPages", () => {
  it("keeps a well-formed answer", () => {
    expect(readPages(base)).toEqual(base);
  });

  it("refuses a bad key, a negative count, or pages with no size", () => {
    expect(readPages({ ...base, key: "x" })).toBeNull();
    expect(readPages({ ...base, pages: -1 })).toBeNull();
    expect(readPages({ ...base, width: 0 })).toBeNull();
    expect(readPages(null)).toBeNull();
  });

  it("drops problems of the wrong shape", () => {
    const p = readPages({
      ...base,
      problems: [{ line: 3, code: "x", message: "m", warning: false }, { code: 1 }],
    });
    expect(p?.problems).toHaveLength(1);
  });
});

describe("pagesNotices", () => {
  it("says nothing for a clean layout", () => {
    expect(pagesNotices(base)).toEqual([]);
  });

  it("explains a file with no fonts", () => {
    const n = pagesNotices({
      ...base,
      pages: 0,
      problems: [{ line: 0, code: "no-font", message: "", warning: false }],
    });
    expect(n).toHaveLength(1);
    expect(n[0]).toMatch(/no fonts/);
  });

  it("counts replaced images and problems, but not warnings", () => {
    const n = pagesNotices({
      ...base,
      replacedImages: 2,
      problems: [
        { line: 1, code: "a", message: "", warning: false },
        { line: 2, code: "b", message: "", warning: true },
      ],
    });
    expect(n).toEqual([
      "2 images are shown as grey boxes: Tandem shows only PNG and JPEG images it has checked.",
      "The layout found one problem in this file, so some of it may not look as its author meant.",
    ]);
  });
});
