/**
 * The font rebuild (ADR-063 rule 5, src/server/file-io/pmd/fonts/): Tandem's
 * own tables, and HarfBuzz's layout tables after Tandem's walker. Fixtures
 * are in tests/fixtures/pmd-fonts/ (made by scripts/pmd-fonts/make-fixtures.py);
 * each one has something for a drop path to drop, unless the face is one the
 * rebuild refuses.
 *
 * The record tests pin that a whole rebuilt face lays out exactly as the
 * file's own. The kern-only face has no layout tables, so its test also pins
 * that `kern` written again by Tandem shapes the same.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { parseContainer, serializeContainer } from "../../src/server/file-io/pmd/container.js";
import {
  assemble,
  FACE_MAX_BYTES,
  FILE_FONTS_MAX_BYTES,
  rebuildBase,
  rebuildFace,
  rebuildFile,
} from "../../src/server/file-io/pmd/fonts/rebuild.js";
import { checksum, Reader, readDirectory } from "../../src/server/file-io/pmd/fonts/sfnt.js";
import { PmdLayout, prepareForLayout } from "../../src/server/file-io/pmd/layout-engine.js";

const root = path.resolve(import.meta.dirname, "../..");
const font = (name: string) =>
  new Uint8Array(readFileSync(path.join(root, "tests/fixtures/pmd-fonts", name)));
const sample = (name: string) =>
  readFileSync(path.join(root, "tests/fixtures/pmd", name), "utf8").replace(/\r\n/g, "\n");

let module: WebAssembly.Module;
beforeAll(async () => {
  module = await WebAssembly.compile(readFileSync(path.join(root, "vendor/pmd-web/pmd.wasm")));
});

const ALLOWED = new Set([
  "head",
  "hhea",
  "maxp",
  "OS/2",
  "post",
  "cmap",
  "hmtx",
  "loca",
  "glyf",
  "name",
  "GDEF",
  "GSUB",
  "GPOS",
  "kern",
]);

function rebuilt(face: Uint8Array, family = "pmd-test-0"): Uint8Array {
  const r = rebuildFace(face, family);
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r.face;
}

function withFaces(text: string, replace: (id: string, face: Uint8Array) => Uint8Array): string {
  const parsed = parseContainer(text);
  if (!parsed.ok) throw new Error("not a .pmd");
  const sections = parsed.container.sections.map((s) => {
    const m = /^%PMD:asset (\S+) font\/ttf base64$/.exec(s.marker);
    if (!m) return s;
    const face = new Uint8Array(Buffer.from(s.lines.join(""), "base64"));
    const b64 = Buffer.from(replace(m[1], face)).toString("base64");
    return { ...s, lines: b64.match(/.{1,76}/g) ?? [] };
  });
  return serializeContainer({ ...parsed.container, sections });
}

function record(text: string): string {
  const prepared = prepareForLayout(text);
  if (!prepared.ok) throw new Error("not a .pmd");
  return new PmdLayout(module, prepared.text).record();
}

/** A one-face file laid out in the given face (every character in it is in the fixtures). */
function oneFaceFile(face: Uint8Array): string {
  const b64 =
    Buffer.from(face)
      .toString("base64")
      .match(/.{1,76}/g) ?? [];
  return [
    "%PMD-0.1",
    "%PMD:meta",
    "title: Rebuild",
    "%PMD:body",
    "AVATAR Yo Te Wa.",
    "",
    "To Tom, Van and AWAY: “quoted” text… with — dashes – and fi fl ligatures. ÀÉÎÕÜ àéîõü.",
    "VA Ta To Ty Yo LT P. F, AV AW AY.",
    "%PMD:style",
    '@font-face { font-family: "Fx"; src: url(asset:fx); }',
    'body { font-family: "Fx"; font-size: 11pt; }',
    "%PMD:asset fx font/ttf base64",
    ...b64,
    "%PMD:end",
    "",
  ].join("\n");
}

