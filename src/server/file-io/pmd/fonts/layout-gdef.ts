/**
 * GDEF for the layout walker (see `layout-common.ts`): versions 1.0 and 1.2
 * only (1.3 adds an item variation store, which a rebuilt face never has).
 * The attachment point list, which only hinting uses, is dropped by setting
 * its offset to 0; a ligature caret of format 3 (device table) is rewritten
 * as format 1, and one of format 2 (a contour point) refuses the face.
 */

import { ANY_CLASS, classDef, coverage, type LayoutTable } from "./layout-common.js";
import { refuse } from "./sfnt.js";

/** GDEF glyph classes run 1 (base) to 4 (component). */
const GLYPH_CLASSES = 5;

/** The checked table's mark glyph set count, which GSUB and GPOS lookups index. */
export function walkGdef(t: LayoutTable): number {
  const version = t.u32(0);
  if (version !== 0x00010000 && version !== 0x00010002) refuse("layout-version", "GDEF");
  const glyphClasses = t.off16(0, 4);
  if (glyphClasses) classDef(t, glyphClasses, GLYPH_CLASSES);
  t.set16(6, 0); // AttachList
  const carets = t.off16(0, 8);
  if (carets) ligatureCarets(t, carets);
  const markClasses = t.off16(0, 10);
  if (markClasses) classDef(t, markClasses, ANY_CLASS);
  if (version !== 0x00010002) return 0;
  const sets = t.off16(0, 12);
  return sets ? markGlyphSets(t, sets) : 0;
}

function ligatureCarets(t: LayoutTable, at: number): void {
  const count = coverage(t, t.req16(at, at));
  if (t.u16(at + 2) !== count) refuse("layout-count", "ligature carets");
  t.need(at + 4, 2 * count);
  t.tick(count);
  for (let i = 0; i < count; i++) {
    const glyph = t.req16(at, at + 4 + 2 * i);
    // Many ligatures may share one LigGlyph: check it once.
    if (t.recall(`lc:${glyph}`) !== undefined) continue;
    t.remember(`lc:${glyph}`, 0);
    const carets = t.u16(glyph);
    t.need(glyph + 2, 2 * carets);
    t.tick(carets);
    for (let j = 0; j < carets; j++) caret(t, t.req16(glyph, glyph + 2 + 2 * j));
  }
}

function caret(t: LayoutTable, at: number): void {
  const format = t.u16(at);
  if (format === 2) refuse("layout-caret-point");
  if (format !== 1 && format !== 3) refuse("layout-caret-format", String(format));
  t.need(at, 4);
  t.set16(at, 1);
}

function markGlyphSets(t: LayoutTable, at: number): number {
  if (t.u16(at) !== 1) refuse("layout-format", "mark glyph sets");
  const count = t.u16(at + 2);
  t.need(at + 4, 4 * count);
  t.tick(count);
  for (let i = 0; i < count; i++) {
    const set = t.off32(at, at + 4 + 4 * i);
    if (set === 0) refuse("layout-null-offset", "mark glyph set");
    coverage(t, set);
  }
  return count;
}
