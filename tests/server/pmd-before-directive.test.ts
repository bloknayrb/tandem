/**
 * A letter, digit or colon typed straight before a form field: in the file
 * `Add:field{...}` is one text (SPEC 3.3), and up to 1.6.2 the save wrote
 * that, so the field was gone and its name stood in the sentence.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { PhrasingContent, Root, RootContent } from "mdast";
import { beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { pmdBackupText } from "../../src/server/file-io/markdown.js";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { backupAsPmd } from "../../src/server/file-io/pmd/backup.js";
import { bodyText, parseContainer } from "../../src/server/file-io/pmd/container.js";
import { loadPmd, savePmd } from "../../src/server/file-io/pmd/file.js";
import { PmdLayout, prepareForLayout } from "../../src/server/file-io/pmd/layout-engine.js";

const root = path.resolve(import.meta.dirname, "../..");
let engine: WebAssembly.Module;
beforeAll(async () => {
  engine = await WebAssembly.compile(readFileSync(path.join(root, "vendor/pmd-web/pmd.wasm")));
});

/** The problem that leaves the file with no pages, or null when it has some. */
function stops(text: string): string | null {
  const prepared = prepareForLayout(text);
  if (!prepared.ok) throw new Error("not a .pmd");
  const { pages, problems } = new PmdLayout(engine, prepared.text).info;
  return pages > 0 ? null : (problems.find((p) => !p.warning)?.code ?? "no pages");
}

const file = (body: string) => `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n%PMD:end\n`;

function body(text: string): string {
  const r = parseContainer(text);
  if (!r.ok) throw new Error("not a container");
  return bodyText(r.container).trim();
}

const FIELD = ":field{name=who}";
const text = (value: string): PhrasingContent => ({ type: "text", value });
const raw = (value: string): PhrasingContent => ({ type: "html", value });
const para = (...children: PhrasingContent[]): RootContent => ({ type: "paragraph", children });
const inEditor = (tree: Root): Root => {
  const doc = new Y.Doc();
  mdastToYDoc(doc, tree);
  return yDocToMdast(doc);
};
const save = (...children: RootContent[]) =>
  savePmd(file("Old."), inEditor({ type: "root", children }));
const firstBlock = (source: string) => loadPmd(source).tree.children[0];
const bare = (n: unknown) =>
  JSON.parse(JSON.stringify(n, (k, v) => (k === "position" ? undefined : v)));

describe("text typed straight before a form field", () => {
  it.each(["Add", "Add:", "Add1", "a", ":", "a\\", "Add(", "é", "_", "&am", "x & y"])(
    "keeps %j and the field",
    (typed) => {
      const saved = save(para(text(typed), raw(FIELD)));
      expect(saved.notices).toEqual([]);
      expect(bare(firstBlock(saved.text))).toEqual(para(text(typed), raw(FIELD)));
      // Saved again, the file keeps its bytes.
      expect(savePmd(saved.text, inEditor(loadPmd(saved.text).tree)).changed).toBe(false);
    },
  );

  it("spells only the character that meets the field", () => {
    expect(body(save(para(text("Add"), raw(FIELD))).text)).toBe(`Ad&#x64;${FIELD}`);
    expect(body(save(para(text("Add "), raw(FIELD))).text)).toBe(`Add ${FIELD}`);
    expect(body(save(para(text("Add("), raw(FIELD))).text)).toBe(`Add(${FIELD}`);
  });

  it("does the same before a highlight, in a heading, and in a mark", () => {
    const mark = ":mark[now]";
    const saved = save(
      { type: "heading", depth: 2, children: [text("Do it"), raw(mark)] },
      para({ type: "strong", children: [text("Do it"), raw(mark)] }),
      para({ type: "strong", children: [text("Do it")] }, raw(mark)),
    );
    expect(saved.notices).toEqual([]);
    expect(body(saved.text)).toBe(
      `## Do i&#x74;${mark}\n\n**Do i&#x74;${mark}**\n\n**Do it**${mark}`,
    );
  });

  it("does the same in a table's cell", () => {
    const start = file(`| Name | Who |\n| --- | --- |\n| A | b ${FIELD} |`);
    const tree = inEditor(loadPmd(start).tree);
    const json = JSON.stringify(tree).replace('"b "', '"b"');
    const saved = savePmd(start, JSON.parse(json) as Root);
    expect(body(saved.text)).toContain(`| &#x62;${FIELD} |`);
    expect(saved.notices).toEqual([]);
  });

  const strong = (...children: PhrasingContent[]): PhrasingContent => ({
    type: "strong",
    children,
  });
  it.each<[string, PhrasingContent[]]>([
    ["before a bold field", [text("Add"), strong(raw(FIELD))]],
    ["after a bold field", [strong(raw(FIELD)), text("Add")]],
    ["on both sides of one", [text("Add"), strong(raw(FIELD)), text("é")]],
    ["before one bold letter and a highlight", [text("a"), strong(text("b"), raw(":mark[now]"))]],
  ])("keeps the field and the bold with a letter %s", (_, children) => {
    const saved = save(para(...children));
    expect(saved.notices).toEqual([]);
    expect(bare(firstBlock(saved.text))).toEqual(para(...children));
  });

  it("is a field to the page engine too", () => {
    // Two fields of one name leave a file with no pages, so this shows which one it counts.
    const form = readFileSync(path.join(root, "tests/fixtures/pmd/form.pmd"), "utf8");
    const withLine = (line: string) => form.replace("%PMD:body\n", `%PMD:body\n${line}\n\n`);
    expect(stops(withLine("Ad&#x64;:field{name=new}"))).toBeNull();
    expect(stops(withLine("Add:field{name=email}"))).toBeNull();
    expect(stops(withLine("Ad&#x64;:field{name=email}"))).not.toBeNull();
  });

  it.each([
    "Add",
    "Add:",
    "Add1",
    "a\\",
    "Add(",
    "C:\\t",
    "a\\1",
    "a\\\\b",
    "a\\:",
    "_a_b",
    "__a__b",
    "a_\\_b",
    "http:",
  ])("keeps %j and the field in a backup", (typed) => {
    const line = para(
      text("A "),
      { type: "strong", children: [text("bold")] },
      text(` ${typed}`),
      raw(FIELD),
      text(" B"),
    );
    const doc = new Y.Doc();
    mdastToYDoc(doc, { type: "root", children: [line] });
    const back = loadPmd(backupAsPmd(pmdBackupText(doc))).tree.children[0];
    expect(bare(back)).toEqual(line);
  });
});
