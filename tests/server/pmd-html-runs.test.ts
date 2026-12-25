/**
 * Touching inline HTML in a `.pmd` (#2788): the editor holds touching raw
 * runs as one, and a save must still judge each run as the disk's own nodes
 * are judged. The random loop is in pmd-commonmark.test.ts ("saves an
 * unedited document byte for byte").
 */
import type { List, Paragraph, PhrasingContent, Root } from "mdast";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { blockLikeRunsAsText } from "../../src/server/file-io/pmd/block-like-runs.js";
import { loadPmd, savePmd } from "../../src/server/file-io/pmd/file.js";

/** Save `body` after a trip through the editor and `edit`: the saved body and the notices. */
function save(body: string, edit: (tree: Root) => void = () => {}) {
  const text = `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n%PMD:end\n`;
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(text).tree);
  const tree = yDocToMdast(doc);
  edit(tree);
  const out = savePmd(text, tree);
  return {
    body: out.text.split("%PMD:body\n")[1].split("\n%PMD:end")[0],
    changed: out.changed,
    notices: out.notices,
  };
}

function append(value: string) {
  return (tree: Root) => {
    (tree.children[0] as Paragraph).children.push({ type: "text", value });
  };
}

describe("touching inline HTML in an unedited .pmd (#2788)", () => {
  it.each([
    ["on an indented paragraph line", "a\n    </div><script>"],
    ["on a line after a tab", "a\n\t<!-- c --><pre><span>"],
    ["in a quote", "> a\n>       <script></div>"],
    ["on a quote's lazy line", "> a\n      <script></div>"],
    ["in a list item", "- a\n      </div><script>"],
    ["after a box", "- [x] <div><span>"],
    ["beside a link by reference", "a\n    <div>[r]\n\n[r]: /u"],
    [
      "with the rest of the paragraph spelled its own way",
      "x _a_b_ [l](<a b>)\n    <pre><!-- c -->",
    ],
    ["seed 60", ")\n     </div><script>\n<pre><!-- c -->_     `\n]]><!-- c -->"],
  ])("saves byte for byte: %s", (_name, body) => {
    expect(save(body)).toEqual({ body, changed: false, notices: [] });
  });
});

describe("a paragraph of touching inline HTML after an edit", () => {
  it("writes as text only the run that would start a block, and says so", () => {
    const r = save("a\n    </div><span>", append(" b"));
    expect(r.body).toBe("a\n\\</div><span> b");
    expect(r.notices).toContainEqual({ kind: "marks-dropped" });
  });

  it("keeps touching runs in the middle of a line", () => {
    const r = save("a <div><span>", append(" b"));
    expect(r).toMatchObject({ body: "a <div><span> b", notices: [] });
  });

  // Each run's later line was a paragraph line on disk only for its
  // indentation, which the editor does not hold.
  it.each([
    ["HTML", "a <!-- c\n    <div> -->", "a \\<!-- c\n\\<div> --> b"],
    ["a list item", "a <!-- c\n    - d -->", "a \\<!-- c\n\\- d --> b"],
    [
      "after another run",
      "a\n    <!-- c --><![CDATA[\n    <div>]]>",
      "a\n\\<!-- c -->\\<!\\[CDATA\\[\n\\<div>\\]\\]> b",
    ],
  ])("writes as text a run whose later line would start a block: %s", (_name, body, want) => {
    expect(save(body)).toMatchObject({ body, changed: false });
    const r = save(body, append(" b"));
    expect(r.body).toBe(want);
    expect(r.notices).toContainEqual({ kind: "marks-dropped" });
  });

  it("keeps a run over two lines that starts no block", () => {
    const r = save("a <!-- c\n    d --><span>", append(" b"));
    expect(r).toMatchObject({ body: "a <!-- c\nd --><span> b", notices: [] });
  });

  // Inside a mark or link the run still starts a line of the paragraph.
  it.each([
    ["a link, beside a link by reference", "a\n    <div>[r]\n\n[r]: /u", "link"],
    ["a link, over two lines", "a <!-- c\n    <div> -->[r]\n\n[r]: /u", "link"],
    ["bold", "a\n    <div>c", "strong"],
  ] as const)("saves when the paragraph is made %s", (_name, body, type) => {
    const r = save(body, (tree) => {
      const p = tree.children[0] as Paragraph;
      const mark = type === "link" ? { type, url: "w" } : { type };
      p.children = [{ ...mark, children: p.children } as PhrasingContent];
    });
    expect(r.body).toMatch(/\\<div>/);
    expect(r.notices).toContainEqual({ kind: "marks-dropped" });
  });

  it("saves a mark holding such a run unedited, and after an edit", () => {
    const body = "*a\n    <div>c* d";
    expect(save(body)).toEqual({ body, changed: false, notices: [] });
    expect(save(body, append(" b")).body).toBe("*a\n\\<div>c* d b");
  });

  it("saves emphasis in emphasis byte for byte, which the editor holds as one", () => {
    const body = "*b\n    *<div>c* d*";
    expect(save(body)).toEqual({ body, changed: false, notices: [] });
  });

  it.each([
    ["inline", "- [x] <div><span>", "- [x] <div><span> b"],
    ["alone on its line", "- [x]\n  foo <div>", "- [x] <div> b"],
  ])("keeps a tag that starts the text of a boxed item: box %s", (_name, body, want) => {
    const r = save(body, (tree) => {
      const p = (tree.children[0] as List).children[0].children[0] as Paragraph;
      if (p.children[0].type === "text") p.children.shift();
      p.children.push({ type: "text", value: " b" });
    });
    expect(r).toMatchObject({ body: want, notices: [] });
  });

  it.each(["![logo](u) caption", "[r] x", "<span>c", "text"])(
    "leaves a box alone on its line when a later block is edited: %s",
    (first) => {
      const tail = "\n\n[r]: /u";
      const r = save(`- [x]\n  ${first}\n\n  more${tail}`, (tree) => {
        const p = (tree.children[0] as List).children[0].children[1] as Paragraph;
        p.children.push({ type: "text", value: " b" });
      });
      expect(r).toMatchObject({ body: `- [x]\n  ${first}\n\n  more b${tail}`, notices: [] });
    },
  );

  it("sees a run as starting its line past a space typed after a hard break", () => {
    const body = "a\\\n    <div>";
    const space = (tree: Root) => {
      (tree.children[0] as Paragraph).children.splice(2, 0, { type: "text", value: " " });
    };
    // The space is not written, so the paragraph is the disk's again.
    expect(save(body, space)).toMatchObject({ body, changed: false });
    const r = save(body, (tree) => {
      space(tree);
      append(" b")(tree);
    });
    expect(r.body).toBe("a\\\n\\<div> b");
    expect(r.notices).toContainEqual({ kind: "marks-dropped" });
  });

  it("looks at each of many runs over two lines a few times, not once per run before it", () => {
    let reads = 0;
    const nodes = Array.from({ length: 500 }, () => ({
      type: "html" as const,
      get value() {
        reads++;
        return "<!-- c\nd -->";
      },
    }));
    const report = { droppedMarks: false, reparsed: false, refs: new Map() };
    blockLikeRunsAsText([{ type: "text", value: "a " }, ...nodes], report);
    expect(reads).toBeLessThan(500 * 10);
  });
});
