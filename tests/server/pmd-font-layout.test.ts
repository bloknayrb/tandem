/**
 * Tandem's layout-table walker (ADR-063 rule 5,
 * src/server/file-io/pmd/fonts/layout-*.ts), on hand-built GPOS and GDEF
 * tables: what it cleans in place (device offsets, hinting anchors and
 * carets, feature parameters, a LangSys's reserved field, the attachment
 * list) and what it refuses. The vendored HarfBuzz module is checked here too.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  freshInstance,
  SUBSET_FLAGS,
  subsetLayout,
} from "../../src/server/file-io/pmd/fonts/hb-subset.js";
import { walkAll } from "../../src/server/file-io/pmd/fonts/layout.js";
import {
  countInRange,
  LayoutTable,
  walkGsubGpos,
} from "../../src/server/file-io/pmd/fonts/layout-common.js";
import { walkGdef } from "../../src/server/file-io/pmd/fonts/layout-gdef.js";
import { GPOS } from "../../src/server/file-io/pmd/fonts/layout-gpos.js";
import { GSUB } from "../../src/server/file-io/pmd/fonts/layout-gsub.js";
import { rebuildFace } from "../../src/server/file-io/pmd/fonts/rebuild.js";
import { FontRefusal, readDirectory, Writer } from "../../src/server/file-io/pmd/fonts/sfnt.js";

const root = path.resolve(import.meta.dirname, "../..");
const NUM_GLYPHS = 10;

/** A Coverage format 1 table of `glyphs`. */
function cov(...glyphs: number[]): number[] {
  return [1, glyphs.length, ...glyphs];
}

/** 16-bit words to bytes. */
function words(...ws: number[]): Uint8Array {
  const w = new Writer();
  for (const x of ws) w.u16(x & 0xffff);
  return w.done();
}

/** SinglePos format 1: XPlacement 5 with an XPlaDevice offset that must be cleared. */
function singleWithDevice(coverage = cov(1)): number[] {
  // format, coverage at +10, valueFormat XPlacement|XPlaDevice, xPlacement, xPlaDevice
  return [1, 10, 0x0011, 5, 0x0040, ...coverage];
}

/** Cursive format 1 with an entry anchor of format 3 (device tables). */
function cursiveWithDeviceAnchor(): number[] {
  // format, coverage at +10, count 1, entry anchor at +16, no exit; coverage; anchor 3
  return [1, 10, 1, 16, 0, ...cov(2), 3, 100, 200, 0x0030, 0x0040];
}

/** ContextPos format 3 over glyph 1 that calls lookup `callee`. */
function contextCalling(callee: number): number[] {
  // format 3, glyphCount 1, seqLookupCount 1, coverage at +12, record (0, callee); coverage
  return [3, 1, 1, 12, 0, callee, ...cov(1)];
}

interface Lookup {
  type: number;
  flag?: number;
  subtable: number[];
}

/** A GPOS (or GSUB) with one script, one feature over every lookup, and `lookups`. */
function layoutTable(lookups: Lookup[], version = 0x00010000): Uint8Array {
  const n = lookups.length;
  const scriptList = [1, 0x4446, 0x4c54, 8, 4, 0, 0x1234, 0xffff, 1, 0];
  const featureList = [1, 0x6b65, 0x726e, 8, 0x0004, n, ...lookups.map((_, i) => i)];
  const bodies = lookups.map((l) => [l.type, l.flag ?? 0, 1, 8, ...l.subtable]);
  const lookupList = [n];
  let at = 2 + 2 * n;
  for (const b of bodies) {
    lookupList.push(at);
    at += 2 * b.length;
  }
  const scripts = 10;
  const features = scripts + 2 * scriptList.length;
  const list = features + 2 * featureList.length;
  return words(
    version >>> 16,
    version & 0xffff,
    scripts,
    features,
    list,
    ...scriptList,
    ...featureList,
    ...lookupList,
    ...bodies.flat(),
  );
}

