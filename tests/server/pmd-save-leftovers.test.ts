/**
 * What an edit leaves behind that would make the file not valid: a box's
 * closing line whose opening line was deleted (`stray-closers.ts`), and the
 * answer to a form field that is gone (`form-answers.ts`). In 1.6.0 either
 * one saved with no word and left the file with no pages.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Root, RootContent } from "mdast";
import { beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { bodyText, parseContainer } from "../../src/server/file-io/pmd/container.js";
import { loadPmd, savePmd } from "../../src/server/file-io/pmd/file.js";
import { PmdLayout, prepareForLayout } from "../../src/server/file-io/pmd/layout-engine.js";

const root = path.resolve(import.meta.dirname, "../..");
const sample = (name: string) => readFileSync(path.join(root, "tests/fixtures/pmd", name), "utf8");

let engine: WebAssembly.Module;
beforeAll(async () => {
  engine = await WebAssembly.compile(readFileSync(path.join(root, "vendor/pmd-web/pmd.wasm")));
});

/** The first problem that leaves the file with no pages, or null when it has some. */
function stops(text: string): string | null {
  const prepared = prepareForLayout(text);
  if (!prepared.ok) throw new Error("not a .pmd");
  const { pages, problems } = new PmdLayout(engine, prepared.text).info;
  return pages > 0 ? null : (problems.find((p) => !p.warning)?.code ?? "no pages");
}

function editorTree(text: string): Root {
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(text).tree);
  return yDocToMdast(doc);
}

function file(body: string, form = ""): string {
  const section = form === "" ? "" : `%PMD:form\n${form}\n`;
  return `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n${section}%PMD:end\n`;
}

function sections(text: string) {
  const r = parseContainer(text);
  if (!r.ok) throw new Error("not a container");
  return {
    body: bodyText(r.container),
    form: r.container.sections.find((s) => s.name === "form")?.lines,
  };
}

const isRaw = (value: string) => (n: RootContent) => n.type === "html" && n.value === value;
const kinds = (s: { notices: { kind: string }[] }) => s.notices.map((n) => n.kind);
const para = (value: string): RootContent => ({
  type: "paragraph",
  children: [{ type: "text", value }],
});

