import { describe, expect, it } from "vitest";
import {
  pairMarkers,
  readHeadingAttrs,
  readMarker,
  scanRawRun,
} from "../../src/shared/pmd/view.js";
import { formatNumber } from "../../src/shared/pmd/view-data.js";

describe("readMarker", () => {
  it("reads an opener with its name and attribute spans", () => {
    const text = "::: figure {#fig-revenue lang=fr}";
    const m = readMarker(text);
    expect(m).toMatchObject({ kind: "open", name: "figure", id: "fig-revenue", lang: "fr" });
    if (m?.kind !== "open") throw new Error("not an opener");
    expect(text.slice(m.nameAt.from, m.nameAt.to)).toBe("figure");
    expect(text.slice(m.attrs?.from, m.attrs?.to)).toBe("{#fig-revenue lang=fr}");
  });

  it("reads a leaf, a closer, and indentation up to three spaces", () => {
    expect(readMarker(":: page-break")).toMatchObject({ kind: "leaf", name: "page-break" });
    expect(readMarker("   ::: note")).toMatchObject({ kind: "open", name: "note" });
    expect(readMarker("::::")).toEqual({ kind: "close" });
  });

  it("finds the name after the colons, not inside indentation", () => {
    const m = readMarker("  :: note");
    if (m?.kind !== "leaf") throw new Error("not a leaf");
    expect(m.nameAt).toEqual({ from: 5, to: 9 });
  });

  it("refuses what is not a marker", () => {
    expect(readMarker("::: Note")).toBeNull();
    expect(readMarker("    ::: note")).toBeNull();
    expect(readMarker("::: note {bad")).toBeNull();
    expect(readMarker("<div>")).toBeNull();
    expect(readMarker("::: note\n:::")).toBeNull();
  });
});

describe("pairMarkers", () => {
  const o = (name: string) => readMarker(`::: ${name}`);
  const c = readMarker(":::");

  it("nests, and marks what sits inside", () => {
    const r = pairMarkers([o("figure"), null, o("note"), null, c, c, null]);
    expect(r.map((x) => x.inside.map((d) => d.name))).toEqual([
      [],
      ["figure"],
      ["figure"],
      ["figure", "note"],
      ["figure"],
      [],
      [],
    ]);
    expect(r.every((x, i) => (i === 1 || i === 3 || i === 6 ? !x.paired : x.paired))).toBe(true);
  });

  it("leaves a stray closer unpaired and runs an unclosed opener to the end", () => {
    const r = pairMarkers([c, o("note"), null]);
    expect(r[0].paired).toBe(false);
    expect(r[1].paired).toBe(true);
    expect(r[2].inside.map((d) => d.name)).toEqual(["note"]);
  });
});

describe("scanRawRun", () => {
  it("skips inline HTML and autolinks whole, as the reader does", () => {
    expect(scanRawRun('<span title=" :mark[x]">')).toEqual([]);
    expect(scanRawRun("<https://e.x/:mark[x]>")).toEqual([]);
    expect(scanRawRun('<b title="a"> :mark[y]')).toHaveLength(1);
  });

  it("finds a directive's content and attributes", () => {
    const s = ":mark[unaudited]";
    const [p] = scanRawRun(s);
    if (p.kind !== "directive") throw new Error("not a directive");
    expect(p.name).toBe("mark");
    expect(s.slice(p.content?.from, p.content?.to)).toBe("unaudited");
    expect(p.attrs).toBeUndefined();
  });

  it("reads a page reference and a form field", () => {
    expect(scanRawRun(":page{of=why}")[0]).toMatchObject({ name: "page", of: "why" });
    expect(scanRawRun(":choice{name=lunch value=none}")[0]).toMatchObject({
      name: "choice",
      fieldName: "lunch",
      value: "none",
    });
  });

  it("splits adjacent constructs merged into one text node", () => {
    const parts = scanRawRun(":page{of=a}:page{of=b}![Logo](asset:logo)");
    expect(parts.map((p) => p.kind)).toEqual(["directive", "directive", "image"]);
    expect(parts[2]).toMatchObject({ assetId: "logo" });
  });

  it("brackets inside content pair as a link's do", () => {
    const s = ":mark[a [b] `]` c]{.x}";
    const [p] = scanRawRun(s);
    if (p.kind !== "directive") throw new Error("not a directive");
    expect(s.slice(p.content?.from, p.content?.to)).toBe("a [b] `]` c");
    expect(p.at.to).toBe(s.length);
  });

  it("skips inline HTML and text that is no construct", () => {
    expect(scanRawRun("<b>")).toEqual([]);
    expect(scanRawRun("10:30[a]")).toEqual([]);
  });

  it("an image whose target is not an asset has no asset id", () => {
    expect(scanRawRun("![x](https://example.org/a.png)")[0]).toMatchObject({
      kind: "image",
      assetId: undefined,
    });
  });
});

describe("readHeadingAttrs", () => {
  it("reads a whole attribute block and nothing else", () => {
    expect(readHeadingAttrs("{#why .title}")).toMatchObject({ id: "why" });
    expect(readHeadingAttrs("{.title}")).toMatchObject({ id: undefined });
    expect(readHeadingAttrs("{#a} x")).toBeNull();
    expect(readHeadingAttrs("<b>")).toBeNull();
  });
});

describe("formatNumber", () => {
  const f = { decimal: ",", group: ".", minus: "\u2212" };
  it("shows LAYOUT 7.3's example", () => {
    expect(formatNumber("-1234567.50", 2, f)).toBe("\u22121.234.567,50");
  });
  it("adds, drops and changes no digit, and groups only the integer part", () => {
    expect(formatNumber("1238.00", 2, f)).toBe("1.238,00");
    expect(formatNumber("123", 0, f)).toBe("123");
    expect(formatNumber("-0.05", 2, f)).toBe("\u22120,05");
    expect(formatNumber("0.1234", 4, { ...f, group: null })).toBe("0,1234");
  });
  it("leaves a cell not written in SPEC 3.5's one way as it is", () => {
    for (const raw of [
      "1238",
      "1,238.00",
      ".50",
      "-0.00",
      "+1.00",
      "01.00",
      "1e3",
      " 1.00",
      "\\-5",
    ])
      expect(formatNumber(raw, 2, f)).toBeNull();
    expect(formatNumber("12.5", 0, f)).toBeNull();
    expect(formatNumber("1234567890123456789", 0, f)).toBeNull();
  });
});
