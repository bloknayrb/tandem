/**
 * Touching marks in a `.pmd`: the editor holds a mark as a run of text, so two
 * that touch, or meet at a hard break, are one there and two in the file. An
 * unedited block must still be saved as written. The random loop is in
 * pmd-commonmark.test.ts ("saves an unedited document byte for byte").
 */
import type { Paragraph, Root } from "mdast";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { loadPmd, savePmd } from "../../src/server/file-io/pmd/file.js";

function save(body: string, edit: (tree: Root) => void = () => {}) {
  const text = `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n%PMD:end\n`;
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(text).tree);
  const tree = yDocToMdast(doc);
  edit(tree);
  const out = savePmd(text, tree);
  return {
    body: out.text.split("%PMD:body\n")[1].split("\n%PMD:end")[0],
    notices: out.notices,
  };
}

/** Bodies the editor regroups, each saved with other marks before the fix. */
const REGROUPED = [
  ["emphasis on both lines of a heading", "*a*\\\n*b*\n-"],
  ["a link on both lines of a heading", "[l](u)\\\n[l](u)\n-"],
  ["in a quote", "> [l](u)\\\n> [l](u)\n> -"],
  ["breaks inside nested marks", "- ***`c`\n\\\n\\\na***\n-"],
  ["marks that hold only delimiters", "__**\n\\\n\\\n*__"],
  ["a link that starts a mark", "[l](u)***[l](u)*\na**"],
] as const;

describe("touching marks in a .pmd", () => {
  it.each(REGROUPED)("saves them as written: %s", (_name, body) => {
    expect(save(body)).toEqual({ body, notices: [] });
  });

  it.each(REGROUPED)("leaves them alone when another block is edited: %s", (_name, body) => {
    const r = save(`Intro\n\n${body}`, (tree) => {
      (tree.children[0] as Paragraph).children.push({ type: "text", value: " more" });
    });
    expect(r).toEqual({ body: `Intro more\n\n${body}`, notices: [] });
  });

  it("still writes an edit to a heading whose marks were regrouped", () => {
    const r = save("*a*\\\n*b*\n-", (tree) => {
      (tree.children[0] as unknown as Paragraph).children.push({ type: "text", value: " c" });
    });
    expect(r.body).toBe("## *a b* c");
  });
});
