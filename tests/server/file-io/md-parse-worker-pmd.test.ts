/**
 * The parse worker's `.pmd` load refuses a tree with too many blocks before it
 * reaches the main thread (#1982), counting nested blocks too: one list of
 * many items is one top-level block and many elements.
 */
import { describe, expect, it } from "vitest";
import { reply } from "../../../src/server/file-io/md-parse-worker.js";

function pmd(body: string): string {
  return `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n%PMD:end\n`;
}

const limits = { maxDepth: 256, maxReplyChars: 10_000_000 };

describe("parse worker, .pmd block cap", () => {
  it("counts list items, not only top-level blocks", () => {
    const list = Array.from({ length: 300 }, (_, i) => `- item ${i}`).join("\n");
    const r = reply({ kind: "pmd-load", text: pmd(list), maxBlocks: 100, ...limits });
    expect(r).toEqual({ ok: false, reason: "block-count" });
  });

  it("loads the same list under a cap it fits", () => {
    const list = Array.from({ length: 300 }, (_, i) => `- item ${i}`).join("\n");
    const r = reply({ kind: "pmd-load", text: pmd(list), maxBlocks: 10_000, ...limits });
    expect(r.ok).toBe(true);
  });
});
