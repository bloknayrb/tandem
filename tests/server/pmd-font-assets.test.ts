/**
 * A `.pmd`'s font assets read and rebuilt for the window (ADR-063 rule 5):
 * `pmd/font-assets.ts`, and the time and size budgets of `rebuildFile`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseContainer } from "../../src/server/file-io/pmd/container.js";
import {
  familyOf,
  fontAssetSignature,
  fontSource,
  rebuildFonts,
} from "../../src/server/file-io/pmd/font-assets.js";
import {
  FACE_TIME_LIMIT_MS,
  FILE_FACES_MAX,
  rebuildFile,
} from "../../src/server/file-io/pmd/fonts/rebuild.js";
import { readDirectory } from "../../src/server/file-io/pmd/fonts/sfnt.js";
import { PMD_FACE_FAMILY } from "../../src/shared/pmd/edit-on-pages.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures");
const face = (name: string) => new Uint8Array(readFileSync(path.join(FIXTURES, "pmd-fonts", name)));
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** A container with `assets` ([id, type, base64]) after a one-line body. */
function pmd(assets: [string, string, string][]): string {
  const sample = readFileSync(path.join(FIXTURES, "pmd-fidelity/fidelity.pmd"), "utf8");
  const head = sample.slice(0, sample.indexOf("%PMD:asset"));
  const blocks = assets.map(([id, type, data]) => {
    const lines = data.match(/.{1,76}/g) ?? [data];
    return `%PMD:asset ${id} ${type} base64\n${lines.join("\n")}\n`;
  });
  return `${head}${blocks.join("")}%PMD:end\n`;
}

describe("fontSource", () => {
  it("reads every font asset in file order and names the set", () => {
    const a = b64(face("hinted.ttf"));
    const k = b64(face("kern-only.ttf"));
    const s = fontSource(
      pmd([
        ["one", "font/ttf", a],
        ["two", "font/otf", k],
      ]),
    );
    expect(s.ok && !s.same && s.assets.map((x) => x.id)).toEqual(["one", "two"]);
    if (!s.ok) throw new Error("refused");
    expect(s.faceSet).toMatch(/^[0-9a-f]{64}$/);
    expect(
      fontSource(
        pmd([
          ["one", "font/ttf", a],
          ["two", "font/otf", k],
        ]),
        s.faceSet,
      ),
    ).toEqual({
      ok: true,
      faceSet: s.faceSet,
      same: true,
    });
  });

  it("refuses the file's fonts on a bad asset or too many faces", () => {
    expect(fontSource(pmd([["one", "font/ttf", "not base64!"]]))).toEqual({
      ok: false,
      reason: "font-asset",
    });
    const a = b64(face("kern-only.ttf"));
    const many = Array.from({ length: FILE_FACES_MAX + 1 }, (_, i): [string, string, string] => [
      `f${i}`,
      "font/ttf",
      a,
    ]);
    // Ids that share one face count once against the cap.
    const same = fontSource(pmd(many));
    expect(same.ok && !same.same && same.assets.length).toBe(FILE_FACES_MAX + 1);
    const k = face("kern-only.ttf");
    const distinct = Array.from(
      { length: FILE_FACES_MAX + 1 },
      (_, i): [string, string, string] => {
        const b = new Uint8Array(k);
        b[b.length - 1] ^= i; // a different face, as far as the count goes
        return [`f${i}`, "font/ttf", b64(b)];
      },
    );
    expect(fontSource(pmd(distinct))).toEqual({ ok: false, reason: "file-faces" });
  });
});

describe("fontAssetSignature", () => {
  const sig = (text: string) => {
    const parsed = parseContainer(text);
    if (!parsed.ok) throw new Error("not a container");
    return fontAssetSignature(parsed.container);
  };
  const font = b64(face("kern-only.ttf"));
  const png = (n: number) => Buffer.alloc(300, n).toString("base64");

  it("copies an image's markers but never its bytes", () => {
    const s = sig(
      pmd([
        ["img", "image/png", png(1)],
        ["f", "font/ttf", font],
      ]),
    );
    expect(s).toContain("%PMD:asset img image/png base64");
    expect(s).not.toContain(png(1).slice(0, 76));
    // A changed image leaves it; a changed font, or an asset taking a font's id first, does not.
    expect(
      sig(
        pmd([
          ["img", "image/png", png(2)],
          ["f", "font/ttf", font],
        ]),
      ),
    ).toBe(s);
    expect(
      sig(
        pmd([
          ["img", "image/png", png(1)],
          ["f", "font/ttf", b64(face("hinted.ttf"))],
        ]),
      ),
    ).not.toBe(s);
    expect(
      sig(
        pmd([
          ["f", "image/png", png(1)],
          ["f", "font/ttf", font],
        ]),
      ),
    ).not.toBe(s);
  });
});

describe("rebuildFonts", () => {
  it("rebuilds a face two ids share once, and maps both ids to it", () => {
    const a = b64(face("hinted.ttf"));
    const r = rebuildFonts([
      { id: "regular", base64: a },
      { id: "again", base64: a },
    ]);
    if (!r.ok) throw new Error(r.reason);
    expect(r.faces).toHaveLength(1);
    expect(r.families).toEqual({ regular: r.faces[0].family, again: r.faces[0].family });
    expect(r.faces[0].family).toMatch(PMD_FACE_FAMILY);
    expect(r.faces[0].family).toBe(familyOf(face("hinted.ttf")));
  });

  it("drops what the allowlist does not keep (hinting)", () => {
    const r = rebuildFonts([{ id: "h", base64: b64(face("hinted.ttf")) }]);
    if (!r.ok) throw new Error(r.reason);
    expect(readDirectory(face("hinted.ttf")).has("fpgm")).toBe(true);
    expect(readDirectory(r.faces[0].bytes).has("fpgm")).toBe(false);
  });

  it("refuses a CFF face, naming its asset", () => {
    expect(rebuildFonts([{ id: "c", base64: b64(face("cff.otf")) }])).toMatchObject({
      ok: false,
      id: "c",
    });
  });
});

describe("rebuildFile's budgets", () => {
  it("refuses a face past its time budget", () => {
    let t = 0;
    const clock = () => {
      t += FACE_TIME_LIMIT_MS;
      return t;
    };
    expect(rebuildFile([face("hinted.ttf")], ["pmd-x"], clock)).toEqual({
      ok: false,
      face: 0,
      reason: "face-time",
    });
  });

  it("refuses a file past its time budget between faces", () => {
    let t = 0;
    const clock = () => {
      // Three readings a face (its start, two checks), 700 ms apart: each face
      // would fit its own 2 s, but the file's 8 s deadline runs out inside
      // face 3, and that deadline caps the face too, so face 3 is refused.
      t += 700;
      return t;
    };
    const faces = Array.from({ length: 12 }, () => face("kern-only.ttf"));
    const r = rebuildFile(
      faces,
      faces.map((_, i) => `pmd-${i}`),
      clock,
    );
    // The file's deadline also caps the face that runs into it.
    expect(r).toMatchObject({ ok: false, face: 3, reason: "face-time" });
    // A face whose last stage (writing) ran past the file's deadline: the next one never starts.
    let calls = 0;
    const late = rebuildFile(
      faces,
      faces.map((_, i) => `pmd-${i}`),
      () => (++calls === 5 ? 9000 : 0),
    );
    expect(late).toMatchObject({ ok: false, reason: "file-time" });
  });
});