function walk(table: Uint8Array, numGlyphs = NUM_GLYPHS): LayoutTable {
  const t = new LayoutTable(table, "GPOS", numGlyphs);
  walkGsubGpos(t, GPOS, 0);
  return t;
}

function refusal(run: () => unknown): string {
  try {
    run();
  } catch (e) {
    if (e instanceof FontRefusal) return e.code;
    throw e;
  }
  return "accepted";
}

const word = (b: Uint8Array, at: number) => (b[at] << 8) | b[at + 1];

describe("what the walker cleans in place", () => {
  const table = layoutTable([
    { type: 1, subtable: singleWithDevice() },
    { type: 3, subtable: cursiveWithDeviceAnchor() },
  ]);
  const t = walk(table);
  const bytes = t.bytes;
  const scripts = 10;
  const features = scripts + 20;
  const lookupList = word(bytes, 8);
  const lookup = (i: number) => lookupList + word(bytes, lookupList + 2 + 2 * i);

  it("a LangSys's reserved lookup order, and feature parameters", () => {
    expect(word(bytes, scripts + 12)).toBe(0); // was 0x1234
    expect(word(bytes, features + 8)).toBe(0); // was 0x0004
  });

  it("a value record's device offsets, keeping its value", () => {
    const sub = lookup(0) + 8;
    expect(word(bytes, sub + 4)).toBe(0x0011);
    expect(word(bytes, sub + 6)).toBe(5);
    expect(word(bytes, sub + 8)).toBe(0);
  });

  it("an anchor of format 3, rewritten as format 1 with its coordinates", () => {
    const anchor = lookup(1) + 8 + 16;
    expect([word(bytes, anchor), word(bytes, anchor + 2), word(bytes, anchor + 4)]).toEqual([
      1, 100, 200,
    ]);
  });
});

describe("what the walker refuses", () => {
  const single = (subtable = singleWithDevice(), flag = 0) => [{ type: 1, flag, subtable }];

  it("a glyph id past the face's glyphs", () => {
    expect(refusal(() => walk(layoutTable(single(singleWithDevice(cov(12))))))).toBe(
      "layout-glyph",
    );
  });

  it("an unsorted coverage", () => {
    expect(refusal(() => walk(layoutTable(single(singleWithDevice(cov(3, 2))))))).toBe(
      "layout-coverage-order",
    );
  });

  it("a reserved lookup flag", () => {
    expect(refusal(() => walk(layoutTable(single(singleWithDevice(), 0x0040))))).toBe(
      "layout-lookup-flag",
    );
  });

  it("a mark filtering set with no GDEF mark sets", () => {
    expect(refusal(() => walk(layoutTable(single(singleWithDevice(), 0x0010))))).toBe(
      "layout-mark-set",
    );
  });

  it("version 1.1, which carries FeatureVariations", () => {
    expect(refusal(() => walk(layoutTable(single(), 0x00010001)))).toBe("layout-version");
  });

  it("an unknown lookup type", () => {
    expect(refusal(() => walk(layoutTable([{ type: 10, subtable: [1] }])))).toBe(
      "layout-lookup-type",
    );
  });

  it("an Extension inside an Extension", () => {
    // format 1, extension type 9, offset 8 (to itself's copy, never reached)
    const ext = { type: 9, subtable: [1, 9, 0, 8, 1, 1, 0, 8] };
    expect(refusal(() => walk(layoutTable([ext])))).toBe("layout-extension-nested");
  });

  it("a contextual lookup that calls itself", () => {
    expect(refusal(() => walk(layoutTable([{ type: 7, subtable: contextCalling(0) }])))).toBe(
      "layout-lookup-cycle",
    );
  });

  it("contextual lookups nested deeper than the engine's 64", () => {
    const chain = Array.from({ length: 66 }, (_, i) => ({
      type: 7,
      subtable: contextCalling(i + 1),
    }));
    chain.push({ type: 1, subtable: singleWithDevice() });
    expect(refusal(() => walk(layoutTable(chain)))).toBe("layout-lookup-depth");
    const shallow = chain.slice(2);
    shallow.forEach((l, i) => {
      if (l.type === 7) l.subtable = contextCalling(i + 1);
    });
    expect(refusal(() => walk(layoutTable(shallow)))).toBe("accepted");
  });

  it("a call to a lookup that does not exist", () => {
    expect(refusal(() => walk(layoutTable([{ type: 7, subtable: contextCalling(5) }])))).toBe(
      "layout-lookup-index",
    );
  });
});

