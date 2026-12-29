/**
 * The two sides of a `.pmd` compare (`pmd-compare`): what the editor holds and
 * what the file holds, spelled alike. A document just saved must compare equal
 * to its file, or the window reports changes nobody made.
 */
import type { Root } from "mdast";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { PmdComparePayload } from "../../../src/server/file-io/md-parse-worker.js";
import { reply } from "../../../src/server/file-io/md-parse-worker.js";
import { mdastToYDoc, yDocToMdast } from "../../../src/server/file-io/mdast-ydoc.js";
import { loadPmd, savePmd } from "../../../src/server/file-io/pmd/file.js";
import { PmdSaveError } from "../../../src/server/file-io/pmd/save.js";
import { withInternal } from "../../../src/shared/origins.js";
import { pmdText } from "../../helpers/pmd-fixture.js";
import { mulberry32 } from "../../helpers/prng.js";

const LIMITS = { maxDepth: 256, maxReplyChars: 1e8, maxBlocks: 1e6, maxSideChars: 1e6 };

/** The file as the editor holds it once opened. */
function opened(text: string): Root {
  const doc = new Y.Doc();
  withInternal(doc, () => mdastToYDoc(doc, loadPmd(text).tree));
  return yDocToMdast(doc);
}

const ask = (diskText: string, edited: Root, limits = {}) =>
  reply({
    kind: "pmd-compare",
    diskText,
    editedJson: JSON.stringify(edited),
    ...LIMITS,
    ...limits,
  });

function compared(diskText: string, edited: Root, limits = {}): PmdComparePayload {
  const r = ask(diskText, edited, limits);
  if (!r.ok) throw new Error(JSON.stringify(r));
  return JSON.parse(r.json) as PmdComparePayload;
}

const text = (value: string) => ({ type: "text" as const, value });
const para = (...children: unknown[]) => ({ type: "paragraph", children }) as Root["children"][0];

const RICH = [
  "# Heading {#top}",
  "",
  "One *two* **three** `four` [five](https://example.com).",
  "",
  "- a",
  "- b",
  "  - c",
  "",
  "> quoted",
  "",
  "::: note",
  "Inside.",
  ":::",
  "",
  "| a | b |",
  "|---|---|",
  "| 1 | 2 |",
  "",
  "```js",
  "x = 1",
  "```",
  "",
  "Costs $*a*$ here.",
].join("\n");

const WORDS = [
  "a",
  "bold ",
  " lead",
  "1.",
  "*",
  "_x_",
  "`",
  "[b]",
  "<i>",
  "#",
  ":::",
  "$5$",
  "\n",
  "|",
];

/** A document of the editor's block types, with text and marks a writer has to escape or move. */
function generated(rnd: () => number): Root {
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
  const many = <T>(max: number, make: () => T): T[] =>
    Array.from({ length: Math.floor(rnd() * max) + 1 }, make);
  const inline = (): unknown => {
    if (rnd() < 0.05) return { type: "break" };
    const t = text(many(4, () => pick(WORDS)).join(rnd() < 0.5 ? " " : ""));
    const type = pick(["text", "text", "strong", "emphasis", "delete"]);
    return type === "text" ? t : { type, children: [t] };
  };
  const p = () => para(...(rnd() < 0.1 ? [] : many(3, inline)));
  const block = (): Root["children"][0] => {
    const kind = pick(["p", "p", "p", "h", "q", "l", "c", "r"]);
    if (kind === "h") {
      return { ...p(), type: "heading", depth: 2 } as Root["children"][0];
    }
    if (kind === "q") return { type: "blockquote", children: [p()] } as Root["children"][0];
    if (kind === "l") {
      const children = many(3, () => ({ type: "listItem", spread: false, children: [p()] }));
      return { type: "list", ordered: rnd() < 0.5, spread: false, children } as Root["children"][0];
    }
    if (kind === "c") return { type: "code", value: pick(WORDS) } as Root["children"][0];
    return kind === "r" ? { type: "thematicBreak" } : p();
  };
  return { type: "root", children: many(6, block) };
}

describe("pmd-compare", () => {
  it("shows an untouched document and its file as the same text", () => {
    const disk = pmdText(RICH);
    const { current, other, diskUnsafe } = compared(disk, opened(disk));
    expect(current).toBe(other);
    expect(other).toContain("Inside.");
    expect(other).toContain("Costs $*a*$ here.");
    expect(diskUnsafe).toBe(false);
  });

  it("shows an edit, and only the edit", () => {
    const disk = pmdText("First.\n\nSecond.");
    const { current, other } = compared(pmdText("First.\n\nSecond, on disk."), opened(disk));
    expect(current).toBe("First.\n\nSecond.\n");
    expect(other).toBe("First.\n\nSecond, on disk.\n");
  });

  // What a save drops or respells its own way is no difference.
  it.each([
    ["a space at a paragraph's end", [para(text("Hello "))]],
    ["a space at a paragraph's start", [para(text(" Hello"))]],
    ["an empty paragraph", [para(text("One")), para(), para(text("Two"))]],
    [
      "a bold that ends with a space",
      [para({ type: "strong", children: [text("bold ")] }, text("then text"))],
    ],
    ["text that looks like Markdown", [para(text("1. not a list *or* this"))]],
  ])("a saved document equals its file: %s", (_name, children) => {
    const edited = { type: "root", children } as Root;
    const { text: saved } = savePmd(pmdText("Before."), edited);
    const { current, other } = compared(saved, edited);
    expect(current).toBe(other);
  });

  it("a saved document equals its file, for generated documents", () => {
    let saves = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const edited = generated(mulberry32(seed));
      let saved: string;
      try {
        saved = savePmd(pmdText("Before."), edited).text;
      } catch (err) {
        if (err instanceof PmdSaveError) continue;
        throw err;
      }
      saves++;
      const { current, other } = compared(saved, edited);
      expect(current, `seed ${seed}`).toBe(other);
    }
    expect(saves).toBeGreaterThan(300);
  });

  it("says when Tandem could not save into the file", () => {
    const disk = pmdText("One\n\nTwo");
    const { current, other, diskUnsafe } = compared(disk.replace(/\n/g, "\r\n"), opened(disk));
    expect(diskUnsafe).toBe(true);
    expect(current).toBe(other);
  });

  it("does not blame the file on disk for a document too deep to write", () => {
    let node: unknown = para(text("x"));
    for (let i = 0; i < 20_000; i++) node = { type: "blockquote", children: [node] };
    const deep = { type: "root", children: [node] } as Root;
    const stringify = vi.spyOn(JSON, "parse").mockReturnValueOnce(deep);
    const r = reply({
      kind: "pmd-compare",
      diskText: pmdText("x"),
      editedJson: "",
      ...LIMITS,
    });
    stringify.mockRestore();
    expect(r).toEqual({ ok: false, reason: "parse-memory" });
  });

  it("answers no more of a side than one character past the cap", () => {
    const disk = pmdText("a".repeat(500));
    const { current, other } = compared(disk, opened(disk), { maxSideChars: 100 });
    expect(current).toHaveLength(101);
    expect(other).toHaveLength(101);
  });

  it("refuses a file that opening would refuse", () => {
    const edited = opened(pmdText("x"));
    expect(ask("just some text", edited)).toMatchObject({ ok: false, pmdFile: expect.anything() });
    expect(ask(pmdText("> > > > x"), edited, { maxDepth: 4 })).toEqual({
      ok: false,
      reason: "parse-depth",
    });
    expect(ask(pmdText("a\n\nb\n\nc"), edited, { maxBlocks: 2 })).toEqual({
      ok: false,
      reason: "block-count",
    });
  });
});
