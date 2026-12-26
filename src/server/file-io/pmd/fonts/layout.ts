/**
 * The layout half of the font rebuild (ADR-063 rule 5): HarfBuzz parses and
 * re-serializes GSUB, GPOS and GDEF (`hb-subset.ts`), then Tandem walks what
 * it wrote, checking every value and cleaning hinting in place
 * (`layout-common.ts` and the per-table walkers). Only the walked tables are
 * returned; HarfBuzz's other output is thrown away.
 */

import { subsetLayout } from "./hb-subset.js";
import { LayoutTable, walkGsubGpos } from "./layout-common.js";
import { walkGdef } from "./layout-gdef.js";
import { GPOS } from "./layout-gpos.js";
import { GSUB } from "./layout-gsub.js";
import { readDirectory, refuse } from "./sfnt.js";
import { readNumGlyphs } from "./tables.js";

const LAYOUT_TAGS = ["GDEF", "GSUB", "GPOS"] as const;

/**
 * The checked layout tables of `face`, keyed by tag (absent ones left out).
 * `source` is the face's own table directory; a face with no layout table
 * skips HarfBuzz entirely.
 */
export function rebuildLayout(
  face: Uint8Array,
  source: Map<string, Uint8Array>,
  numGlyphs: number,
): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  if (!LAYOUT_TAGS.some((tag) => source.has(tag))) return out;
  const subset = readDirectory(subsetLayout(face, source.keys()));
  const maxp = subset.get("maxp") ?? refuse("layout-subset-failed", "no maxp");
  if (readNumGlyphs(maxp) !== numGlyphs) refuse("layout-glyph-count");
  // HarfBuzz leaves out a table it could not parse, without failing: the face
  // would then lay out without it, so it is refused instead. A table that
  // holds nothing (HarfBuzz drops those too) lays out as no table at all.
  for (const tag of LAYOUT_TAGS) {
    const src = source.get(tag);
    if (src && !subset.has(tag) && !holdsNothing(tag, src)) refuse("layout-table-dropped", tag);
  }
  for (const tag of subset.keys()) {
    if (tag !== "maxp" && !(LAYOUT_TAGS as readonly string[]).includes(tag)) {
      refuse("layout-extra-table", tag);
    }
  }
  const table = (tag: string) => {
    const bytes = subset.get(tag);
    return bytes ? new LayoutTable(bytes.slice(), tag, numGlyphs) : null;
  };
  for (const [tag, bytes] of walkAll(table("GDEF"), table("GSUB"), table("GPOS"), numGlyphs)) {
    out.set(tag, bytes);
  }
  return out;
}

/**
 * Walks the three tables, then walks the cleaned bytes again and refuses
 * unless that second pass changes nothing. The walker writes while it checks,
 * so a rewrite (an anchor's format, say) could land in bytes that another
 * object, already checked, shares; the second pass checks every object as it
 * now is.
 */
export function walkAll(
  gdef: LayoutTable | null,
  gsub: LayoutTable | null,
  gpos: LayoutTable | null,
  numGlyphs: number,
): Map<string, Uint8Array> {
  const once = (tables: (LayoutTable | null)[]) => {
    const [d, s, p] = tables;
    const markSets = d ? walkGdef(d) : 0;
    if (s) walkGsubGpos(s, GSUB, markSets);
    if (p) walkGsubGpos(p, GPOS, markSets);
  };
  const first = [gdef, gsub, gpos];
  once(first);
  const again = first.map((t) => (t ? new LayoutTable(t.bytes.slice(), t.tag, numGlyphs) : null));
  once(again);
  const out = new Map<string, Uint8Array>();
  first.forEach((t, i) => {
    if (!t) return;
    const second = (again[i] as LayoutTable).bytes;
    if (second.length !== t.bytes.length || second.some((b, j) => b !== t.bytes[j])) {
      refuse("layout-cleaning-unstable", t.tag);
    }
    out.set(t.tag, t.bytes);
  });
  return out;
}

/**
 * A layout table the shaper reads as absent: a GDEF whose subtable offsets
 * are all null, or a GSUB or GPOS with no lookups. Anything it cannot read
 * is not empty.
 */
export function holdsNothing(tag: string, bytes: Uint8Array): boolean {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => (at + 2 <= bytes.length ? v.getUint16(at) : -1);
  if (u16(0) !== 1) return false;
  if (tag === "GDEF") {
    const minor = u16(2);
    const fields = [4, 6, 8, 10, ...(minor >= 2 ? [12] : []), ...(minor >= 3 ? [14, 16] : [])];
    return minor >= 0 && fields.every((at) => u16(at) === 0);
  }
  const lookups = u16(8);
  return lookups === 0 || u16(lookups) === 0;
}
