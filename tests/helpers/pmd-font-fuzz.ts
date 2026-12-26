/**
 * The font fuzz batch, shared by `tests/server/pmd-font-fuzz.test.ts` and
 * `scripts/pmd-font-ots.ts` (which runs OTS over what the rebuild accepts), so
 * both see the same inputs.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseContainer } from "../../src/server/file-io/pmd/container.js";
import { mulberry32 } from "./prng.js";

const root = path.resolve(import.meta.dirname, "../..");

export const FUZZ_ROUNDS = 200;

/** Every distinct TrueType face in the font fixtures and the spec's samples. */
export function distinctFaces(): { name: string; face: Uint8Array }[] {
  const out: { name: string; face: Uint8Array }[] = [];
  const seen = new Set<string>();
  const add = (name: string, face: Uint8Array) => {
    const h = createHash("sha256").update(face).digest("hex");
    if (seen.has(h)) return;
    seen.add(h);
    out.push({ name, face });
  };
  const fonts = path.join(root, "tests/fixtures/pmd-fonts");
  for (const f of readdirSync(fonts)
    .filter((f) => f.endsWith(".ttf"))
    .sort()) {
    add(f, new Uint8Array(readFileSync(path.join(fonts, f))));
  }
  const samples = path.join(root, "tests/fixtures/pmd");
  for (const f of readdirSync(samples)
    .filter((f) => f.endsWith(".pmd"))
    .sort()) {
    const text = readFileSync(path.join(samples, f), "utf8").replace(/\r\n/g, "\n");
    const parsed = parseContainer(text);
    // A sample that stops parsing would quietly shrink the batch.
    if (!parsed.ok) throw new Error(`${f} does not parse as a .pmd`);
    for (const s of parsed.container.sections) {
      const m = /^%PMD:asset (\S+) font\/ttf base64$/.exec(s.marker);
      if (m) add(`${f}:${m[1]}`, new Uint8Array(Buffer.from(s.lines.join(""), "base64")));
    }
  }
  return out;
}

/** A copy of `face` broken one of five ways, chosen by `seed`. */
export function mutate(face: Uint8Array, seed: number): Uint8Array {
  const rand = mulberry32(seed);
  const int = (n: number) => Math.floor(rand() * n);
  const out = face.slice();
  const v = new DataView(out.buffer);
  const tables = v.getUint16(4);
  const table = () => {
    const at = 12 + 16 * int(tables);
    return { off: v.getUint32(at + 8), len: v.getUint32(at + 12), at };
  };
  switch (seed % 5) {
    case 0: // flip a few bytes anywhere
      for (let i = 0, n = 1 + int(16); i < n; i++) out[int(out.length)] ^= 1 << int(8);
      return out;
    case 1: // cut the file short
      return out.slice(0, int(out.length));
    case 2: {
      // overwrite a directory offset or length
      const t = table();
      v.setUint32(t.at + 8 + 4 * int(2), int(2) ? int(out.length * 2) : 0xffffffff - int(1000));
      return out;
    }
    case 3: {
      // overwrite a 16-bit field near the start of a table
      const t = table();
      const at = t.off + 2 * int(Math.max(1, Math.min(32, t.len >> 1)));
      if (at + 2 <= out.length)
        v.setUint16(at, [0, 1, 0xffff, 0x7fff, 0x8000, int(0x10000)][int(6)]);
      return out;
    }
    default: {
      // scramble a stretch of one table
      const t = table();
      const start = t.off + int(Math.max(1, t.len));
      for (let i = start; i < Math.min(out.length, start + 1 + int(64)); i++) out[i] = int(256);
      return out;
    }
  }
}
