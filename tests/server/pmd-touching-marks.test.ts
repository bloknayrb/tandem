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
  ["no marks, but a heading whose last line is a space", "<b>`c`---\n&nbsp;\n-"],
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

  // Touching references merge to `[Guide][api]`, which the disk also has as one link.
  const pair = "[Guide]: /guide\n[api]: /api";
  const intro = "See [Guide][api] and ![Guide][api].";
  it.each([
    ["in bold and bold", "Read the **[Guide]**__[api]__ now."],
    ["in italics and italics", "_[Guide]_*[api]*"],
    ["an image and a link", "_![Guide]_*[api]*"],
    ["in a list item", "- x\n- _[Guide]_*[api]*"],
  ])("keeps two links apart when a link spelled like both is deleted: %s", (_name, body) => {
    const file = (first: string) => `${first}\n\n${body}\n\n${pair}`;
    const see = (tree: Root) => {
      (tree.children[0] as Paragraph).children = [{ type: "text", value: "See." }];
    };
    expect(save(file(intro), see)).toEqual({ body: file("See."), notices: [] });
    expect(save(file(intro), (tree) => tree.children.splice(0, 1)).body).toBe(`${body}\n\n${pair}`);
    // The link's target changed in the same edit.
    const moved = save(file(intro), (tree) => {
      see(tree);
      const defs = tree.children[tree.children.length - 1] as { value: string };
      defs.value = defs.value.replace("/api", "/new");
    });
    expect(moved.body).toBe(file("See.").replace("/api", "/new"));
  });

  it.each([
    ["*[c]*_[a][b]_*[b][b]*", "abc", "cba"],
    ["*[b]*_[a][c]_\n\nSee [c][c].", "abc", "bcc"],
    ["*[a]*_[b]_*[a][a]*", "abc", "bac"],
  ])("keeps links as written when their targets change: %s", (body, from, to) => {
    const defs = (t: string) => `[a]: /${t[0]}\n[b]: /${t[1]}\n[c]: /${t[2]}`;
    const r = save(`${body}\n\n${defs(from)}`, (tree) => {
      (tree.children[tree.children.length - 1] as { value: string }).value = defs(to);
    });
    expect(r).toEqual({ body: `${body}\n\n${defs(to)}`, notices: [] });
  });

  it("still writes an edit to a heading whose marks were regrouped", () => {
    const r = save("*a*\\\n*b*\n-", (tree) => {
      (tree.children[0] as unknown as Paragraph).children.push({ type: "text", value: " c" });
    });
    expect(r.body).toBe("## *a b* c");
  });
});
