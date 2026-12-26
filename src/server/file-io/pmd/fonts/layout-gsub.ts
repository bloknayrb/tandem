/**
 * GSUB's lookup types for the layout walker (see `layout-common.ts`): every
 * type the engine supports, 1 to 8, with 7 (Extension) handled by the common
 * lookup walk. Each output glyph id is checked against the face's glyph count.
 */

import {
  countInRange,
  coverage,
  coverageList,
  type LayoutSpec,
  type LayoutTable,
} from "./layout-common.js";
import { chainContext, context } from "./layout-context.js";
import { refuse } from "./sfnt.js";

function format1(t: LayoutTable, at: number, what: string): void {
  if (t.u16(at) !== 1) refuse("layout-format", what);
}

function single(t: LayoutTable, at: number): void {
  const format = t.u16(at);
  const covered = t.req16(at, at + 2);
  const count = coverage(t, covered);
  if (format === 1) {
    // Some covered glyph g has (g + delta) mod 65536 >= numGlyphs exactly
    // when one lies in [numGlyphs - delta, 65535 - delta] (mod 65536). Searched
    // in the Coverage's sorted list, so a shared Coverage is read only once.
    const delta = t.i16(at + 4);
    const list = coverageList(t, covered);
    const lo = (t.numGlyphs - delta) & 0xffff;
    const hi = (0xffff - delta) & 0xffff;
    const bad =
      lo <= hi
        ? countInRange(list, lo, hi)
        : countInRange(list, lo, 0xffff) + countInRange(list, 0, hi);
    if (bad > 0) refuse("layout-glyph", "single delta");
  } else if (format === 2) {
    if (t.u16(at + 4) !== count) refuse("layout-count", "single 2");
    t.glyphs(at + 6, count);
  } else {
    refuse("layout-format", "single");
  }
}

/** Multiple (2), Alternate (3): per covered glyph, a non-null list of glyph ids. */
function sequences(t: LayoutTable, at: number, type: number): void {
  format1(t, at, type === 2 ? "multiple" : "alternate");
  const count = coverage(t, t.req16(at, at + 2));
  if (t.u16(at + 4) !== count) refuse("layout-count", "sequences");
  t.need(at + 6, 2 * count);
  t.tick(count);
  for (let i = 0; i < count; i++) {
    const seq = t.req16(at, at + 6 + 2 * i);
    // A list many glyphs share (HarfBuzz stores it once) is checked once.
    if (t.recall(`sq:${seq}`) !== undefined) continue;
    t.glyphs(seq + 2, t.u16(seq));
    t.remember(`sq:${seq}`, 0);
  }
}

function ligature(t: LayoutTable, at: number): void {
  format1(t, at, "ligature");
  const count = coverage(t, t.req16(at, at + 2));
  if (t.u16(at + 4) !== count) refuse("layout-count", "ligature");
  t.need(at + 6, 2 * count);
  t.tick(count);
  for (let i = 0; i < count; i++) {
    const set = t.req16(at, at + 6 + 2 * i);
    if (t.recall(`lg:${set}`) !== undefined) continue;
    const ligatures = t.u16(set);
    t.need(set + 2, 2 * ligatures);
    t.tick(ligatures);
    for (let j = 0; j < ligatures; j++) {
      const lig = t.req16(set, set + 2 + 2 * j);
      t.glyph(lig);
      const components = t.u16(lig + 2);
      if (components === 0) refuse("layout-ligature-empty");
      t.glyphs(lig + 4, components - 1);
    }
    t.remember(`lg:${set}`, 0);
  }
}

function reverseChain(t: LayoutTable, at: number): void {
  format1(t, at, "reverse chain");
  const count = coverage(t, t.req16(at, at + 2));
  let p = at + 4;
  for (let side = 0; side < 2; side++) {
    const n = t.u16(p);
    t.need(p + 2, 2 * n);
    t.tick(n);
    for (let i = 0; i < n; i++) coverage(t, t.req16(at, p + 2 + 2 * i));
    p += 2 + 2 * n;
  }
  if (t.u16(p) !== count) refuse("layout-count", "reverse chain");
  t.glyphs(p + 2, count);
}

export const GSUB: LayoutSpec = {
  extension: 7,
  contextual: new Set([5, 6]),
  walkers: new Map([
    [1, single],
    [2, sequences],
    [3, sequences],
    [4, ligature],
    [5, context],
    [6, chainContext],
    [8, reverseChain],
  ]),
};