/**
 * A GPOS whose PairPos 2 ClassDef1 (format 2, classes below 2) is also the
 * base anchor of a MarkBase: the anchor's rewrite as format 1 turns the
 * ClassDef into format 1 with classes up to 9 (found in review).
 */
function aliasedClassDefAnchor(): Uint8Array {
  const b: number[] = [];
  const u16 = (v: number) => b.push((v >> 8) & 255, v & 255);
  const at = () => b.length;
  const patch = (p: number, v: number) => {
    b[p] = (v >> 8) & 255;
    b[p + 1] = v & 255;
  };
  u16(1);
  u16(0);
  const sl = at();
  u16(0);
  const fl = at();
  u16(0);
  const ll = at();
  u16(0);
  patch(sl, at());
  u16(0);
  patch(fl, at());
  u16(0);
  const LL = at();
  patch(ll, LL);
  u16(2);
  const l0 = at();
  u16(0);
  const l1 = at();
  u16(0);
  const L0 = at();
  patch(l0, L0 - LL);
  for (const v of [2, 0, 1]) u16(v);
  const s0 = at();
  u16(0);
  const L1 = at();
  patch(l1, L1 - LL);
  for (const v of [4, 0, 1]) u16(v);
  const s1 = at();
  u16(0);
  const PP = at();
  patch(s0, PP - L0);
  u16(2);
  const ppcov = at();
  for (const v of [0, 0, 0]) u16(v);
  const cd1 = at();
  u16(0);
  const cd2 = at();
  for (const v of [0, 2, 1]) u16(v);
  const MB = at();
  patch(s1, MB - L1);
  u16(1);
  const mcov = at();
  u16(0);
  const bcov = at();
  for (const v of [0, 1]) u16(v);
  const ma = at();
  u16(0);
  const ba = at();
  u16(0);
  const COV = at();
  for (const v of [1, 1, 5]) u16(v);
  patch(ppcov, COV - PP);
  patch(mcov, COV - MB);
  patch(bcov, COV - MB);
  const CD2 = at();
  for (const v of [2, 0]) u16(v);
  patch(cd2, CD2 - PP);
  const MA = at();
  patch(ma, MA - MB);
  for (const v of [1, 0]) u16(v);
  const mao = at();
  u16(0);
  const A1 = at();
  patch(mao, A1 - MA);
  for (const v of [1, 0, 0]) u16(v);
  const BA = at();
  patch(ba, BA - MB);
  u16(1);
  const bao = at();
  u16(0);
  const X = at();
  patch(cd1, X - PP);
  patch(bao, X - BA);
  for (const v of [2, 1, 5, 7, 1, 9, 9, 9]) u16(v);
  return new Uint8Array(b);
}

describe("cleaning that breaks a checked object", () => {
  it("is refused by the second pass", () => {
    const t = new LayoutTable(aliasedClassDefAnchor(), "GPOS", 20);
    expect(refusal(() => walkAll(null, null, t, 20))).toBe("layout-class");
  });
});

describe("GDEF", () => {
  /** GDEF 1.0 with an attach list offset and one ligature caret of `caretFormat`. */
  const gdef = (caretFormat: number, version = 0x00010000) =>
    words(
      version >>> 16,
      version & 0xffff,
      0,
      0x00aa,
      12,
      0,
      6,
      1,
      12,
      ...cov(3),
      1,
      4,
      caretFormat,
      100,
      0,
    );

  it("drops the attach list and rewrites a device caret as format 1", () => {
    const t = new LayoutTable(gdef(3), "GDEF", NUM_GLYPHS);
    expect(walkGdef(t)).toBe(0);
    expect(word(t.bytes, 6)).toBe(0);
    expect(word(t.bytes, 12 + 12 + 4)).toBe(1);
  });

  it("refuses a contour-point caret, and version 1.3", () => {
    expect(refusal(() => walkGdef(new LayoutTable(gdef(2), "GDEF", NUM_GLYPHS)))).toBe(
      "layout-caret-point",
    );
    expect(refusal(() => walkGdef(new LayoutTable(gdef(1, 0x00010003), "GDEF", NUM_GLYPHS)))).toBe(
      "layout-version",
    );
  });
});

