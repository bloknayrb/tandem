/**
 * Portable Markdown, spec 7f38a44..c535290: links by reference and their
 * definitions (SPEC 3.1, 3.3, section 4 `unused-definition` and
 * `duplicate-definition`), the GitHub table rules (`bad-table`), and a code
 * block with no closing line in a directive. One test per rule; the
 * CommonMark examples themselves run in pmd-commonmark.test.ts.
 */
import type { List, Paragraph, PhrasingContent, Root } from "mdast";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { indexBody } from "../../src/server/file-io/pmd/anchor.js";
import {
  isDefinitionsNode,
  type PmdBlock,
  parseBody,
  treeRefs,
} from "../../src/server/file-io/pmd/blocks.js";
import { diskReads, usesRemovedDefinition } from "../../src/server/file-io/pmd/disk-runs.js";
import { loadPmd, savePmd } from "../../src/server/file-io/pmd/file.js";
import { normalizeForPmd } from "../../src/server/file-io/pmd/normalize.js";
import { PmdSaveError } from "../../src/server/file-io/pmd/save.js";
import { newReport, writeBlock } from "../../src/server/file-io/pmd/write.js";
import { parseInlines, referenceOf } from "../../src/shared/pmd/inlines.js";
import { normalizeLabel, parseDefinitions } from "../../src/shared/pmd/refs.js";

function file(body: string): string {
  return `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n%PMD:end\n`;
}

function roundTrip(tree: Root): Root {
  const doc = new Y.Doc();
  mdastToYDoc(doc, tree);
  return yDocToMdast(doc);
}

function editorTree(text: string): Root {
  return roundTrip(loadPmd(text).tree);
}

/** The first paragraph's inline nodes, as read. */
function inlinesOf(body: string): PhrasingContent[] {
  const b = parseBody(body).blocks.find((x) => x.node.type === "paragraph") as PmdBlock;
  return (b.node as Paragraph).children;
}

function refRun(body: string): ReturnType<typeof referenceOf> {
  const run = inlinesOf(body).find((n) => n.type === "html");
  return run && referenceOf(run);
}

function codes(body: string): string[] {
  return parseBody(body).issues.map((i) => `${i.line}:${i.code}`);
}

describe("definitions (SPEC 3.1)", () => {
  it("reads a definition at a paragraph start as no block, carried raw", () => {
    const blocks = parseBody('[spec]: https://e.org/s "The spec"\nRead it.').blocks;
    expect(blocks.map((b) => b.node.type)).toEqual(["html", "paragraph"]);
    expect(isDefinitionsNode(blocks[0].node)).toBe(true);
    expect(blocks[1].lines[0].abs).toBe(2);
  });

  it("takes a target and a title on the lines after the colon", () => {
    const r = parseDefinitions('[a]:\n/u\n"t"\ntext');
    expect(r.lines).toBe(3);
    expect(r.defs[0].def).toEqual({ url: "/u", title: "t" });
  });

  it("ends a definition before a title line with something after it", () => {
    const r = parseDefinitions('[a]: /u\n"t" more');
    expect(r.lines).toBe(1);
    expect(r.defs[0].def.title).toBeNull();
  });

  it("refuses a plain empty target but takes <>", () => {
    expect(parseDefinitions("[a]:").lines).toBe(0);
    expect(parseDefinitions("[a]: <>").defs[0].def.url).toBe("");
  });

  it("folds case and inner space, as commonmark.js does (ẞ is SS)", () => {
    expect(normalizeLabel("The  Spec")).toBe(normalizeLabel("the\nspec"));
    expect(normalizeLabel(" \tThe Spec\n")).toBe(normalizeLabel("the spec"));
    expect(normalizeLabel("The Spec")).not.toBe(normalizeLabel("TheSpec"));
    expect(normalizeLabel("ẞ")).toBe(normalizeLabel("SS"));
  });

  it("takes a name of 999 characters but not 1000", () => {
    const n999 = "a".repeat(999);
    expect(parseDefinitions(`[${n999}]: /u`).lines).toBe(1);
    expect(parseDefinitions(`[${n999}a]: /u`).lines).toBe(0);
  });

  it("finds a name by a bracket's own text of any length, as commonmark.js does", () => {
    expect(refRun(`[a${" ".repeat(1200)}b]\n\n[a b]: /u`)?.url).toBe("/u");
  });

  it("does not end a paragraph", () => {
    expect(parseBody("text\n[a]: /u").blocks.map((b) => b.node.type)).toEqual(["paragraph"]);
  });

  it("makes no setext heading of definitions alone", () => {
    expect(parseBody("[a]: /u\n===\n\n[a]").blocks.map((b) => b.node.type)).toEqual([
      "html",
      "paragraph",
      "paragraph",
    ]);
    const heading = parseBody("[a]: /u\nTitle\n===\n\n[a]").blocks;
    expect(heading.map((b) => b.node.type)).toEqual(["html", "heading", "paragraph"]);
  });

  it("gives a definition in a quote or list item its name for the whole body", () => {
    expect(refRun("[a]\n\n> [a]: /q")?.url).toBe("/q");
    expect(refRun("[a]\n\n- [a]: /l")?.url).toBe("/l");
  });

  it("lets the first of two definitions of a name count", () => {
    expect(refRun("[a]\n\n[a]: /1\n[A]: /2")?.url).toBe("/1");
  });
});

