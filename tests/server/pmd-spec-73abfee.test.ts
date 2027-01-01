/**
 * Portable Markdown, spec f9eb62b..73abfee: one test for each rule whose change
 * Tandem follows. What a text reads as is also compared with the reference
 * implementation, letter by letter, by `pmd-letters.test.ts`.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Nodes, Root, Table } from "mdast";
import { beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { readImageAssets, strictBase64 } from "../../src/server/file-io/pmd/assets.js";
import { PMD_SPEC_COMMIT, parseContainer } from "../../src/server/file-io/pmd/container.js";
import { loadPmd, savePmd } from "../../src/server/file-io/pmd/file.js";
import { carriesFonts, fontSource } from "../../src/server/file-io/pmd/font-assets.js";
import { answersIn } from "../../src/server/file-io/pmd/form-answers.js";
import { fileHoldsHiddenText } from "../../src/server/file-io/pmd/hidden-text.js";
import {
  PmdLayout,
  prepareForLayout,
  type WasmModule,
} from "../../src/server/file-io/pmd/layout-engine.js";
import { parseCompound } from "../../src/server/file-io/pmd/view-data.js";
import { engineModule } from "../../src/server/file-io/pmd-pages.js";
import { mulberry32 } from "../helpers/prng.js";

let engine: WasmModule;
beforeAll(async () => {
  engine = (await engineModule()).module;
});

const file = (body: string, rest = "", head = "%PMD-0.1") =>
  `${head}\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n${rest}%PMD:end\n`;
const codes = (text: string) => new PmdLayout(engine, text).info.problems.map((p) => p.code);

/** A node as `type(children)`, a text as itself and a raw run or block in `‹›`. */
function shape(n: Nodes): string {
  if (n.type === "text") return n.value;
  if (n.type === "html") return `‹${n.value}›`;
  if (n.type === "root") return n.children.map(shape).join(" / ");
  const inner = "children" in n ? n.children.map(shape).join(n.type === "table" ? "; " : "|") : "";
  return n.type === "paragraph" ? inner : `${n.type}(${inner})`;
}
const read = (body: string) => shape(loadPmd(file(body)).tree);

function editorTree(text: string): Root {
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(text).tree);
  return yDocToMdast(doc);
}

it("follows spec 73abfee", () => {
  expect(PMD_SPEC_COMMIT).toBe("73abfee04aa40d55b34330d99bd377504b22372b");
});

describe("what a text reads as", () => {
  it.each([
    // SPEC 3.2, an attribute block.
    ["x :a[b]{#i:j .k-l} y", "x |‹:a[b]{#i:j .k-l}›| y"],
    ["x :a[b]{.a.b} y", "x |‹:a[b]›|{.a.b} y"],
    ["x :a[b]{.é} y", "x |‹:a[b]{.é}›| y"],
    ["x :a[b]{1=b} y", "x |‹:a[b]›|{1=b} y"],
    ["x :a[b]{a='b c' d=\"e\"} y", "x |‹:a[b]{a='b c' d=\"e\"}›| y"],
    ["x :a[b]{a=b'c} y", "x |‹:a[b]{a=b'c}›| y"],
    ["x :a[b]{a=b a=c} y", "x |‹:a[b]›|{a=b a=c} y"],
    ["# T {#a} {#b}", "heading(T {#a} |‹{#b}›)"],
    // SPEC 3.1, the lines of a directive.
    [":::note\nT\n:::", "‹:::note› / T / ‹:::›"],
    ["::page-break", "‹::page-break›"],
    ["::a b", "::a b"],
    ["::: größe\nT\n:::", "‹::: größe› / T / ‹:::›"],
    ["::: Note\n\nT", "::: Note / T"],
    ["> T\nlazy\n:::note\nU\n:::", "blockquote(T\nlazy) / ‹:::note› / U / ‹:::›"],
    // SPEC 3.1, a definition.
    ["[n]:\tu\t'a'\n\n[n]", "‹[n]:\tu\t'a'› / ‹[n]›"],
    // SPEC 3.1, the cells of a row: no pipe after a backslash ends one.
    [
      "| a | b |\n|---|---|\n| `c\\|d` | e |",
      "table(tableRow(tableCell(a)|tableCell(b)); tableRow(tableCell(inlineCode())|tableCell(e)))",
    ],
    ["| a | b |\n|---|---|\n| c\\\\| d |", "‹| a | b |\n|---|---|\n| c\\\\| d |›"],
    // SPEC 3.1, a header row may be indented by four columns; a later row may not.
    [
      "| x | y |\n    | a | b |\n|---|---|\n| 1 | 2 |",
      "‹| x | y |\n    | a | b |\n|---|---|\n| 1 | 2 |›",
    ],
    ["| a |\n|---|\n    | b |", "table(tableRow(tableCell(a))) / code()"],
    // SPEC 3.2, a letter before the colon.
    ["é:a[b]", "é:a[b]"],
    ["_:a[b]", "_|‹:a[b]›"],
  ])("%j", (body, want) => {
    expect(read(body)).toBe(want);
  });

  it("is saved as it was written when another block is edited", () => {
    const body = [
      "First.",
      "x :a[b]{.a.b} y",
      'x :a[b]{a=\'b c\' d="e\\"f"} y',
      ":::note\nT\n:::",
      "::page-break",
      "[n]:\tu\t'a'",
      "See [n].",
      "| a | b |\n|---|---|\n| `c\\|d` | x\\|y |",
      "# T {#a} {#b}",
    ].join("\n\n");
    const tree = editorTree(file(body));
    expect(savePmd(file(body), tree).text).toBe(file(body));
    tree.children[0] = { type: "paragraph", children: [{ type: "text", value: "Changed." }] };
    expect(savePmd(file(body), tree).text).toBe(file(body.replace("First.", "Changed.")));
  });
});

