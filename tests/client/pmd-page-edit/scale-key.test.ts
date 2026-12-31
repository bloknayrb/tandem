import { afterEach, describe, expect, it } from "vitest";
import { scaleKey } from "../../../src/client/editor/pmd-page-edit/scale-key";

const root = document.documentElement;
const was = { style: root.getAttribute("style"), hc: root.getAttribute("data-high-contrast") };
afterEach(() => {
  if (was.style === null) root.removeAttribute("style");
  else root.setAttribute("style", was.style);
  if (was.hc === null) root.removeAttribute("data-high-contrast");
  else root.setAttribute("data-high-contrast", was.hc);
});

describe("scaleKey", () => {
  for (const p of [
    "--tandem-editor-font-family",
    "--tandem-editor-font-size",
    "--tandem-text-scale",
  ])
    it(`changes with ${p}, an inline custom property on the root`, () => {
      const before = scaleKey(1);
      root.style.setProperty(p, "17px");
      expect(scaleKey(1)).not.toBe(before);
    });

  it("changes with high contrast", () => {
    const before = scaleKey(1);
    root.setAttribute("data-high-contrast", "true");
    expect(scaleKey(1)).not.toBe(before);
  });

  it("ignores other inline styles on the root, which may change while typing", () => {
    const before = scaleKey(1);
    root.style.setProperty("--some-other", "1");
    expect(scaleKey(1)).toBe(before);
  });
});
