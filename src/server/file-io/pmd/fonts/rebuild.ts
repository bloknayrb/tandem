/**
 * The font rebuild's Tandem-written half (ADR-063 rule 5): every table but
 * the three layout tables is read from the file's face and written again by
 * Tandem. GSUB, GPOS and GDEF are added by the layout half (HarfBuzz's
 * re-serialization, then Tandem's walker), which is a separate step; until it
 * lands, `rebuildBase` returns them absent and nothing loads the result.
 *
 * A refusal is a value, never a throw: the caller leaves the file's pages as
 * a picture.
 */

import { charRange, readCmap, writeCmap } from "./cmap.js";
import { type Box, type Outline, outlinesOf, readGlyphs, readLoca, writeGlyphs } from "./glyf.js";
import { readKern, writeKern } from "./kern.js";
import { FontRefusal, readDirectory, writeFace } from "./sfnt.js";
import {
  readHead,
  readHhea,
  readHmtx,
  readNumGlyphs,
  writeHead,
  writeHhea,
  writeHmtx,
  writeMaxp,
  writeName,
  writeOs2,
  writePost,
} from "./tables.js";

/** Decoded size cap for one face. */
export const FACE_MAX_BYTES = 2 * 1024 * 1024;

/** Tables a face must have to be rebuilt. */
const REQUIRED = ["head", "hhea", "maxp", "OS/2", "post", "cmap", "hmtx", "loca", "glyf"];
/** Tables whose presence refuses the face outright. */
const REFUSED: Record<string, string> = {
  "CFF ": "cff",
  CFF2: "cff",
  fvar: "variable",
  gvar: "variable",
};

export type Rebuilt =
  | { ok: true; tables: Map<string, Uint8Array>; numGlyphs: number }
  | { ok: false; reason: string };

/** The Tandem-written tables of a face, or why it is refused. */
export function rebuildBase(face: Uint8Array, family: string): Rebuilt {
  if (face.length > FACE_MAX_BYTES) return { ok: false, reason: "face-too-large" };
  try {
    return { ok: true, ...build(readDirectory(face), family) };
  } catch (e) {
    if (e instanceof FontRefusal) return { ok: false, reason: e.code };
    throw e;
  }
}

function build(src: Map<string, Uint8Array>, family: string) {
  for (const [tag, reason] of Object.entries(REFUSED)) {
    if (src.has(tag)) throw new FontRefusal(reason, tag);
  }
  for (const tag of REQUIRED) {
    if (!src.has(tag)) throw new FontRefusal("missing-table", tag);
  }
  const get = (tag: string) => src.get(tag) as Uint8Array;
  const numGlyphs = readNumGlyphs(get("maxp"));
  const head = readHead(get("head"));
  const hhea = readHhea(get("hhea"), numGlyphs);
  const metrics = readHmtx(get("hmtx"), numGlyphs, hhea.numberOfHMetrics);
  const offsets = readLoca(get("loca"), get("glyf").length, numGlyphs, head.longLoca);
  const glyphs = readGlyphs(get("glyf"), offsets, numGlyphs);
  const outlines = outlinesOf(glyphs);
  // A rasterizer places an outline by its lsb minus its header's xMin, so the
  // lsb moves with the recomputed box and the glyph lands where it did.
  let lsbAtXMin = true;
  metrics.forEach((m, g) => {
    const glyph = glyphs[g];
    const box = outlines[g].box;
    if (!box || glyph.kind === "empty") {
      m.lsb = 0;
      return;
    }
    m.lsb = m.lsb + box.xMin - glyph.xMin;
    if (m.lsb < -0x8000 || m.lsb > 0x7fff) throw new FontRefusal("glyph-lsb", String(g));
    if (m.lsb !== box.xMin) lsbAtXMin = false;
  });
  // `head` bit 1 says every lsb equals its glyph's xMin; keep it only if so.
  if (!lsbAtXMin) head.flags &= ~0x0002;
  const cmap = readCmap(get("cmap"), numGlyphs);
  const { glyf, loca, long } = writeGlyphs(glyphs, outlines);
  const { first, last } = charRange(cmap);
  const tables = new Map<string, Uint8Array>([
    ["head", writeHead(head, unionBox(outlines), long)],
    ["hhea", writeHhea(hhea, metrics, outlines)],
    [
      "maxp",
      writeMaxp(
        numGlyphs,
        outlines,
        glyphs.map((g) => g.kind),
      ),
    ],
    ["OS/2", writeOs2(get("OS/2"), first, last)],
    ["post", writePost(get("post"))],
    ["cmap", writeCmap(cmap)],
    ["hmtx", writeHmtx(metrics, hhea.numberOfHMetrics)],
    ["loca", loca],
    ["glyf", glyf],
    ["name", writeName(family)],
  ]);
  const kern = src.has("kern") ? writeKern(readKern(get("kern"), numGlyphs)) : null;
  if (kern) tables.set("kern", kern);
  return { tables, numGlyphs };
}

function unionBox(outlines: Outline[]): Box {
  const boxes = outlines.map((o) => o.box).filter((b): b is Box => b !== null);
  if (boxes.length === 0) return { xMin: 0, yMin: 0, xMax: 0, yMax: 0 };
  return boxes.reduce((a, b) => ({
    xMin: Math.min(a.xMin, b.xMin),
    yMin: Math.min(a.yMin, b.yMin),
    xMax: Math.max(a.xMax, b.xMax),
    yMax: Math.max(a.yMax, b.yMax),
  }));
}

/** A face from rebuilt tables (the layout half adds its tables first). */
export function assemble(tables: Map<string, Uint8Array>): Uint8Array {
  return writeFace(tables);
}
