/**
 * The fonts a new `.pmd` starts with (`vendor/pmd-starter-fonts/`), held to
 * the pin their build script wrote. Whether the script still makes these same
 * files is `scripts/pmd-fonts/make-starter-fonts.py --check`, which needs the
 * network.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FACES, starterFor } from "../../src/server/file-io/pmd/new-file/starter.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const DIR = path.join(ROOT, "vendor/pmd-starter-fonts");
const pin = JSON.parse(readFileSync(path.join(DIR, "pin.json"), "utf8")) as {
  tool: string;
  sources: { package: string; integrity: string }[];
  packs: Record<string, [number, number][]>;
  files: Record<string, string>;
};
const sorted = (xs: Iterable<string>) => [...xs].sort();

describe("the starter fonts", () => {
  it("are the files the pin names, and no others", () => {
    const files = readdirSync(DIR).filter((f) => f !== "pin.json");
    expect(sorted(files)).toEqual(sorted(Object.keys(pin.files)));
    for (const [file, sha256] of Object.entries(pin.files)) {
      const bytes = readFileSync(path.join(DIR, file));
      expect(createHash("sha256").update(bytes).digest("hex"), file).toBe(sha256);
    }
  });

  it("name a script that exists, and sources by hash", () => {
    expect(existsSync(path.join(ROOT, pin.tool))).toBe(true);
    expect(pin.sources.length).toBeGreaterThan(0);
    for (const s of pin.sources) expect(s.integrity, s.package).toMatch(/^sha512-/);
  });

  it("are each declared once, and each declared one is there", () => {
    const fonts = Object.keys(pin.files).filter((f) => f.endsWith(".ttf"));
    expect(sorted(FACES.map((f) => f.file))).toEqual(sorted(fonts));
  });

  it("are packed by what the text holds", () => {
    const families = (text: string) => [
      ...new Set(
        starterFor(text, "a4")
          .style.join("\n")
          .match(/(?<=font-family: ")[^"]+(?="; src)/g),
      ),
    ];
    const always = families("Plain, with \u2713 and \u2211.");
    expect(always).not.toContain("Noto Emoji");
    expect(families("Ж")).toEqual(expect.arrayContaining([...always, "Noto Serif Greek Cyrillic"]));
    expect(families("Ж")).not.toContain("Noto Emoji");
    expect(families("🎉")).toEqual(expect.arrayContaining([...always, "Noto Emoji"]));
  });

  it("say how many characters show as a box", () => {
    const boxes = (text: string) => starterFor(text, "a4").boxes;
    expect(boxes("Plain, Ж, 🎉, ✓, and\na\u0323 dot below.")).toBe(0);
    expect(boxes("漢字, 漢 and 𠮷")).toBe(4);
    // Marks that take no room are no boxes.
    expect(boxes("葛\u{E0100}\u200D")).toBe(1);
  });

  it("end every list with the boxes, for what nothing else draws", () => {
    const lists = starterFor("Ж🎉", "a4")
      .style.filter((l) => /^(body|pre, code) \{/.test(l))
      .map((l) => l.match(/font-family: ([^;]+);/)?.[1]);
    expect(lists).toHaveLength(2);
    for (const list of lists) expect(list).toMatch(/, "Tandem Box", "Tandem Box Emoji"$/);
  });
});