describe("links and images by reference (SPEC 3.3)", () => {
  const defs = "\n\n[r]: /r 'T'\n[a]: /a";

  it("reads the full, collapsed and shortcut forms as raw runs with their target", () => {
    for (const src of ["[text][r]", "[r][]", "[r]", "[R]"]) {
      const ref = refRun(`${src}${defs}`);
      expect(ref, src).toMatchObject({ url: "/r", title: "T" });
    }
    const run = inlinesOf(`See [text][r].${defs}`)[1];
    expect(run).toEqual({ type: "html", value: "[text][r]" });
  });

  it("reads brackets that name no definition as text", () => {
    expect(inlinesOf(`[x] and a[i][j]${defs}`)).toEqual([
      { type: "text", value: "[x] and a[i][j]" },
    ]);
  });

  it("makes text of `[a][b]` when b has no definition, though a has one", () => {
    expect(inlinesOf(`[a][b]${defs}`)).toEqual([{ type: "text", value: "[a][b]" }]);
  });

  it("falls back to the shortcut when the bracket after it is no name", () => {
    const nodes = inlinesOf(`[a][b[c]]${defs}`);
    expect(nodes[0]).toEqual({ type: "html", value: "[a]" });
  });

  it("lets a target in parentheses come first", () => {
    const n = inlinesOf(`[r](/inline)${defs}`)[0];
    expect(n).toMatchObject({ type: "link", url: "/inline" });
    // A target that does not parse leaves the name.
    expect(inlinesOf(`[r](not a link)${defs}`)[0]).toEqual({ type: "html", value: "[r]" });
  });

  it("takes no name from text that holds a bracket", () => {
    expect(inlinesOf(`[a [b] c][]${defs}`).some((n) => n.type === "html")).toBe(false);
  });

  it("counts a link by reference as a link for the link-in-link rule", () => {
    const nodes = inlinesOf(`[x [a] y](/u)${defs}`);
    expect(nodes.some((n) => n.type === "link")).toBe(false);
    expect(nodes.some((n) => n.type === "html" && n.value === "[a]")).toBe(true);
  });

  it("reads an image by reference as an object in passage text", () => {
    const run = inlinesOf(`![alt][r]${defs}`)[0];
    expect(run).toEqual({ type: "html", value: "![alt][r]" });
    expect(referenceOf(run)).toMatchObject({ image: true, url: "/r" });
    expect(parseInlines("![alt][r]", parseBody(defs).refs).text).toBe("\uFFFC");
  });

  it("gives the link text as passage text", () => {
    const b = parseBody(`Read [the spec][r] now.${defs}`).blocks[0];
    expect(b.kind === "leaf" && b.text).toBe("Read the spec now.");
  });
});

describe("definition issues (SPEC 4)", () => {
  it("reports a definition nothing names", () => {
    expect(
      codes(
        'Read [the specification][spec] first.\n\n[spec]: https://e.org/spec\n[old]: https://e.org/old "Nothing names this"',
      ),
    ).toEqual(["4:unused-definition"]);
  });

  it("reports the second definition of a name", () => {
    expect(
      codes(
        "Read [the specification][spec] first.\n\n[spec]: https://e.org/spec\n[Spec]: https://e.org/other",
      ),
    ).toEqual(["4:duplicate-definition"]);
  });

  it("counts a name used only in a table cell or a heading", () => {
    expect(codes("| [a] |\n|---|\n\n[a]: /u")).toEqual([]);
    expect(codes("# [a]\n\n[a]: /u")).toEqual([]);
  });

  it("checks nothing when the caller gives the body's definitions", () => {
    const refs = parseBody("[a]\n\n[a]: /u").refs;
    expect(parseBody("[a]: /u\n[a]: /v", { refs }).issues).toEqual([]);
  });

  it("reports them on open as places that do not follow PMD", () => {
    expect(loadPmd(file("x\n\n[a]: /u")).issues.map((i) => i.code)).toEqual(["unused-definition"]);
  });
});

describe("tables (SPEC 3.1, c535290)", () => {
  it("takes only the rows above the delimiter row with its number of cells as header rows", () => {
    const blocks = parseBody("| x |\n| a | b |\n| c | d |\n|---|---|\n| 1 | 2 |").blocks;
    expect(blocks.map((b) => b.node.type)).toEqual(["paragraph", "html"]);
    expect(blocks[1].lines[0].abs).toBe(2);
  });

  it("reads a delimiter row with no such row above it as text", () => {
    expect(parseBody("| a |\n|---|---|").blocks.map((b) => b.node.type)).toEqual(["paragraph"]);
  });

  it("lets a delimiter-shaped line that starts no table be a header row", () => {
    const b = parseBody("|-|\n|-|\n|-|").blocks;
    expect(b.map((x) => x.node.type)).toEqual(["table"]);
  });

  it("pads a short row and cuts a long one, and reports both", () => {
    const body = "| a | b |\n|---|---|\n| 1 |\n| 1 | 2 | 3 |";
    const b = parseBody(body).blocks[0];
    expect(b.kind === "leaf" && b.cells).toEqual(["a", "b", "1", "", "1", "2"]);
    expect(codes(body)).toEqual(["3:bad-table", "4:bad-table"]);
  });

  it("reads a row's text after its last pipe as a cell, and reports the row", () => {
    const body = "| a | b |\n|---|---|\n| 1 | 2";
    const b = parseBody(body).blocks[0];
    expect(b.kind === "leaf" && b.cells).toEqual(["a", "b", "1", "2"]);
    expect(codes(body)).toEqual(["3:bad-table"]);
  });

  it("still takes an attribute block after a row's last pipe", () => {
    expect(codes("| a |\n|---|\n| 1 | {#r1}")).toEqual([]);
  });

  it("counts a definition used only in a cut cell as unused", () => {
    const body = "| a |\n|---|\n| 1 | [s] |\n\n[s]: /u";
    expect(codes(body)).toEqual(["3:bad-table", "5:unused-definition"]);
  });
});

describe("a code block with no closing line (403fb94)", () => {
  it("takes the line that would close its directive, which stays open", () => {
    const r = parseBody("::: note\n```\ncode\n:::\n\npara");
    expect(r.blocks.map((b) => b.node.type)).toEqual(["html", "code"]);
    expect(r.issues.map((i) => i.code)).toEqual(["unclosed-directive", "unclosed-fence"]);
  });
});