describe("records are unchanged with rebuilt faces", () => {
  for (const name of ["article.pmd", "form.pmd", "invoice.pmd", "report.pmd"]) {
    it(name, () => {
      const text = sample(name);
      let n = 0;
      const after = withFaces(text, (_, face) => rebuilt(face, `pmd-s-${n++}`));
      expect(n).toBeGreaterThan(0);
      expect(record(after)).toBe(record(text));
    });
  }

  it("a hinted face with kern, GPOS and post 2", () => {
    const face = font("hinted.ttf");
    const text = oneFaceFile(face);
    expect(record(oneFaceFile(rebuilt(face, "pmd-h-0")))).toBe(record(text));
  });

  it("a face whose kerning is only in `kern`, written again by Tandem", () => {
    const face = font("kern-only.ttf");
    expect(readDirectory(face).has("GPOS")).toBe(false);
    const after = rebuilt(face);
    expect(readDirectory(after).has("GPOS")).toBe(false);
    const before = record(oneFaceFile(face));
    expect(record(oneFaceFile(after))).toBe(before);
    // and the kerning is real: without it, the record changes
    const unkerned = rebuildBase(face, "pmd-test-0");
    if (!unkerned.ok) throw new Error("refused");
    unkerned.tables.delete("kern");
    expect(record(oneFaceFile(assemble(unkerned.tables)))).not.toBe(before);
  });
});

describe("what a rebuilt face holds", () => {
  const hinted = rebuilt(font("hinted.ttf"));
  const dir = readDirectory(hinted);

  it("only allowlisted tables, every required one", () => {
    expect(readDirectory(font("hinted.ttf")).has("fpgm")).toBe(true);
    for (const tag of dir.keys()) expect(ALLOWED.has(tag)).toBe(true);
    for (const tag of ["head", "hhea", "maxp", "OS/2", "post", "cmap", "hmtx", "loca", "glyf"]) {
      expect(dir.has(tag)).toBe(true);
    }
  });

  it("post format 3", () => {
    expect(new Reader(dir.get("post") as Uint8Array, "post").u32(0)).toBe(0x00030000);
  });

  it("no glyph or composite instructions, and no hinting limits in maxp", () => {
    const head = new Reader(dir.get("head") as Uint8Array, "head");
    const maxp = new Reader(dir.get("maxp") as Uint8Array, "maxp");
    const n = maxp.u16(4);
    expect(maxp.u16(14)).toBe(1); // maxZones
    for (let at = 16; at < 28; at += 2) expect(maxp.u16(at)).toBe(0);
    const long = head.i16(50) === 1;
    const loca = new Reader(dir.get("loca") as Uint8Array, "loca");
    const glyf = new Reader(dir.get("glyf") as Uint8Array, "glyf");
    let composites = 0;
    for (let g = 0; g < n; g++) {
      const at = long ? loca.u32(4 * g) : loca.u16(2 * g) * 2;
      const end = long ? loca.u32(4 * g + 4) : loca.u16(2 * g + 2) * 2;
      if (end === at) continue;
      const contours = glyf.i16(at);
      if (contours >= 0) {
        expect(glyf.u16(at + 10 + 2 * contours)).toBe(0);
        continue;
      }
      composites++;
      let p = at + 10;
      for (;;) {
        const flags = glyf.u16(p);
        expect(flags & 0x0100).toBe(0);
        p += 4 + 4 + (flags & 0x08 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0);
        if (!(flags & 0x20)) break;
      }
    }
    expect(composites).toBeGreaterThan(10);
  });

  it("Tandem's name table, naming only the generated family", () => {
    const name = new Reader(dir.get("name") as Uint8Array, "name");
    expect(name.u16(2)).toBe(4);
    const text = Buffer.from(dir.get("name") as Uint8Array).toString("latin1");
    expect(text.includes("Rebuild")).toBe(false);
    expect(rebuildBase(font("hinted.ttf"), "Has Spaces")).toEqual({
      ok: false,
      reason: "family-name",
    });
  });

  it("checksums that hold", () => {
    expect(checksum(hinted)).toBe(0xb1b0afba);
  });

  it("is reproducible", () => {
    expect(rebuilt(font("hinted.ttf"))).toEqual(hinted);
  });

  it("is a fixed point: rebuilding a rebuilt face changes nothing", () => {
    expect(rebuilt(hinted)).toEqual(hinted);
  });
});