describe("the vendored HarfBuzz module", () => {
  const dir = path.join(root, "vendor/harfbuzz-subset");
  const pin = JSON.parse(readFileSync(path.join(dir, "pin.json"), "utf8"));
  const bytes = readFileSync(path.join(dir, "harfbuzz-subset.wasm"));

  it("matches its pin, imports nothing, and has a fixed memory", () => {
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(pin.sha256);
    const module = new WebAssembly.Module(bytes);
    expect(WebAssembly.Module.imports(module)).toEqual([]);
    const memory = new WebAssembly.Instance(module, {}).exports.memory as WebAssembly.Memory;
    expect(memory.buffer.byteLength).toBe(pin.memoryPages * 65536);
    expect(() => memory.grow(1)).toThrow(RangeError);
  });

  it("is asked for hinting dropped, glyph ids kept, nothing passed through or named", () => {
    expect(SUBSET_FLAGS).toBe(0x0001 | 0x0002 | 0x0040 | 0x0100);
  });

  it("refuses a face it cannot parse, and the next call still works", () => {
    const face = new Uint8Array(
      readFileSync(path.join(root, "tests/fixtures/pmd-fonts/hinted.ttf")),
    );
    const garbage = new Uint8Array(4096).fill(0xff);
    expect(refusal(() => subsetLayout(garbage, ["GSUB"]))).not.toBe("accepted");
    freshInstance();
    expect(readDirectory(subsetLayout(face, readDirectory(face).keys())).has("GPOS")).toBe(true);
  });

  it("gives a rebuilt face HarfBuzz's layout tables, walked", () => {
    const face = new Uint8Array(
      readFileSync(path.join(root, "tests/fixtures/pmd-fonts/hinted.ttf")),
    );
    const r = rebuildFace(face, "pmd-test-0");
    if (!r.ok) throw new Error(r.reason);
    const out = readDirectory(r.face);
    for (const tag of ["GDEF", "GSUB", "GPOS"]) expect(out.has(tag)).toBe(true);
    expect(word(out.get("GDEF") as Uint8Array, 6)).toBe(0); // no attach list
  });
});

describe("the work budget", () => {
  /** A GSUB whose `n` LookupList entries all point at one Lookup of `body`'s subtable. */
  function aliased(n: number, subtable: number[]): Uint8Array {
    const scriptList = [1, 0x4446, 0x4c54, 8, 4, 0, 0x1234, 0xffff, 1, 0];
    const featureList = [1, 0x6b65, 0x726e, 8, 0x0004, 1, 0];
    const scripts = 10;
    const features = scripts + 2 * scriptList.length;
    const list = features + 2 * featureList.length;
    return words(
      1,
      0,
      scripts,
      features,
      list,
      ...scriptList,
      ...featureList,
      n,
      ...Array.from({ length: n }, () => 2 + 2 * n),
      ...[1, 0, 1, 8, ...subtable],
    );
  }
  const glyphs = Array.from({ length: 1000 }, (_, i) => i);

  it("reads a Coverage shared by many lookups once", () => {
    // 5,000 lookups over one SingleSubst of 1,000 glyphs: five million glyph
    // reads if each lookup listed the Coverage again.
    const t = new LayoutTable(aliased(5000, [1, 6, 1, ...cov(...glyphs)]), "GSUB", 2000);
    const started = performance.now();
    walkGsubGpos(t, GSUB, 0);
    expect(performance.now() - started).toBeLessThan(250);
  });

  it("still refuses a delta that leaves the face, through the shared list", () => {
    const t = new LayoutTable(aliased(3, [1, 6, 1001, ...cov(...glyphs)]), "GSUB", 2000);
    expect(refusal(() => walkGsubGpos(t, GSUB, 0))).toBe("layout-glyph");
  });
});

