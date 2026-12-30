/**
 * A .pmd whose section is longer than the call stack can spread (about
 * 120,000 elements on Node 22) still saves: the 1.5.1 hand test found a
 * 300,000-paragraph file that opened but could not be saved or laid out
 * ("Maximum call stack size exceeded" in `serializeContainer`, and in
 * `save.ts` for a long code block). `pmd-no-spread-calls.test.ts` refuses
 * the call shape that caused it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Root } from "mdast";
import { describe, expect, it } from "vitest";
import { parseContainer, serializeContainer } from "../../src/server/file-io/pmd/container.js";
import { loadPmd, savePmd } from "../../src/server/file-io/pmd/file.js";

const LINES = 150_000;
const minimal = fs.readFileSync(path.join(__dirname, "../fixtures/pmd/minimal.pmd"), "utf8");

describe("a .pmd with a section past the call stack's spread limit", () => {
  it("serializes a section of 300,000 lines", () => {
    const parsed = parseContainer(minimal);
    if (!parsed.ok) throw new Error("fixture did not parse");
    const lines = Array.from({ length: 300_000 }, (_, i) => `line ${i}`);
    const c = {
      ...parsed.container,
      sections: parsed.container.sections.map((s) => (s.name === "body" ? { ...s, lines } : s)),
    };
    const text = serializeContainer(c);
    expect(text.endsWith("line 299999\n%PMD:end\n")).toBe(true);
    expect(text.split("\n").length).toBeGreaterThan(300_000);
  });

  it("saves an edit to a file whose body holds a code block of 150,000 lines", () => {
    const code = Array.from({ length: LINES }, (_, i) => `line ${i}`).join("\n");
    const text = minimal.replace("%PMD:body\n", `%PMD:body\n\`\`\`\n${code}\n\`\`\`\n\n`);
    const tree: Root = loadPmd(text).tree;
    tree.children.push({ type: "paragraph", children: [{ type: "text", value: "added" }] });
    const saved = savePmd(text, tree);
    expect(saved.changed).toBe(true);
    expect(saved.text).toContain(`line ${LINES - 1}\n\`\`\``);
    expect(saved.text).toContain("\nadded\n");
  }, 30_000);
});