it("a box line that is mistyped in a raw block costs no table", () => {
  const box = "::: table {.x}\n| a | b |\n|---|---|\n| 1 | 2 |\n:::";
  const disk = file(`One.\n\n${box}`);
  const tree = editorTree(disk);
  tree.children[1] = { type: "html", value: box.replace("{.x}", "{.x") };
  const { text } = savePmd(disk, tree);
  expect(text).toMatch(/\n\| a \| b \|\n\|-+\|-+\|\n\| 1 \| 2 \|\n/);
  expect(text).toContain("\n\\::: table {.x\n");
});

describe("cells", () => {
  /** A table of one row, with `value` typed in its first cell. */
  const typed = (value: string, kind: "text" | "inlineCode" = "text") => {
    const tree = editorTree(file("| a | b |\n|--|--|\n| x | y |"));
    const [, row] = (tree.children[0] as never as { children: { children: Nodes[] }[] }).children;
    (row.children[0] as never as { children: Nodes[] }).children = [{ type: kind, value }];
    return { tree, text: savePmd(file("| a | b |\n|--|--|\n| x | y |"), tree).text };
  };
  it.each([["a|b"], ["a\\|b"], ["a\\"], ["\\\\|"], ["|"]])("hold %j as it was typed", (value) => {
    for (const kind of ["text", "inlineCode"] as const) {
      const { text, tree } = typed(value, kind);
      expect(editorTree(text)).toEqual(tree);
      expect(codes(text)).toEqual(["no-font"]);
    }
  });
});

it("any text that is typed is saved, and reads back as it was typed", () => {
  const PARTS = [
    "a",
    "b",
    " ",
    "  ",
    "\t",
    "*",
    "_",
    "~",
    "`",
    "``",
    "[",
    "]",
    "(u)",
    "!",
    ":x",
  ].concat(
    [
      "::",
      ":::",
      "é",
      "€",
      "\u20c1",
      "&amp;",
      "#35;",
      "\\",
      "|",
      "<b>",
      "<",
      "{",
      "}",
      "{.x}",
      "{.a.b}",
    ],
    [
      "{a=b'c}",
      "'",
      '"',
      "\u00a0",
      "1",
      ".",
      "-",
      "#",
      "+",
      "=",
      ":a[b]",
      ":field[]{name=f}",
      "%PMD:x",
    ],
  );
  const disk = file(
    "First.\n\n| h | i |\n|--|--|\n| 1 | `p\\|q` |\n\n:::note\nIn.\n:::\n\n[n]:\tu",
  );
  const before = editorTree(disk);
  const random = mulberry32(73);
  for (let k = 0; k < 800; k++) {
    const value = Array.from(
      { length: 1 + Math.floor(random() * 9) },
      () => PARTS[Math.floor(random() * PARTS.length)],
    ).join("");
    const tree = structuredClone(before);
    const typed = { type: k % 5 === 0 ? "inlineCode" : "text", value: `x${value}x` };
    const [first, table] = tree.children as never as [
      { children: Nodes[] },
      { children: { children: { children: Nodes[] }[] }[] },
    ];
    if (k % 2) first.children = [typed as Nodes];
    else table.children[1].children[0].children = [typed as Nodes];
    const { text, notices } = savePmd(disk, tree);
    expect(notices).toEqual([]);
    expect(editorTree(text), JSON.stringify(value)).toEqual(tree);
    expect(text.endsWith("`p\\|q` |\n\n:::note\nIn.\n:::\n\n[n]:\tu\n%PMD:end\n")).toBe(true);
  }
});

