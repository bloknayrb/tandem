/**
 * Find in a `.pmd` (pmd-render pages-tab desktop test): its matches are in the
 * text, so pages covering the text give way to it, and the left rail shows
 * the outline when the search goes there. Pages beside the text stay.
 */

import { describe, expect, it } from "vitest";
import {
  leftRailTab,
  pmdPagesMode,
  setLeftRailTab,
  setPmdPagesBeside,
  setPmdPagesMode,
  showPmdForFind,
} from "../../src/client/utils/pmd-pages-mode.svelte.js";

describe("showPmdForFind", () => {
  it("brings the text back over covering pages and opens the outline", () => {
    setPmdPagesMode("f1", "pages");
    setLeftRailTab("f1", "pages");
    showPmdForFind("f1", true);
    expect(pmdPagesMode("f1")).toBe("text");
    expect(leftRailTab("f1")).toBe("outline");
  });

  it("leaves pages shown beside the text, and the rail when find is not there", () => {
    setPmdPagesMode("f2", "pages");
    setPmdPagesBeside("f2", true);
    setLeftRailTab("f2", "pages");
    showPmdForFind("f2", false);
    expect(pmdPagesMode("f2")).toBe("pages");
    expect(leftRailTab("f2")).toBe("pages");
  });
});
