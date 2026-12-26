/**
 * A refusal while the rebuilt face is written is a value like any other
 * (`rebuild.ts`: "a refusal is a value, never a throw"), so it cannot escape
 * `rebuildFile` into the pages worker. The writer is replaced by one that
 * refuses, because which real tables make it do so is beside the point.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/server/file-io/pmd/fonts/sfnt.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/server/file-io/pmd/fonts/sfnt.js")>();
  return { ...real, writeFace: () => real.refuse("field-range", "test") };
});

const { rebuildFace, rebuildFile } = await import("../../src/server/file-io/pmd/fonts/rebuild.js");

describe("a refusal while writing the face", () => {
  const face = new Uint8Array(
    readFileSync(path.resolve(import.meta.dirname, "../fixtures/pmd-fonts/hinted.ttf")),
  );
  it("is returned, not thrown", () => {
    expect(rebuildFace(face, "pmd-x")).toEqual({ ok: false, reason: "field-range" });
    expect(rebuildFile([face], ["pmd-x"])).toEqual({ ok: false, face: 0, reason: "field-range" });
  });
});