describe("control characters", () => {
  const BELL = "\u0007";
  it("are hidden text, as the engine says", () => {
    for (const body of [`a${BELL}b`, "a&#7;b", "a\u009bb"]) {
      expect(fileHoldsHiddenText(file(body))).toBe(true);
      expect(codes(file(body))).toContain("hidden-text");
    }
    expect(fileHoldsHiddenText(file("a\tb"))).toBe(false);
  });

  it("that are pasted are left out, and the file's own stay where nothing was edited", () => {
    const disk = file(`One.\n\nTwo${BELL}.`);
    const tree = editorTree(disk);
    tree.children[0] = {
      type: "paragraph",
      children: [{ type: "text", value: `\u001b[1mPasted${BELL}` }],
    };
    expect(savePmd(disk, tree).text).toBe(file(`\\[1mPasted\n\nTwo${BELL}.`));
  });
});

describe("a cell of bars and backslashes", () => {
  // Each bar gets a backslash of its own and the reader takes one off each, so the
  // backslashes that are text need none for that.
  it("reads back as it was typed, whatever their order", () => {
    const disk = file("| a | b |\n|---|---|\n| x | y |");
    for (let n = 1; n < 4 ** 4; n++) {
      const typed = `a${n.toString(4).replace(/./g, (d) => "|\\`b"[Number(d)])}c`;
      const tree = editorTree(disk);
      const row = (tree.children[0] as Table).children[1];
      row.children[0].children = [{ type: "text", value: typed }];
      const back = (editorTree(savePmd(disk, tree).text).children[0] as Table).children[1];
      expect(back.children).toHaveLength(2);
      expect(back.children[0].children).toEqual([{ type: "text", value: typed }]);
    }
  });
});

describe("a file's sections", () => {
  const asset = (marker: string, lines: string) => file("x", `%PMD:asset ${marker}\n${lines}\n`);
  const container = (text: string) => {
    const parsed = parseContainer(text);
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
    return parsed.container;
  };
  const b64 = (bytes: number[] | string) => Buffer.from(bytes as string).toString("base64");
  // A PNG whose header asks for 65,535 by 65,535 pixels.
  const HUGE = b64([
    ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82],
    ...[0, 0, 255, 255, 0, 0, 255, 255, 8, 6, 0, 0, 0, 0, 0, 0, 0],
  ]);

  it("a type in capitals passes no check by", () => {
    const svg = "<svg xmlns='http://www.w3.org/2000/svg'><script>x</script></svg>";
    for (const text of [
      asset("p Image/PNG base64", HUGE),
      asset("p IMAGE/png base64", HUGE),
      asset("p Image/svg+xml utf8", svg),
      asset("p image/SVG+XML base64", b64(svg)),
    ]) {
      expect(readImageAssets(container(text)).assets).toEqual([]);
      const ready = prepareForLayout(text);
      if (!ready.ok) throw new Error("not prepared");
      expect(ready.replacedImages).toBe(1);
      expect(ready.text).not.toContain(HUGE);
      expect(ready.text).not.toContain("script");
    }
    const font = asset("f Font/TTF base64", b64("not a font"));
    expect(carriesFonts(container(font))).toBe(true);
    expect(fontSource(font)).toEqual(fontSource(font.replace("Font/TTF", "font/ttf")));
  });

  it("base64 that holds bits of no byte is refused", () => {
    expect(strictBase64(["YQ=="])).toBe("YQ==");
    expect(strictBase64(["YR=="])).toBeNull();
    expect(strictBase64(["YWI="])).toBe("YWI=");
    expect(strictBase64(["YWJ="])).toBeNull();
    expect(strictBase64(["YWJj"])).toBe("YWJj");
  });

  it("a version has no zero in front", () => {
    expect(parseContainer(file("x")).ok).toBe(true);
    for (const head of ["%PMD-00.1", "%PMD-0.01", "%PMD-0.1 ", "%PMD-٠.1"])
      expect(parseContainer(file("x", "", head)).ok).toBe(false);
  });
});

