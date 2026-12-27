/**
 * The font rebuild (ADR-063 rule 5). Every table but the three layout tables
 * is read from the file's face and written again by Tandem (`rebuildBase`);
 * GSUB, GPOS and GDEF come from HarfBuzz's re-serialization, checked and
 * cleaned by Tandem's walker (`layout.ts`). `rebuildFile` does a whole file's
 * faces at once, all or none.
 *
 * A refusal is a value, never a throw: the caller leaves the file's pages as
 * a picture.
 */

import { charRange, readCmap, writeCmap } from "./cmap.js";
import { type Box, type Outline, outlinesOf, readGlyphs, readLoca, writeGlyphs } from "./glyf.js";
import { freshInstance } from "./hb-subset.js";
import { readKern, writeKern } from "./kern.js";
import { rebuildLayout } from "./layout.js";
import { FontRefusal, readDirectory, refuse, writeFace } from "./sfnt.js";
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
/** Decoded size cap for all the faces of one file. */
export const FILE_FONTS_MAX_BYTES = 8 * 1024 * 1024;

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
  return refusalAsValue(face, () => build(readDirectory(face), family));
}

/** A whole rebuilt face (its layout tables included), or why it is refused. */
export function rebuildFace(
  face: Uint8Array,
  family: string,
  deadline = Number.POSITIVE_INFINITY,
  clock: () => number = Date.now,
): { ok: true; face: Uint8Array } | { ok: false; reason: string } {
  // Each face gets a fresh HarfBuzz, dropped again after it, so a face that
  // corrupts HarfBuzz's heap without trapping reaches no other face, and no
  // face's bytes stay in that heap.
  freshInstance();
  try {
    let written: Uint8Array | null = null;
    const result = refusalAsValue(face, () => {
      const source = readDirectory(face);
      const base = build(source, family);
      inTime(deadline, clock);
      const layout = rebuildLayout(face, source, base.numGlyphs);
      inTime(deadline, clock);
      // HarfBuzz's layout tables join the base ones; `kern` is Tandem's own.
      for (const [tag, bytes] of layout) base.tables.set(tag, bytes);
      // Written inside the refusal boundary: a writer refusal is a value too.
      written = writeFace(base.tables);
      return base;
    });
    if (!result.ok) return result;
    return written ? { ok: true, face: written } : { ok: false, reason: "unwritten" };
  } finally {
    freshInstance();
  }
}

export type RebuiltFile =
  | { ok: true; faces: Uint8Array[] }
  | { ok: false; face: number; reason: string };

/** At most this many faces a file: each costs a HarfBuzz instance and a walk. */
export const FILE_FACES_MAX = 32;
/** Wall-clock budgets, checked between a face's stages and between faces. */
export const FACE_TIME_LIMIT_MS = 2000;
export const FILE_TIME_LIMIT_MS = 8000;

/**
 * Every face of one file rebuilt, in order, or the first refusal: one bad face
 * refuses the file, so its pages stay a picture rather than mixing rebuilt and
 * missing faces. `families[i]` names face `i`. The caps on a face and a file
 * hold for the rebuilt bytes too, and the time budgets are checked between
 * stages: a single HarfBuzz call that hangs is ended only by the caller's
 * timer on the worker.
 */
export function rebuildFile(
  faces: Uint8Array[],
  families: string[],
  clock: () => number = Date.now,
): RebuiltFile {
  if (families.length !== faces.length || new Set(families).size !== families.length)
    return { ok: false, face: -1, reason: "file-families" };
  if (faces.length > FILE_FACES_MAX) return { ok: false, face: -1, reason: "file-faces" };
  const total = faces.reduce((n, f) => n + f.length, 0);
  if (total > FILE_FONTS_MAX_BYTES) return { ok: false, face: -1, reason: "file-fonts-too-large" };
  const fileDeadline = clock() + FILE_TIME_LIMIT_MS;
  const out: Uint8Array[] = [];
  let written = 0;
  for (let i = 0; i < faces.length; i++) {
    const start = clock();
    if (start > fileDeadline) return { ok: false, face: i, reason: "file-time" };
    const r = rebuildFace(
      faces[i],
      families[i],
      Math.min(start + FACE_TIME_LIMIT_MS, fileDeadline),
      clock,
    );
    if (!r.ok) return { ok: false, face: i, reason: r.reason };
    written += r.face.length;
    if (r.face.length > FACE_MAX_BYTES || written > FILE_FONTS_MAX_BYTES)
      return { ok: false, face: i, reason: "rebuilt-too-large" };
    out.push(r.face);
  }
  return { ok: true, faces: out };
}

function inTime(deadline: number, clock: () => number): void {
  if (clock() > deadline) refuse("face-time");
}

function refusalAsValue(
  face: Uint8Array,
  run: () => { tables: Map<string, Uint8Array>; numGlyphs: number },
): Rebuilt {
  if (face.length > FACE_MAX_BYTES) return { ok: false, reason: "face-too-large" };
  try {
    return { ok: true, ...run() };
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
