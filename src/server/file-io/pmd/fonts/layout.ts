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
  for (const tag of subset.keys()) {
    if (tag !== "maxp" && !(LAYOUT_TAGS as readonly string[]).includes(tag)) {
      refuse("layout-extra-table", tag);
    }
  }
  const table = (tag: string) => {
    const bytes = subset.get(tag);
    return bytes ? new LayoutTable(bytes.slice(), tag, numGlyphs) : null;
  };
  const gdef = table("GDEF");
  const markSets = gdef ? walkGdef(gdef) : 0;
  const gsub = table("GSUB");
  if (gsub) walkGsubGpos(gsub, GSUB, markSets);
  const gpos = table("GPOS");
  if (gpos) walkGsubGpos(gpos, GPOS, markSets);
  for (const t of [gdef, gsub, gpos]) if (t) out.set(t.tag, t.bytes);
  return out;
}