describe("a selector", () => {
  it.each([
    ["p", { type: "p", classes: [] }],
    ["größe.é_1#ü-2", { type: "größe", classes: ["é_1"], id: "ü-2" }],
    [".a.b", { classes: ["a", "b"] }],
    ["P", null],
    [".2col", null],
    [".-wide", null],
    [".a:b", null],
    ["#a#b", null],
    ["p.", null],
    ["", null],
  ])("%j", (src, want) => {
    expect(parseCompound(src)).toEqual(want);
  });
});

describe("a field", () => {
  it("counts with an empty label", () => {
    expect(answersIn(`${file("x")}`)).toEqual([]);
    const text = file(":field[]{name=a}", "%PMD:form\na: 1\n");
    const tree = editorTree(text);
    expect(savePmd(text, tree).notices).toEqual([]);
    tree.children = [{ type: "paragraph", children: [{ type: "text", value: "No field." }] }];
    expect(savePmd(text, tree).notices).toContainEqual({ kind: "answers-removed", count: 1 });
  });
});

describe("long lines", () => {
  const n = 4000;
  const many = (f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join("");
  const LINES: [string, string][] = [
    ["blocks whose quotes cross", many((i) => `|{a${i}=x' b${i}='`)],
    ["blocks of two kinds of quote", many((i) => `|{a${i}='" b${i}=x' c${i}="`)],
    ["open boxes of text", ":a[".repeat(n)],
    ["boxes of text in each other", ":a[".repeat(n) + "]{.x}".repeat(n)],
    ["links in each other", "[".repeat(n) + "](u)".repeat(n)],
    ["open pictures", "![".repeat(n)],
    ["marks of two kinds", "*a _a ".repeat(n)],
    [
      "code of every length",
      Array.from({ length: 300 }, (_, i) => `${"`".repeat(i + 1)}a`).join(""),
    ],
    ["fields with open blocks", many((i) => `:field{a${i}=' :field{b${i}='`)],
  ];
  it.each(LINES)("%s are read in little time", (_name, line) => {
    for (const body of [line, `# ${line}`, `| h |\n|---|\n| ${line} |`]) {
      const from = performance.now();
      const text = file(body, "%PMD:form\na: 1\n");
      savePmd(text, editorTree(text));
      expect(performance.now() - from).toBeLessThan(4000);
    }
  });

  it("a paragraph in many pieces is saved in little time", () => {
    const pieces = Array.from({ length: 8000 }, () => ({ type: "text" as const, value: "a b " }));
    const from = performance.now();
    savePmd(file("x"), { type: "root", children: [{ type: "paragraph", children: pieces }] });
    expect(performance.now() - from).toBeLessThan(4000);
  });

  it("many rows shorter than their table are read in little time", () => {
    const from = performance.now();
    const wide = (cell: string) => `|${cell.repeat(400)}`;
    loadPmd(file(`${wide(" h |")}\n${wide("--|")}\n${"| a |\n".repeat(2000)}`));
    expect(performance.now() - from).toBeLessThan(4000);
  });

  it("a box line of spaces is read in little time", () => {
    const from = performance.now();
    loadPmd(file(`::: a${" ".repeat(80_000)}x\n`.repeat(20)));
    expect(performance.now() - from).toBeLessThan(2000);
  });
});

it("only block-starts.ts reads the colons that start a line", () => {
  const root = path.join(__dirname, "../../src");
  const found = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.(ts|svelte)$/.test(f) && !f.endsWith("block-starts.ts"))
    .flatMap((f) =>
      readFileSync(path.join(root, f), "utf8")
        .split("\n")
        .filter((l) => /\/\^?[^/]*:\{[23],?\}|\/\^(\\s\*|\[ \\t\]\*| \{0,3\})?:::?/.test(l))
        .map((l) => `${f}: ${l.trim().slice(0, 30)}`),
    );
  expect(found.sort()).toEqual([
    // An address, and what a written line may not start with.
    "server/auth/middleware.ts: const v4mapped = bare.match(/^",
    "server/file-io/pmd/write.ts: const LINE_START = /^(#{1,6}([",
  ]);
});
