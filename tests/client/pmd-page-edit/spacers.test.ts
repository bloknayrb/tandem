import { describe, expect, it } from "vitest";
import { PE_BREAK } from "../../../src/client/editor/pmd-page-edit/decoration-specs";
import { Spacers } from "../../../src/client/editor/pmd-page-edit/spacers";

describe("Spacers", () => {
  it("writes a height to an element its widget gave it", () => {
    const s = new Spacers();
    const el = document.createElement("div");
    s.adopt("pe1-s0", el);
    s.set("pe1-s0", 12.5);
    expect(el.style.height).toBe("12.5px");
  });

  it("finds the spacers ProseMirror kept when a plugin view is made again", () => {
    // Review of PR 2927: `reset` (the old view's destroy) forgets the elements,
    // and the keyed widgets are not made again, so the new view must find them.
    const s = new Spacers();
    const root = document.createElement("div");
    const el = document.createElement("div");
    el.className = `${PE_BREAK} pe1-s0`;
    root.append(el);
    s.adopt("pe1-s0", el);
    s.reset();
    s.readopt(root);
    s.set("pe1-s0", 7);
    expect(el.style.height).toBe("7px");
  });

  it("forgets the spacers of blocks no live layout names", () => {
    const s = new Spacers();
    const kept = document.createElement("div");
    const gone = document.createElement("div");
    s.adopt("pmd-pe-x1-s0", kept);
    s.adopt("pmd-pe-x2-s1", gone);
    s.keepOnly(new Set(["pmd-pe-x1"]));
    s.set("pmd-pe-x1-s0", 3);
    s.set("pmd-pe-x2-s1", 4);
    expect(kept.style.height).toBe("3px");
    expect(gone.style.height).toBe("0px");
  });
});