describe("countInRange", () => {
  it("agrees with a scan for every wrapped delta check", () => {
    const list = [0, 3, 7, 100, 4000, 65000, 65535];
    for (const numGlyphs of [1, 8, 101, 65535]) {
      for (const delta of [-32768, -65000, -8, -1, 0, 1, 7, 32767]) {
        const lo = (numGlyphs - delta) & 0xffff;
        const hi = (0xffff - delta) & 0xffff;
        const fast =
          lo <= hi
            ? countInRange(list, lo, hi)
            : countInRange(list, lo, 0xffff) + countInRange(list, 0, hi);
        const scan = list.filter((g) => ((g + delta) & 0xffff) >= numGlyphs).length;
        expect(fast, `${numGlyphs} ${delta}`).toBe(scan);
      }
    }
  });
});

describe("shared rule sets", () => {
  it("walks a rule set many classes share once per lookup", () => {
    // ContextPos 2: 200 classes share one set of 400 rules (one rule, aliased):
    // 80,000 rule walks if each class walked the set again.
    const n = 200;
    const head = 4 + n;
    const set = 2 * (head + 5);
    const ruleSet = [400, ...Array.from({ length: 400 }, () => 2 * 401)];
    const subtable = [
      2,
      2 * head,
      2 * (head + 3),
      n,
      ...Array.from({ length: n }, () => set),
      ...cov(1),
      2,
      0,
      ...ruleSet,
      1,
      0,
    ];
    expect(refusal(() => walk(layoutTable([{ type: 7, subtable }])))).toBe("accepted");
  });
});

describe("PairPos 2 class counts", () => {
  it("refuses a zero class count while glyphs are covered (class 0 would have no records)", () => {
    // header (8 words), Coverage [5], two empty ClassDefs; class1 1, class2 0
    const subtable = [2, 16, 0x0004, 0, 22, 26, 1, 0, ...cov(5), 2, 0, 2, 0];
    expect(refusal(() => walk(layoutTable([{ type: 2, subtable }])))).toBe("layout-count");
  });
});

describe("shared GSUB objects", () => {
  const glyphs = Array.from({ length: 1000 }, (_, i) => i);
  function gsub(lookups: Lookup[]): LayoutTable {
    return new LayoutTable(layoutTable(lookups), "GSUB", 2000);
  }

  it("checks an AlternateSet that every covered glyph shares once", () => {
    const head = 3 + glyphs.length;
    const set = 2 * (head + 2 + glyphs.length);
    const subtable = [
      1,
      2 * head,
      glyphs.length,
      ...glyphs.map(() => set),
      ...cov(...glyphs),
      100,
      ...glyphs.slice(0, 100),
    ];
    expect(refusal(() => walkGsubGpos(gsub([{ type: 3, subtable }]), GSUB, 0))).toBe("accepted");
  });
});

describe("shared GPOS objects", () => {
  it("checks a LigatureAttach that every ligature shares once", () => {
    const n = 1000;
    const ligatures = Array.from({ length: n }, (_, i) => i);
    const markArray = 11 + n;
    const ligArray = markArray + 6;
    const subtable = [
      1,
      12, // mark coverage at word 6
      18, // ligature coverage at word 9
      30, // mark classes
      2 * markArray,
      2 * ligArray,
      ...cov(1500),
      ...cov(...ligatures),
      ...[1, 0, 6, 1, 0, 0], // one mark of class 0, its anchor
      n,
      ...ligatures.map(() => 2 * (1 + n)), // every ligature -> one LigatureAttach
      4,
      ...Array.from({ length: 4 * 30 }, () => 0), // 4 components x 30 null anchors
    ];
    const t = new LayoutTable(layoutTable([{ type: 5, subtable }]), "GPOS", 2000);
    expect(refusal(() => walkGsubGpos(t, GPOS, 0))).toBe("accepted");
  });
});