describe("saving a body with links by reference", () => {
  const body = "Read [the spec][s] and [s] now.\n\n[s]: https://e.org/s\n\nOther text.";

  it("saves an unedited file byte for byte", () => {
    const text = file(body);
    expect(savePmd(text, editorTree(text)).text).toBe(text);
  });

  it("keeps a reference as written when the paragraph around it is edited", () => {
    const text = file(body);
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    const last = p.children[p.children.length - 1] as { value: string };
    last.value = " now, please.";
    const out = savePmd(text, tree).text;
    expect(out).toContain("Read [the spec][s] and [s] now, please.");
    expect(loadPmd(out).issues).toEqual([]);
  });

  it("keeps a reference raw in a normalize that has the body's definitions, and not without", () => {
    const tree = editorTree(file(body));
    const refs = parseBody(body).refs;
    const kept = normalizeForPmd(tree, undefined, refs).root.children[0] as Paragraph;
    expect(kept.children.filter((n) => n.type === "html")).toHaveLength(2);
    const lost = normalizeForPmd(tree, undefined, new Map()).root.children[0] as Paragraph;
    expect(lost.children.filter((n) => n.type === "html")).toHaveLength(0);
  });

  it("refuses a save that deletes a definition an unedited paragraph still uses", () => {
    const text = file(body);
    const tree = editorTree(text);
    tree.children.splice(1, 1);
    expect(() => savePmd(text, tree)).toThrow(PmdSaveError);
  });

  it("says, without quoting the text, that a refused save uses a removed definition", () => {
    const text = file("See [Docs].\n\n[docs]: /a");
    const tree = editorTree(text);
    tree.children.splice(1, 1);
    let err: unknown;
    try {
      savePmd(text, tree);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PmdSaveError);
    expect((err as PmdSaveError).removedDefinition).toBe(true);
    expect((err as PmdSaveError).message).not.toContain("Docs");
  });

  it("finds a removed definition's use quickly, in text only, when many go and a raw block stays", () => {
    const names = Array.from({ length: 1000 }, (_, k) => `d${k}`);
    const table = Array.from({ length: 2000 }, () => "| [d1] | x |").join("\n");
    const defs = names.map((n) => `[${n}]: /${n}`).join("\n");
    const body = `<div>\n${table}\n</div>\n\nSee [lost].\n\n[lost]: /l\n${defs}`;
    const before = diskReads(parseBody(body));
    const block = editorTree(file(body)).children.slice(0, 1);
    expect(usesRemovedDefinition(block, new Map(), before)).toBe(false);
    const text = file(body);
    const tree = editorTree(text);
    tree.children.splice(-1, 1);
    const started = performance.now();
    let err: unknown;
    try {
      savePmd(text, tree);
    } catch (e) {
      err = e;
    }
    expect(performance.now() - started).toBeLessThan(4000);
    expect((err as PmdSaveError).removedDefinition).toBe(true);
  });

  it("guards a kept paragraph under definitions the edit rewrote", () => {
    const text = file('[a]: /u "t"\n(see)\n\nOther.');
    const tree = editorTree(text);
    const defs = tree.children[0] as unknown as { type: string; value: string };
    expect(defs.type).toBe("html");
    defs.value = "[a]: /u";
    const out = savePmd(text, tree).text;
    expect(out).toContain("[a]: /u\n\\(see)\n\nOther.");
    expect(loadPmd(out).issues.map((i) => i.code)).toEqual(["unused-definition"]);
  });

  it("refuses a save that removes a definition a raw table's cell uses", () => {
    for (const table of [
      "| [d] | x |\n| --- | --- |\n| y |",
      "::: table\n| [d] | x |\n| --- | --- |\n:::",
    ]) {
      const text = file(`${table}\n\n[d]: /u`);
      const tree = editorTree(text);
      tree.children.splice(-1, 1);
      let err: unknown;
      try {
        savePmd(text, tree);
      } catch (e) {
        err = e;
      }
      expect((err as PmdSaveError).removedDefinition).toBe(true);
    }
  });

  it("leaves a kept paragraph unescaped under an indented definition that has its title", () => {
    const text = file('[a]: /u\n      [b]: /v "t"\n"Hello"\n\nOther.');
    const tree = editorTree(text);
    const defs = tree.children[0] as unknown as { type: string; value: string };
    expect(defs.type).toBe("html");
    defs.value = '[a]: /x\n      [b]: /v "t"';
    expect(savePmd(text, tree).text).toContain('[b]: /v "t"\n"Hello"\n\nOther.');
  });

  it("reads a table directive's definitions as the reader does, nested in other directives", () => {
    for (const n of [31, 32]) {
      const body = `${"::: note\n".repeat(n)}::: table\n| [t] |\n| --- |\n\n[t]: /t\n:::\n${":::\n".repeat(n)}`;
      const edited = [...treeRefs(editorTree(file(body)).children).keys()];
      expect(edited).toEqual([...parseBody(body).refs.keys()]);
      expect(edited).toEqual(n < 32 ? ["T"] : []);
    }
  });

  it("keeps a definition whose raw block gained a line of text", () => {
    const text = file("See [Docs].\n\n[docs]: /a");
    const tree = editorTree(text);
    const defs = tree.children[1] as unknown as { type: string; value: string };
    expect(defs.type).toBe("html");
    defs.value = "[docs]: /a\nMore text";
    const out = savePmd(text, tree).text;
    expect(out).toContain("See [Docs].");
    expect(out).toContain("[docs]: /a\n\nMore text");
    expect(loadPmd(out).issues).toEqual([]);
  });

  it("does not refuse for a removed definition's use in a table directive too deep to read", () => {
    for (const n of [31, 32]) {
      const table = "::: table\n| [x] |\n| --- |\n:::\n";
      const body = `${"::: note\n".repeat(n)}${table}${":::\n".repeat(n)}\n[x]: /x`;
      const text = file(body);
      const tree = editorTree(text);
      tree.children.splice(-1, 1);
      let err: unknown;
      try {
        savePmd(text, tree);
      } catch (e) {
        err = e;
      }
      expect(err instanceof PmdSaveError && err.removedDefinition).toBe(n < 32);
    }
  });

  it("reads an edited definitions block with CRLF line ends as written", () => {
    const text = file("See [Docs].\n\n[docs]: /a");
    const tree = editorTree(text);
    const defs = tree.children[1] as unknown as { value: string };
    defs.value = "[docs]: /a\r\n[g]: /b";
    const out = savePmd(text, tree).text;
    expect(out).toContain("See [Docs].\n\n[docs]: /a\n[g]: /b");
  });

  it("says a definition was removed when its edited block is written as text", () => {
    const text = file("See [Docs].\n\n[docs]: /a");
    const tree = editorTree(text);
    const defs = tree.children[1] as unknown as { value: string };
    defs.value = "[docs]: /a\n::: note";
    let err: unknown;
    try {
      savePmd(text, tree);
    } catch (e) {
      err = e;
    }
    expect((err as PmdSaveError).removedDefinition).toBe(true);
  });

  it("refuses for a removed definition's use in a raw table inside the deepest quote", () => {
    const q = "> ".repeat(32);
    const text = file(`${q}| [a] | x |\n${q}| --- | --- |\n${q}| y |\n\n[a]: /u`);
    const tree = editorTree(text);
    tree.children.splice(-1, 1);
    let err: unknown;
    try {
      savePmd(text, tree);
    } catch (e) {
      err = e;
    }
    expect((err as PmdSaveError).removedDefinition).toBe(true);
  });

  it("keeps a long image merged with a reference spelled as on no run of the disk", () => {
    const img = `![big](data:image/png;base64,${"A".repeat(5000)})`;
    const text = file(`${img}[s][] more\n\n[s]: /a`);
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    // The editor still holds the spelling from before a save wrote `[s][]`.
    p.children = [
      { type: "html", value: `${img}[s]` },
      { type: "text", value: " more, edited" },
    ];
    const saved = savePmd(text, tree);
    expect(saved.notices).not.toContainEqual({ kind: "marks-dropped" });
    expect(saved.text).toContain(`${img}[s] more, edited`);
    expect(loadPmd(saved.text).issues).toEqual([]);
  });

  it("refuses a save that removes a definition used only inside a directive or an image description", () => {
    for (const run of [":abbr[the [docs]]{title=x}", "![a [docs] b](x.png)"]) {
      const text = file(`Read ${run}.\n\n[docs]: /a`);
      const tree = editorTree(text);
      tree.children.splice(-1, 1);
      let err: unknown;
      try {
        savePmd(text, tree);
      } catch (e) {
        err = e;
      }
      expect((err as PmdSaveError).removedDefinition).toBe(true);
    }
  });

  it("writes a link by reference inside a new link as its text", () => {
    const text = file("See [docs] now.\n\n[docs]: /a");
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    const [see, ref, now] = p.children;
    p.children = [see, { type: "link", url: "https://b", children: [ref, now] }];
    const saved = savePmd(text, tree);
    expect(saved.text).toContain("See [\\[docs\\] now.](https://b)");
    expect(saved.notices).toContainEqual({ kind: "marks-dropped" });
  });

  it("writes merged links by reference inside a new link as their text, unrespelled", () => {
    // On disk two links; the editor merged them, so they split back as two.
    const text = file("See [s] [t] now.\n\n[s]: /s\n[t]: /t");
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    const ref = { type: "html" as const, value: "[s][t]" };
    const now = { type: "text" as const, value: " now." };
    p.children = [p.children[0], { type: "link", url: "https://b", children: [ref, now] }];
    const saved = savePmd(text, tree);
    expect(saved.text).toContain("See [\\[s\\]\\[t\\] now.](https://b)");
  });

  it("writes a link by reference under a mark inside a new link as its text", () => {
    const text = file("See [s] now.\n\n[s]: /s");
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    const [see, ref, now] = p.children;
    const strong = { type: "strong" as const, children: [ref] };
    p.children = [see, { type: "link", url: "https://b", children: [strong, now] }];
    const saved = savePmd(text, tree);
    expect(saved.text).toContain("See [**\\[s\\]** now.](https://b)");
  });

  it("saves byte for byte a definition after a tab inside a quote", () => {
    const text = file("> \t[a]: /u\n\nSee [a].");
    expect(savePmd(text, editorTree(text)).text).toBe(text);
    const tree = editorTree(text);
    const p = tree.children[1] as Paragraph;
    (p.children[2] as { value: string }).value = ", edited.";
    expect(savePmd(text, tree).text).toContain("> \t[a]: /u\n\nSee [a], edited.");
  });

  it("counts a definition as used inside an object directive's content, HTML or not", () => {
    for (const content of ["see [docs]", "see [docs] <b>"]) {
      expect(codes(`:field[${content}]\n\n[docs]: /a`)).not.toContain("3:unused-definition");
    }
  });

  it("escapes a setext heading's quoted line under definitions an edit rewrote", () => {
    const text = file('- [a]: /x "t"\n  "Quoted"\n  ===\n- next [a]');
    const tree = editorTree(text);
    const list = tree.children[0] as unknown as { children: { children: { value: string }[] }[] };
    list.children[0].children[0].value = "[a]: /y";
    const out = savePmd(text, tree).text;
    expect(out).toContain('- [a]: /y\n  \\"Quoted"\n  ===\n- next [a]');
  });

  it("counts the id of a directive inside a link by reference's text", () => {
    const { blocks } = parseBody("[see :abbr[X]{#a}][ref]\n\n[ref]: /u");
    expect(blocks[0]).toMatchObject({ ids: ["a"] });
  });

  it("escapes a `(` typed straight after a shortcut reference", () => {
    const text = file("See [s] here.\n\n[s]: /u");
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    (p.children[2] as { value: string }).value = "(note) here.";
    const out = savePmd(text, tree).text;
    expect(out).toContain("See [s]\\(note) here.");
  });

  it("writes a shortcut reference with a link straight after it in its collapsed form", () => {
    const refs = parseBody("[s]: /u").refs;
    const tree: Root = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "html", value: "[s]" },
            { type: "link", url: "/v", children: [{ type: "text", value: "x" }] },
          ],
        },
      ],
    };
    const normal = normalizeForPmd(tree, undefined, refs).root.children[0];
    expect(writeBlock(normal as Paragraph, newReport(refs))).toEqual(["[s][][x](/v)"]);
  });

  it("escapes a quoted line written straight under a definition", () => {
    const text = file("[s]: /u\nfirst [s]");
    const tree = editorTree(text);
    const p = tree.children[1] as Paragraph;
    // A title opened on the first line and closed on the second.
    p.children = [{ type: "text", value: '"quoted\nstill"\n' }, ...p.children.slice(1)];
    const out = savePmd(text, tree).text;
    expect(out).toContain('[s]: /u\n\\"quoted\nstill"\n[s]');
    expect(loadPmd(out).issues).toEqual([]);
  });

  it("leaves a line under a definition unescaped when it could not be a title", () => {
    const text = file('[a]: /u "t"\n"Quoted" text [a]');
    const tree = editorTree(text);
    const defs = tree.children[0] as unknown as { type: string; value: string };
    expect(defs.type).toBe("html");
    defs.value = "[a]: /v";
    const out = savePmd(text, tree).text;
    expect(out).toContain('[a]: /v\n"Quoted" text [a]');
    expect(loadPmd(out).issues).toEqual([]);
  });

  it("keeps a tight item tight when a rule follows its definitions", () => {
    const refs = parseBody("[a]: /u").refs;
    const item = (children: unknown[]) => ({ type: "listItem", spread: false, children });
    const list = {
      type: "list",
      ordered: false,
      spread: false,
      children: [
        item([{ type: "html", value: "[a]: /u" }, { type: "thematicBreak" }]),
        item([{ type: "paragraph", children: [{ type: "text", value: "next" }] }]),
      ],
    };
    const root = { type: "root", children: [list] } as unknown as Root;
    const normal = normalizeForPmd(root, undefined, refs).root;
    const lines = writeBlock(normal.children[0] as Paragraph, newReport(refs));
    expect(lines).toEqual(["- [a]: /u", "  ---", "- next"]);
    const back = parseBody(lines.join("\n")).blocks[0].node as unknown as List;
    expect(back.spread).toBe(false);
  });
  it("refuses a save whose written text would read as a new definition", () => {
    const text = file("x [a]:note[y]\n\nSee [a].\n\n[a]: /u");
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    expect(p.children[0]).toMatchObject({ type: "text", value: "x " });
    p.children = p.children.slice(1);
    let out: string | undefined;
    try {
      out = savePmd(text, tree).text;
    } catch (e) {
      expect(e).toBeInstanceOf(PmdSaveError);
    }
    // Saved or refused, "See [a]" never comes to point anywhere but /u.
    if (out !== undefined)
      expect(parseBody(out.split("%PMD:body\n")[1]).refs.get("A")?.url).toBe("/u");
  });

  it("keeps a comment on the paragraph under a definition when blocks above are added", () => {
    const text = file("[a]: /u\nAlpha beta [a].\n\nOther.").replace(
      "%PMD:end",
      '%PMD:comments\n::: comment {at=1 by=x date=2026-01-01 quote="beta"}\nhi\n:::\n%PMD:end',
    );
    const tree = editorTree(text);
    tree.children.unshift({ type: "paragraph", children: [{ type: "text", value: "New top." }] });
    const last = tree.children[tree.children.length - 1] as Paragraph;
    (last.children[0] as { value: string }).value = "Other edited.";
    const out = savePmd(text, tree).text;
    expect(out).toContain("New top.\n\n[a]: /u\nAlpha beta [a].");
    expect(out).toContain("::: comment {at=4 ");
  });
  it("keeps as written a comment named on a definitions line while it still names the block", () => {
    const text = file("[a]: /u\nPara one [a].\n\nOther.").replace(
      "%PMD:end",
      '%PMD:comments\n::: comment {at=1 by=x date=2026-01-01 quote="one"}\nhi\n:::\n%PMD:end',
    );
    const tree = editorTree(text);
    const last = tree.children[tree.children.length - 1] as Paragraph;
    (last.children[0] as { value: string }).value = "Other edited.";
    const out = savePmd(text, tree).text;
    expect(out).toContain("Other edited.");
    expect(out).toContain("::: comment {at=1 ");
  });

  it("gives back a typed definition once, however often it was typed", () => {
    const text = file("See [Docs].\n\n[docs]: /a\n\nOther.");
    const tree = editorTree(text);
    const typed = () =>
      ({ type: "paragraph", children: [{ type: "text", value: "[docs]: /a" }] }) as Paragraph;
    tree.children.splice(1, 1, typed(), typed());
    const out = savePmd(text, tree).text;
    expect(out).toContain("See [Docs].\n\n[docs]: /a\n\n\\[docs\\]: /a");
  });

  it("leaves a kept paragraph alone under rewritten definitions whose last has a title", () => {
    const text = file('[a]: /u "t"\n(see)\n\nOther.');
    const tree = editorTree(text);
    (tree.children[0] as unknown as { value: string }).value = '[a]: /v "t"';
    const out = savePmd(text, tree).text;
    expect(out).toContain('[a]: /v "t"\n(see)\n\nOther.');
  });

  it("saves a new definition whose name an untouched paragraph holds as text", () => {
    const text = file("See [1] here.\n\n__Other__.");
    const tree = editorTree(text);
    tree.children.push({ type: "html", value: "[1]: https://x" } as never);
    const out = savePmd(text, tree).text;
    expect(out).toContain("See \\[1\\] here.\n\n__Other__.\n\n[1]: https://x");
  });

  it("guards a kept paragraph a deletion leaves straight under kept definitions in a tight item", () => {
    const text = file('- [a]: /x\n  # H\n  "quoted"\n- b');
    const tree = editorTree(text);
    const item = (tree.children[0] as { children: { children: unknown[] }[] }).children[0];
    item.children.splice(1, 1);
    const out = savePmd(text, tree).text;
    expect(out).toContain('- [a]: /x\n  \\"quoted"\n- b');
  });

  it("reads no definition from a raw block the reader kept unread, too deep", () => {
    const deep = `${"> ".repeat(40)}[a]: /x`;
    const text = file(`${deep}\n\nSee [a].\n\nOther.`);
    const tree = editorTree(text);
    const last = tree.children[tree.children.length - 1] as Paragraph;
    (last.children[0] as { value: string }).value = "Other edited.";
    const out = savePmd(text, tree).text;
    expect(out).toContain("\n\nSee [a].\n\nOther edited.");
  });

  it("splits long merged runs by reference by their references alone, losing nothing", () => {
    // Merged, `[s][t]` reads as one link to /t, which the disk has no run of.
    const para = Array(150).fill("[s] [t]").join(" ");
    const text = file(`${Array(6).fill(para).join("\n\n")}\n\n[s]: /s\n[t]: /t`);
    const tree = editorTree(text);
    for (const c of tree.children) {
      if (c.type !== "paragraph") continue;
      c.children = c.children.filter((n) => !(n.type === "text" && n.value === " "));
    }
    const merged = roundTrip(tree);
    // Asserted by what is written, not by time (a coverage run is slow).
    const saved = savePmd(text, merged);
    // Too long to split whole, each splits at its references, at their cost.
    expect(saved.notices).not.toContainEqual({ kind: "marks-dropped" });
    expect(saved.text.split(`${Array(150).fill("[s][][t]").join("[]")}\n`)).toHaveLength(7);
  });

  it("reads no definition from a table directive kept unread, too deep", () => {
    const q = "> ".repeat(32);
    const deep = `${q}::: table\n${q}[foo]: /x\n${q}:::`;
    const text = file(`${deep}\n\nSee [foo].\n\nOther.`);
    const tree = editorTree(text);
    const last = tree.children[tree.children.length - 1] as Paragraph;
    (last.children[0] as { value: string }).value = "Other edited.";
    const out = savePmd(text, tree).text;
    expect(out).toContain("\n\nSee [foo].\n\nOther edited.");
  });

  it("keeps a short edited link beside long merged runs", () => {
    const para = Array(150).fill("[s] [t]").join(" ");
    const text = file(`${Array(6).fill(para).join("\n\n")}\n\nSee [old][s].\n\n[s]: /s\n[t]: /t`);
    const tree = editorTree(text);
    for (const c of tree.children) {
      if (c.type !== "paragraph") continue;
      c.children = c.children.filter((n) => !(n.type === "text" && n.value === " "));
      for (const n of c.children)
        if (n.type === "html") n.value = n.value.replace("[old]", "[new]");
    }
    const saved = savePmd(text, roundTrip(tree));
    expect(saved.notices).not.toContainEqual({ kind: "marks-dropped" });
    expect(saved.text).toContain("See [new][s].");
  });

  it("splits two touching references the editor merged, so each keeps its target", () => {
    const text = file("See [s] [t] now.\n\n[s]: /s\n[t]: /t");
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    p.children = p.children.filter((c) => !(c.type === "text" && c.value === " "));
    const merged = roundTrip(tree);
    expect((merged.children[0] as Paragraph).children[1]).toEqual({
      type: "html",
      value: "[s][t]",
    });
    const out = savePmd(text, merged).text;
    expect(out).toContain("See [s][][t] now.");
    expect(loadPmd(out).issues).toEqual([]);
  });

  it("escapes a `(` typed straight after an image by reference", () => {
    const text = file("See ![s] here.\n\n[s]: /img");
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    (p.children[2] as { value: string }).value = "(note) here.";
    expect(savePmd(text, tree).text).toContain("See ![s]\\(note) here.");
  });

  it("escapes a quoted line written under a definition inside a list item", () => {
    const refs = parseBody("[s]: /u").refs;
    const list = {
      type: "list",
      ordered: false,
      spread: false,
      children: [
        {
          type: "listItem",
          spread: false,
          children: [
            { type: "html", value: "[s]: /u" },
            {
              type: "paragraph",
              children: [{ type: "text", value: '"quoted"' }],
            },
          ],
        },
      ],
    } as unknown as Paragraph;
    const lines = writeBlock(list, newReport(refs));
    expect(lines).toEqual(["- [s]: /u", '  \\"quoted"']);
    expect(parseBody(lines.join("\n")).refs.get("S")).toEqual({ url: "/u", title: null });
  });

  it("saves a file whose too-deep directive holds a definition-shaped line", () => {
    const open = Array.from({ length: 34 }, () => "::: note").join("\n");
    const close = Array.from({ length: 34 }, () => ":::").join("\n");
    const text = file(`${open}\n[a]: /u\n${close}\n\nText.`);
    const tree = editorTree(text);
    const last = tree.children[tree.children.length - 1] as Paragraph;
    (last.children[0] as { value: string }).value = "Text more.";
    expect(savePmd(text, tree).text).toContain("\n\nText more.\n");
  });

  it("gives definitions' lines to the paragraph under them only, not to a heading or closer", () => {
    expect(indexBody("[a]: /u\nAlpha.").starts.get(1)?.start).toBe(2);
    expect(indexBody("[a]: /u\n# Heading").starts.get(1)).toBeUndefined();
    expect(indexBody("[a]: /u\n# Heading").starts.get(2)?.kind).toBe("heading");
  });
  it("holds no block a comment can be on in definitions that make a paragraph alone", () => {
    const ix = indexBody("[a]: /x\n\nText");
    expect(ix.starts.get(1)).toBeUndefined();
    expect(ix.owners.get(1)).toBeUndefined();
    expect(ix.starts.get(3)?.kind).toBe("paragraph");
  });
  it("keeps merged references on a second save, from an editor not reloaded after the first", () => {
    const text = file("See [s] [t] now.\n\n[s]: /s\n[t]: /t");
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    p.children = p.children.filter((c) => !(c.type === "text" && c.value === " "));
    const merged = roundTrip(tree);
    const first = savePmd(text, merged).text;
    const last = (merged.children[0] as Paragraph).children[2] as { value: string };
    last.value = " now, again.";
    const second = savePmd(first, merged).text;
    expect(second).toContain("See [s][][t] now, again.");
    expect(loadPmd(second).issues).toEqual([]);
  });

  it("splits merged references that do not read as references alone", () => {
    const text = file("See [s] [t][] now.\n\n[s]: /s\n[t]: /t");
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    p.children = p.children.filter((c) => !(c.type === "text" && c.value === " "));
    const merged = roundTrip(tree);
    expect((merged.children[0] as Paragraph).children[1]).toEqual({
      type: "html",
      value: "[s][t][]",
    });
    const out = savePmd(text, merged).text;
    expect(out).toContain("See [s][][t][] now.");
    expect(loadPmd(out).issues).toEqual([]);
  });
  it("keeps a reference edited to read as no run of the disk, while it still reads as one", () => {
    const text = file("See [s] here.\n\n[s]: /s\n[u]: /u");
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    p.children[1] = { type: "html", value: "[s][u]" };
    const saved = savePmd(text, tree);
    expect(saved.text).toContain("See [s][u] here.");
    expect(saved.notices).not.toContainEqual({ kind: "marks-dropped" });
  });

  it("keeps a link by reference whose text or image description was edited", () => {
    const text = file(
      "Read [the specs][s] and ![old][logo].\n\n[s]: https://e.org/s\n[logo]: /l.png",
    );
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    for (const c of p.children) {
      if (c.type !== "html") continue;
      c.value = c.value.replace("the specs", "the spec").replace("![old]", "![new]");
    }
    const out = savePmd(text, tree).text;
    expect(out).toContain("Read [the spec][s] and ![new][logo].");
    expect(loadPmd(out).issues).toEqual([]);
  });

  it("escapes a `(` typed after a merged run that ends in a shortcut reference", () => {
    const text = file("See [s][][t] now.\n\n[s]: /s\n[t]: /t");
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    expect(p.children[1]).toEqual({ type: "html", value: "[s][][t]" });
    (p.children[2] as { value: string }).value = "(1) now.";
    const out = savePmd(text, tree).text;
    expect(out).toContain("See [s][][t]\\(1) now.");
    expect(loadPmd(out).issues).toEqual([]);
  });

  it("collapses a merged run's last shortcut reference before a link", () => {
    const text = file("See [s][][t] now.\n\n[s]: /s\n[t]: /t");
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    p.children[2] = { type: "link", url: "/v", children: [{ type: "text", value: "x" }] };
    const out = savePmd(text, tree).text;
    expect(out).toContain("See [s][][t][][x](/v)");
    expect(loadPmd(out).issues).toEqual([]);
  });

  it("keeps a paragraph starting with a shortcut reference and a directive from reading as a definition", () => {
    const text = file("[s] :name[x]\n\n[s]: /s");
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    p.children = p.children.filter((c) => !(c.type === "text" && c.value === " "));
    const out = savePmd(text, roundTrip(tree)).text;
    expect(out).toContain("%PMD:body\n[s][]:name[x]\n");
    expect(loadPmd(out).issues).toEqual([]);
  });

  it("moves a comment named on a definitions line to its paragraph's line when lines above change", () => {
    const text = file("Intro.\n\n[a]: /u\n[b]: /v\nPara [a].").replace(
      "%PMD:end",
      '%PMD:comments\n::: comment {at=3 by=x date=2026-01-01 quote="Para"}\nhi\n:::\n%PMD:end',
    );
    const tree = editorTree(text);
    (tree.children[0] as Paragraph).children = [{ type: "text", value: "Intro\nmore." }];
    tree.children[1] = { type: "html", value: "[a]: /u" };
    const out = savePmd(text, tree).text;
    expect(out).toContain("Intro\nmore.\n\n[a]: /u\nPara [a].");
    expect(out).toContain("::: comment {at=5 ");
  });

  it("writes a blank line between definitions and a list that cannot interrupt a paragraph", () => {
    const refs = parseBody("[s]: /u").refs;
    const item = {
      type: "listItem",
      spread: false,
      children: [
        { type: "html", value: "[s]: /u" },
        {
          type: "list",
          ordered: true,
          start: 2,
          spread: false,
          children: [
            {
              type: "listItem",
              spread: false,
              children: [{ type: "paragraph", children: [{ type: "text", value: "x" }] }],
            },
          ],
        },
      ],
    };
    const list = {
      type: "list",
      ordered: false,
      spread: false,
      children: [item],
    } as unknown as Paragraph;
    expect(writeBlock(list, newReport(refs))).toEqual(["- [s]: /u", "", "  2. x"]);
  });

  it("splits a long merged run of references in few parses", () => {
    const names = Array.from({ length: 60 }, (_, k) => `n${k}`);
    const body = `${names.map((n) => `[${n}]`).join(" ")} end.\n\n${names.map((n) => `[${n}]: /${n}`).join("\n")}`;
    const text = file(body);
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    p.children = p.children.filter((c) => !(c.type === "text" && c.value === " "));
    const merged = roundTrip(tree);
    const started = performance.now();
    const out = savePmd(text, merged).text;
    expect(performance.now() - started).toBeLessThan(4000);
    expect(out).toContain(`${names.map((n) => `[${n}]`).join("[]")} end.`);
  });
  it("saves byte for byte a paragraph starting with a shortcut reference and a directive", () => {
    const text = file("[s]:name[x] here.\n\n[s]: /s\n\nOther.");
    expect(savePmd(text, editorTree(text)).text).toBe(text);
    const tree = editorTree(text);
    (tree.children[2] as Paragraph).children = [{ type: "text", value: "Other edited." }];
    expect(savePmd(text, tree).text).toContain("[s]:name[x] here.\n\n[s]: /s\n\nOther edited.");
  });
  it("splits two merged references whose names share a target", () => {
    const text = file("See [docs] [guide] now.\n\n[docs]: /x\n[guide]: /x");
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    p.children = p.children.filter((c) => !(c.type === "text" && c.value === " "));
    const out = savePmd(text, roundTrip(tree)).text;
    expect(out).toContain("See [docs][][guide] now.");
    expect(loadPmd(out).issues).toEqual([]);
  });

  it("applies both rewrites to a first run that starts as a definition and ends before a link", () => {
    const refs = parseBody("[s]: /s\n[t]: /t").refs;
    const tree: Root = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "html", value: "[s]:name[x][t]" },
            { type: "link", url: "/v", children: [{ type: "text", value: "y" }] },
          ],
        },
      ],
    };
    const p = normalizeForPmd(tree, undefined, refs).root.children[0] as Paragraph;
    expect(p.children[0]).toEqual({ type: "html", value: "[s][]:name[x][t][]" });
  });

  it("leaves a first run alone when a mark after it ends any definition it could start", () => {
    const refs = parseBody("[s]: /s").refs;
    const tree = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "html", value: "[s]:abbr[X]" },
            { type: "text", value: " " },
            { type: "emphasis", children: [{ type: "text", value: "a" }] },
          ],
        },
      ],
    } as unknown as Root;
    const p = normalizeForPmd(tree, undefined, refs).root.children[0] as Paragraph;
    expect(p.children[0]).toEqual({ type: "html", value: "[s]:abbr[X]" });
  });

  it("splits a long image's merged references when they read as no run of the disk", () => {
    const img = `![big](data:image/png;base64,${"A".repeat(2000)})`;
    const text = file(`${img}[s] [t] more\n\n[s]: /s\n[t]: /t`);
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    p.children = [
      { type: "html", value: `${img}[s][t]` },
      { type: "text", value: " more" },
    ];
    const saved = savePmd(text, tree);
    expect(saved.notices).not.toContainEqual({ kind: "marks-dropped" });
    expect(saved.text).toContain(`${img}[s][][t] more`);
  });

  it("refuses a save that edits a link's text and removes its definition", () => {
    const text = file("See [the docs][d] now.\n\n[d]: /a");
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    const run = p.children.find((n) => n.type === "html") as { value: string };
    run.value = "[the doc][d]";
    tree.children.splice(1, 1);
    let err: unknown;
    try {
      savePmd(text, tree);
    } catch (e) {
      err = e;
    }
    expect((err as PmdSaveError).removedDefinition).toBe(true);
  });

  it("keeps a definition an older session holds as text", () => {
    const text = file("See [Docs].\n\n[docs]: /a\n\nOther.");
    const tree = editorTree(text);
    tree.children[1] = { type: "paragraph", children: [{ type: "text", value: "[docs]: /a" }] };
    (tree.children[2] as Paragraph).children = [{ type: "text", value: "Other, edited." }];
    const out = savePmd(text, tree).text;
    expect(out).toContain("See [Docs].\n\n[docs]: /a\n\nOther, edited.");
  });

  it("takes a definition typed back as it was, and not one typed to a new target", () => {
    const text = file("See [Docs].\n\n[docs]: /a");
    const typed = (value: string) => {
      const tree = editorTree(text);
      tree.children[1] = { type: "paragraph", children: [{ type: "text", value }] };
      return tree;
    };
    expect(savePmd(text, typed("[docs]: /a")).text).toBe(text);
    let err: unknown;
    try {
      savePmd(text, typed("[docs]: /b"));
    } catch (e) {
      err = e;
    }
    expect((err as PmdSaveError).removedDefinition).toBe(true);
  });

  it("keeps the links of a session that held references as text (before links by reference)", () => {
    const text = file("# About [docs]\n\nSee [docs].\n\n[docs]: /a\nRead it.\n\nOther.");
    const t = (value: string) => [{ type: "text", value }] as PhrasingContent[];
    const tree: Root = {
      type: "root",
      children: [
        { type: "heading", depth: 1, children: t("About [docs]") },
        { type: "paragraph", children: t("See [docs].") },
        { type: "paragraph", children: t("[docs]: /a\nRead it.") },
        { type: "paragraph", children: t("Other, edited.") },
      ],
    };
    const out = savePmd(text, tree).text;
    expect(out).toContain(
      "# About [docs]\n\nSee [docs].\n\n[docs]: /a\nRead it.\n\nOther, edited.",
    );
    expect(out).not.toContain("\\[");
  });

  it("leaves as text a paragraph the disk shows as text, though it reads as a disk definition", () => {
    const text = file(
      "Write it like this:\n\n\\[docs\\]: /a\n\nSee [docs].\n\n[docs]: /a\n\nOther.",
    );
    const tree = editorTree(text);
    const last = tree.children[tree.children.length - 1] as Paragraph;
    last.children = [{ type: "text", value: "Other, edited." }];
    const out = savePmd(text, tree).text;
    expect(out).toContain("Write it like this:\n\n\\[docs\\]: /a\n\nSee [docs].");
    expect(out).toContain("[docs]: /a\n\nOther, edited.");
  });

  it("does not make a typed definition of a name the tree still defines", () => {
    const text = file("See [docs].\n\n[docs]: /a\n\nOther.");
    const tree = editorTree(text);
    tree.children[2] = { type: "paragraph", children: [{ type: "text", value: "[docs]: /a" }] };
    const out = savePmd(text, tree).text;
    expect(out).toContain("See [docs].\n\n[docs]: /a\n\n\\[docs\\]: /a");
  });

  it("escapes a `:` after a shortcut reference only where a definition could start", () => {
    const refs = parseBody("[RFC]: /r").refs;
    const para = (children: PhrasingContent[]) => ({ type: "paragraph", children }) as Paragraph;
    const mid = para([
      { type: "text", value: "see " },
      { type: "html", value: "[RFC]" },
      { type: "text", value: ": it says" },
    ]);
    expect(writeBlock(mid, newReport(refs))).toEqual(["see [RFC]: it says"]);
    const start = para([
      { type: "html", value: "[RFC]" },
      { type: "text", value: ": it says" },
    ]);
    expect(writeBlock(start, newReport(refs))).toEqual(["[RFC]\\: it says"]);
    const heading = {
      type: "heading",
      depth: 1,
      children: [
        { type: "html", value: "[RFC]" },
        { type: "text", value: ": it says" },
      ],
    } as unknown as Paragraph;
    expect(writeBlock(heading, newReport(refs))).toEqual(["# [RFC]: it says"]);
    const inMark = para([
      { type: "emphasis", children: start.children } as unknown as PhrasingContent,
    ]);
    expect(writeBlock(inMark, newReport(refs))).toEqual(["*[RFC]: it says*"]);
  });

  it("breaks a leading label where the paragraph starts once its edge space is trimmed", () => {
    const text = file("Para [s] :d[x].\n\n[s]: /s");
    const tree = editorTree(text);
    (tree.children[0] as Paragraph).children = [
      { type: "text", value: " " },
      { type: "html", value: "[s]" },
      { type: "html", value: ":d[x]" },
    ];
    const out = savePmd(text, tree).text;
    expect(out).toContain("[s][]:d[x]");
    expect(loadPmd(out).issues).toEqual([]);
  });

  it("breaks a leading label only where the paragraph starts, not inside a mark", () => {
    const refs = parseBody("[s]: /s").refs;
    const tree: Root = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "text", value: "foo " },
            {
              type: "emphasis",
              children: [
                { type: "html", value: "[s]" },
                { type: "html", value: ":mark[x]" },
              ],
            },
          ],
        },
      ],
    };
    const p = normalizeForPmd(tree, undefined, refs).root.children[0] as Paragraph;
    expect((p.children[1] as { children: unknown[] }).children[0]).toEqual({
      type: "html",
      value: "[s]",
    });
  });

  it("writes as text a directive run that text was typed against, even ending in a shortcut", () => {
    const refs = parseBody("[s]: /s").refs;
    const tree: Root = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "text", value: "abc" },
            { type: "html", value: ":mark[x][s]" },
            { type: "link", url: "/v", children: [{ type: "text", value: "y" }] },
          ],
        },
      ],
    };
    const normal = normalizeForPmd(tree, undefined, refs);
    const p = normal.root.children[0] as Paragraph;
    expect(p.children[0]).toEqual({ type: "text", value: "abc:mark[x][s]" });
    expect(normal.report.droppedMarks).toBe(true);
  });

  it("splits a long merged run at its references, quickly", () => {
    const n = 650;
    const text = file(`${Array(n).fill("[s] [t]").join(" ")} end.\n\n[s]: /s\n[t]: /t`);
    const tree = editorTree(text);
    const p = tree.children[0] as Paragraph;
    p.children = p.children.filter((c) => !(c.type === "text" && c.value === " "));
    const merged = roundTrip(tree);
    const started = performance.now();
    const saved = savePmd(text, merged);
    expect(performance.now() - started).toBeLessThan(4000);
    expect(saved.notices).not.toContainEqual({ kind: "marks-dropped" });
    expect(saved.text).toContain(`${Array(650).fill("[s][][t]").join("[]")} end.`);
  });
});