describe("a box whose opening line was deleted", () => {
  it("loses its closing line too, and says so", () => {
    const text = file("Before.\n\n::: note\nInside.\n:::\n\nAfter.");
    const tree = editorTree(text);
    tree.children = tree.children.filter((n) => !isRaw("::: note")(n));
    const saved = savePmd(text, tree);
    expect(sections(saved.text).body.split("\n").filter(Boolean)).toEqual([
      "Before.",
      "Inside.",
      "After.",
    ]);
    expect(saved.notices).toEqual([{ kind: "directive-unwrapped", count: 1 }]);
  });

  it("saves the same bytes again, with nothing to say, while the editor still shows it", () => {
    const text = file("Before.\n\n::: note\nInside.\n:::\n\nAfter.");
    const tree = editorTree(text);
    tree.children = tree.children.filter((n) => !isRaw("::: note")(n));
    const first = savePmd(text, tree);
    const again = savePmd(first.text, tree);
    expect(again).toMatchObject({ changed: false, text: first.text, notices: [] });
  });

  it("adds no blank lines over many saves", () => {
    let text = file("Before.\n\n> ::: tip\n> q\n> :::\n\n::: note\nInside.\n:::\n\nAfter.");
    const tree = editorTree(text);
    tree.children = tree.children.filter((n) => !isRaw("::: note")(n));
    text = savePmd(text, tree).text;
    const lines = text.split("\n").length;
    for (let k = 0; k < 4; k++) {
      tree.children[tree.children.length - 1] = para(`After ${k}.`);
      const saved = savePmd(text, tree);
      expect(saved.changed).toBe(true);
      expect(kinds(saved)).toEqual([]);
      text = saved.text;
    }
    expect(text.split("\n")).toHaveLength(lines);
  });

  it("does the same inside a quote and a list item", () => {
    for (const body of ["> ::: note\n> a\n> :::\n\nB", "- ::: note\n  a\n  :::\n\nB"]) {
      const text = file(body);
      const tree = editorTree(text);
      const top = tree.children[0] as { type: string; children: RootContent[] };
      const holder = (top.type === "list" ? top.children[0] : top) as { children: RootContent[] };
      holder.children = holder.children.filter((n) => !isRaw("::: note")(n));
      const saved = savePmd(text, tree);
      expect(sections(saved.text).body).not.toContain(":::");
      expect(kinds(saved)).toEqual(["directive-unwrapped"]);
    }
  });

  it("still saves when the opener went with everything the quote held", () => {
    const text = file("> ::: note\n> a\n> :::\n\nB");
    const tree = editorTree(text);
    const quote = tree.children[0] as { children: RootContent[] };
    quote.children = quote.children.filter(isRaw(":::"));
    expect(() => savePmd(text, tree)).not.toThrow();
  });

  it("keeps text in its own box when a second save meets the leftover line", () => {
    const text = file("::: b0\n::: b1\n::: b2\npara3\n:::\n\npara4\n:::\npara5\n:::\npara6\n\nend");
    const tree = editorTree(text);
    tree.children = tree.children.filter((n) => !isRaw("::: b2")(n));
    const first = savePmd(text, tree);
    tree.children[tree.children.length - 1] = para("the end");
    const again = sections(savePmd(first.text, tree).text).body.split("\n").filter(Boolean);
    expect(again).toEqual([
      "::: b0",
      "::: b1",
      "para3",
      "para4",
      ":::",
      "para5",
      ":::",
      "para6",
      "the end",
    ]);
  });

  it("keeps a list in its box when, without the line between them, two lists read as one", () => {
    const text = file("::: outer\n::: inner\n- a\n:::\n- b\n:::\nEnd.");
    const tree = editorTree(text);
    tree.children = tree.children.filter((n) => !isRaw("::: inner")(n));
    const first = savePmd(text, tree);
    tree.children[tree.children.length - 1] = para("Changed.");
    const lines = sections(savePmd(first.text, tree).text).body.split("\n").filter(Boolean);
    expect(lines.at(0)).toBe("::: outer");
    expect(lines.at(-2)).toBe(":::");
    expect(lines.filter((l) => l === ":::")).toHaveLength(1);
  });

  it("saves in good time with very many leftover lines", () => {
    const boxes = (n: number, name: string) =>
      Array.from({ length: n }, (_, k) => `::: ${name}\n${name}${k}\n:::\n`).join("\n");
    const text = file(`${boxes(600, "stay")}\n${boxes(600, "go")}\nEnd.`);
    const tree = editorTree(text);
    tree.children = tree.children.filter((n) => !isRaw("::: go")(n));
    const first = savePmd(text, tree);
    tree.children[tree.children.length - 1] = para("Changed.");
    const started = performance.now();
    const saved = savePmd(first.text, tree);
    // 22 s before the work was bounded; a second or two on a slow machine.
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(kinds(saved)).not.toContain("stray-closer");
  });

  it("does so for two boxes at once, inside one that stays", () => {
    const text = file(
      "::: a\n::: b\nOne.\n:::\n\nTwo.\n\n::: c\nThree.\n:::\n\nFour.\n:::\n\nEnd.",
    );
    const tree = editorTree(text);
    tree.children = tree.children.filter((n) => !isRaw("::: b")(n) && !isRaw("::: c")(n));
    const saved = savePmd(text, tree);
    expect(sections(saved.text).body.split("\n").filter(Boolean)).toEqual([
      "::: a",
      "One.",
      "Two.",
      "Three.",
      "Four.",
      ":::",
      "End.",
    ]);
  });

  it("keeps a comment on the paragraph it was on", () => {
    const text = file("Before.\n\n::: note\nInside.\n:::\n\nAfter.").replace(
      "%PMD:end",
      "%PMD:comments\n::: comment {#c at=7 quote=After by=Sam date=2026-12-01}\nWhy?\n:::\n%PMD:end",
    );
    const tree = editorTree(text);
    tree.children = tree.children.filter((n) => !isRaw("::: note")(n));
    const saved = savePmd(text, tree);
    expect(saved.text).toMatch(/::: comment \{#c at=5 quote=After /);
    expect(kinds(saved)).not.toContain("comments-dropped");
  });

  it("leaves a closing line the file already had with nothing to close", () => {
    const text = file("One.\n\n:::\n\nTwo.\n\n::: note\na\n:::\n\nThree.");
    const tree = editorTree(text);
    tree.children[tree.children.length - 1] = para("Changed.");
    const saved = savePmd(text, tree);
    expect(sections(saved.text).body).toBe("One.\n\n:::\n\nTwo.\n\n::: note\na\n:::\n\nChanged.");
    expect(kinds(saved)).toEqual([]);
  });
});

describe("the answer to a form field that was deleted", () => {
  const text = file("Name: :field{name=who}\n\n:check{name=ok} Fine\n\nEnd.", "who: Ann\nok: yes");

  function without(from: string, at: number) {
    const tree = editorTree(from);
    tree.children.splice(at, 1);
    return tree;
  }

  it("goes with it, and the other answers stay", () => {
    const saved = savePmd(text, without(text, 0));
    expect(sections(saved.text).form).toEqual(["ok: yes"]);
    expect(saved.answers.removed).toEqual([["who", "Ann"]]);
    expect(saved.notices).toEqual([{ kind: "answers-removed", count: 1 }]);
  });

  it("comes back when the field does", () => {
    const first = savePmd(text, without(text, 0));
    const undone = savePmd(first.text, editorTree(text), undefined, first.answers.removed);
    expect(sections(undone.text).form).toEqual(["ok: yes", "who: Ann"]);
    expect(undone.answers.restored).toEqual([["who", "Ann"]]);
  });

  it("never takes the place of an answer the file has, or goes to a field it doesn't fit", () => {
    const tree = editorTree(text);
    tree.children[2] = para("Changed.");
    const kept: [string, string][] = [
      ["who", "Old"],
      ["gone", "x"],
    ];
    const saved = savePmd(text, tree, undefined, kept);
    expect(sections(saved.text).form).toEqual(["who: Ann", "ok: yes"]);
    const check = savePmd(
      file(":check{name=who} a\n\nEnd."),
      { type: "root", children: [editorTree(file(":check{name=who} a")).children[0]] },
      undefined,
      [["who", "Ann"]],
    );
    expect(check.answers.restored).toEqual([]);
  });

  it("is not put back for a field typed as text or in a code span, which is none", () => {
    const kept: [string, string][] = [["who", "Ann"]];
    const typed = (node: RootContent) =>
      savePmd(file("End."), { type: "root", children: [node, para("End.")] }, undefined, kept);
    const code: RootContent = {
      type: "paragraph",
      children: [{ type: "inlineCode", value: ":field{name=who}" }],
    };
    for (const saved of [typed(para("Name: :field{name=who}")), typed(code)]) {
      expect(sections(saved.text).body).toContain(":field{name=who}");
      expect(sections(saved.text).form).toBeUndefined();
      expect(saved.answers.restored).toEqual([]);
    }
  });

  it("comes back with a field inside a mark", () => {
    const marked = file("A :mark[b :field{name=who} c] d.\n\nEnd.", "who: Ann");
    const gone = savePmd(marked, without(marked, 0));
    expect(gone.answers.removed).toEqual([["who", "Ann"]]);
    const back = savePmd(gone.text, editorTree(marked), undefined, gone.answers.removed);
    expect(sections(back.text).form).toEqual(["who: Ann"]);
  });

  it("stays when the field is given a label, which the format doesn't take", () => {
    const labelled = editorTree(
      file(":field[Full name]{name=who}\n\n:check{name=ok} Fine\n\nEnd."),
    );
    const saved = savePmd(text, labelled);
    expect(sections(saved.text).body).toContain(":field[Full name]{name=who}");
    expect(sections(saved.text).form).toEqual(["who: Ann", "ok: yes"]);
  });

  it("is not put back for a field with a label, which would leave no pages", () => {
    const labelled = file("A :field[Name]{name=who} b.\n\nEnd.");
    const saved = savePmd(labelled, editorTree(labelled), undefined, [["who", "Ann"]]);
    expect(saved.answers.restored).toEqual([]);
    expect(sections(saved.text).form).toBeUndefined();
  });

  it("comes back with a table that is kept raw", () => {
    const table = file(
      "| Q | A |\n|:--|:--|\n| Name | :field{name=who} | {.tot}\n\nEnd.",
      "who: Ann",
    );
    const gone = savePmd(table, without(table, 0));
    expect(gone.answers.removed).toEqual([["who", "Ann"]]);
    const back = savePmd(gone.text, editorTree(table), undefined, gone.answers.removed);
    expect(sections(back.text).form).toEqual(["who: Ann"]);
  });

  it("goes when only its option of a group was deleted", () => {
    const choices = file(
      ":choice{name=size value=s} small\n\n:choice{name=size value=l} large\n\nEnd.",
      "size: l",
    );
    expect(savePmd(choices, without(choices, 1)).answers.removed).toEqual([["size", "l"]]);
    expect(savePmd(choices, without(choices, 0)).answers.removed).toEqual([]);
  });

  it("stays while a table the editor can't take apart holds the field", () => {
    const table = file(
      "| Q | A |\n|:--|:--|\n| Name | :field{name=who} | {.tot}\n\n::: table {#t}\n| Q | A |\n|:--|:--|\n| Age | :field{name=age} | {.tot}\n:::\n\nEnd.",
      "who: Ann\nage: 4",
    );
    const saved = savePmd(table, without(table, 2));
    expect(saved.changed).toBe(true);
    expect(sections(saved.text).form).toEqual(["who: Ann", "age: 4"]);
  });

  it("is left alone when it had no field on disk either", () => {
    const odd = file("One.\n\nTwo.", "nobody: x\n not an entry");
    expect(sections(savePmd(odd, without(odd, 0)).text).form).toEqual([
      "nobody: x",
      " not an entry",
    ]);
  });
});

describe("deleting any one block", () => {
  /** A file with fonts, so that it has pages, and a leftover to make of every kind. */
  function everything(): string {
    const body = [
      "::: note",
      "One.",
      "",
      "::: tip",
      "Two.",
      ":::",
      "",
      "Three.",
      ":::",
      "",
      "> ::: note",
      "> Quoted.",
      "> :::",
      "",
      "Name: :field{name=who}",
      "",
      ":check{name=ok} Fine",
      "",
      ":choice{name=size value=s} small",
      "",
      ":choice{name=size value=l} large",
      "",
      ":: page-break",
      "",
      "End.",
    ].join("\n");
    return sample("form.pmd")
      .replace(/(%PMD:body\n)[\s\S]*?\n(?=%PMD:style\n)/, `$1${body}\n`)
      .replace(/(%PMD:form\n)[\s\S]*?(?=%PMD:end)/, "$1who: Ann\nok: yes\nsize: l\n");
  }

  it.each([
    ["the built file", everything],
    ["article.pmd", () => sample("article.pmd")],
    ["form.pmd", () => sample("form.pmd")],
    ["invoice.pmd", () => sample("invoice.pmd")],
    ["report.pmd", () => sample("report.pmd")],
  ])("leaves %s with its pages", (_name, make) => {
    const text = make();
    expect(stops(text)).toBeNull();
    const count = editorTree(text).children.length;
    const stopped: string[] = [];
    for (let at = 0; at < count; at++) {
      const tree = editorTree(text);
      const [gone] = tree.children.splice(at, 1);
      const code = stops(savePmd(text, tree).text);
      if (code) stopped.push(`${at} ${gone.type}: ${code}`);
    }
    expect(stopped.filter((s) => !s.endsWith(": unknown-id"))).toEqual([]);
  });
});