describe("cmap", () => {
  const dir = readDirectory(rebuilt(font("cmap14.ttf")));
  const cmap = new Reader(dir.get("cmap") as Uint8Array, "cmap");
  const subtables = Array.from({ length: cmap.u16(2) }, (_, i) => [
    cmap.u16(4 + 8 * i),
    cmap.u16(6 + 8 * i),
    cmap.u16(cmap.u32(8 + 8 * i)),
  ]);

  it("keeps only formats 4 and 12, dropping format 14", () => {
    expect(subtables).toEqual([
      [3, 1, 4],
      [3, 10, 12],
    ]);
  });

  it("keeps a mapping above U+FFFF and drops variation selectors", () => {
    const at = cmap.u32(16);
    const groups = cmap.u32(at + 12);
    const mapped = (cp: number) =>
      Array.from({ length: groups }, (_, i) => at + 16 + 12 * i).some(
        (g) => cmap.u32(g) <= cp && cp <= cmap.u32(g + 4),
      );
    expect(mapped(0x1f600)).toBe(true);
    expect(mapped(0x41)).toBe(true);
    expect(mapped(0xfe00)).toBe(false);
  });
});

describe("refusals", () => {
  it("CFF outlines", () => {
    expect(rebuildBase(font("cff.otf"), "pmd-x")).toEqual({ ok: false, reason: "not-truetype" });
  });

  it("a variable face", () => {
    expect(rebuildBase(font("variable.ttf"), "pmd-x")).toEqual({ ok: false, reason: "variable" });
  });

  it("a face over the size cap, before reading it", () => {
    expect(rebuildBase(new Uint8Array(FACE_MAX_BYTES + 1), "pmd-x")).toEqual({
      ok: false,
      reason: "face-too-large",
    });
  });

  it("a collection and WOFF", () => {
    for (const magic of ["ttcf", "wOFF", "wOF2", "true"]) {
      const face = font("hinted.ttf").slice();
      face.set(Buffer.from(magic, "latin1"), 0);
      expect(rebuildBase(face, "pmd-x")).toEqual({ ok: false, reason: "not-truetype" });
    }
  });

  it("a table outside the file", () => {
    const face = font("hinted.ttf").slice();
    new DataView(face.buffer).setUint32(12 + 12, face.length);
    expect(rebuildBase(face, "pmd-x")).toEqual({ ok: false, reason: "out-of-bounds" });
  });
});

describe("a file's faces, all or none", () => {
  it("rebuilds every face, each under its own family", () => {
    const r = rebuildFile([font("hinted.ttf"), font("kern-only.ttf")], ["pmd-f-0", "pmd-f-1"]);
    if (!r.ok) throw new Error(r.reason);
    expect(r.faces).toEqual([
      rebuilt(font("hinted.ttf"), "pmd-f-0"),
      rebuilt(font("kern-only.ttf"), "pmd-f-1"),
    ]);
  });

  it("refuses the file when one face is refused, naming it", () => {
    expect(rebuildFile([font("hinted.ttf"), font("variable.ttf")], ["pmd-f-0", "pmd-f-1"])).toEqual(
      { ok: false, face: 1, reason: "variable" },
    );
  });

  it("refuses a file whose faces together pass the cap, before reading any", () => {
    const quarter = new Uint8Array(FILE_FONTS_MAX_BYTES / 4 + 1);
    expect(rebuildFile([quarter, quarter, quarter, quarter], ["a", "b", "c", "d"])).toEqual({
      ok: false,
      face: -1,
      reason: "file-fonts-too-large",
    });
  });
});

describe("rebuildFile's arguments", () => {
  it("refuses, never throws, when families and faces do not pair up", () => {
    const f = font("kern-only.ttf");
    expect(rebuildFile([f, f], ["pmd-f-0"])).toEqual({
      ok: false,
      face: -1,
      reason: "file-families",
    });
    expect(rebuildFile([f, f], ["pmd-f-0", "pmd-f-0"])).toEqual({
      ok: false,
      face: -1,
      reason: "file-families",
    });
  });
});
