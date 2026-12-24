import type { Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mdParser, saveMarkdown } from "../../../src/server/file-io/markdown.js";
import { parseWithMath } from "../../../src/server/file-io/md-math.js";
import { pmdAdapter } from "../../../src/server/file-io/pmd-adapter.js";
import { extractText } from "../../../src/server/mcp/document-model.js";
import { parseMarkdownArgument } from "../../../src/server/mcp/md-argument.js";
import { makeMarkdownDoc } from "../../helpers/ydoc-factory.js";

/**
 * Formulas survive open + save byte for byte, prices stay prose, and the parser
 * (`md-math.ts`), the save (`math-save.ts`) and the scanner (`shared/math/scan.ts`)
 * read `$` alike.
 */

const S = String.raw;

const roundtrip = (markdown: string): string =>
  saveMarkdown(makeMarkdownDoc(markdown)).replace(/\n$/, "");

/** The formula blocks of a parsed text, wherever they sit. */
function mathBlocks(markdown: string): string[] {
  const out: string[] = [];
  const walk = (node: Root | Root["children"][number]): void => {
    if (node.type === "code" && node.data?.mathFence) out.push(node.value);
    if ("children" in node) for (const c of node.children) walk(c as Root["children"][number]);
  };
  walk(mdParser.parse(markdown));
  return out;
}

const INLINE = [
  S`$E = mc^2$`,
  S`$\sum_{i=1}^n x_i$`,
  S`$a_1 * b * c_2$`,
  S`$\{x \mid x>0\}$`,
  S`$a\,b\;c\!d$`,
  S`$_y_ + *z*$`,
  S`$x<y$`,
  S`$x_{a}$`,
  S`$[a](b$`.replace("](", "] ("),
  S`$\$5$`,
  S`$\text{cost: \$5}$`,
  "$`a_b`$",
  S`$$a_{1} \\ *b*$$`,
  S`$$ a_{1} \\ *b* $$`,
  S`$2x^2$`,
  S`$~a~$`,
  S`$a & b$`,
  S`$\\$`,
  S`$\href{https://a.example}{x}$`,
  S`$\text{see www.a.example}$`,
  S`$a@b.co$`,
];

const BLOCKS = [
  S`$$
\begin{pmatrix} a & b \\ c & d \end{pmatrix}
$$`,
  S`$$
x
= y
- z
+ 1. w
> v
# u
$$`,
  S`$$
a

b
$$`,
  S`$$ \begin{aligned}
a &= b \\
- c
\end{aligned} $$`,
  S`$$a_{1} *b* c$$`,
  S`$$
a_1 \\
- b $$`,
  S`$$ a_1
b_2
$$`,
  "$$\n$$",
  S`$$
\text{if $x$}
$$`,
];

/** Prose with dollars in it: nothing is a formula and nothing gains an escape. */
const PROSE = [
  "Costs $5 and $10.",
  "Between US$5-US$10 or $20k-$30k.",
  "Paths $HOME:$PATH and ${FOO}:${BAR}.",
  "From $5, or use `$` signs, or $6.",
  "$$$ Fancy, $$ - moderate, $ cheap",
  "[$5](https://a.example) or [$6](https://b.example)",
  "**$5** or **$6**",
  "$AAPL and $TSLA rose $3.",
  "A lone $ sign",
  "$$\nnever closed\n\n- one\n- two\n\ntext *here*",
  "Price $$ x\n\n- one\n- two",
];

describe("formulas survive open and save", () => {
  const places: [string, (f: string) => string][] = [
    ["alone", (f) => f],
    ["in a sentence", (f) => `Let ${f} be *given* and ${f}.`],
    ["in a heading", (f) => `## The ${f} rule`],
    ["in a quote", (f) => `> Say ${f} now`],
    ["in a list", (f) => `- one ${f}\n- two`],
    ["against bold", (f) => `**Note:**${f}*(a)*`],
    ["in bold alone", (f) => `**${f}** and *${f}*`],
    ["in bold", (f) => `So **bold ${f} here** ends`],
    ["in a link", (f) => `See [the ${f} page](https://a.example)`],
    ["after an escaped label", (f) => `[see ${f}] and more`],
    ["in a footnote", (f) => `Text[^1]\n\n[^1]: where ${f} holds`],
  ];
  for (const [name, put] of places) {
    it.each(INLINE)(`${name}: %s`, (formula) => {
      const source = put(formula);
      expect(roundtrip(source)).toBe(source);
    });
  }

  it.each(INLINE)("is plain text in the document: %s", (formula) => {
    expect(extractText(makeMarkdownDoc(`Let ${formula} be`))).toBe(`Let ${formula} be`);
  });

  it.each(BLOCKS)("block: %s", (block) => {
    for (const source of [block, `Before\n\n${block}\n\nAfter *it*\n\n- x`]) {
      expect(mathBlocks(source)).toHaveLength(1);
      expect(roundtrip(source)).toBe(source);
    }
  });

  it.each(BLOCKS)("block in a quote and in a list: %s", (block) => {
    const quoted = block
      .split("\n")
      .map((l) => (l ? `> ${l}` : ">"))
      .join("\n");
    const listed = `- a\n\n${block
      .split("\n")
      .map((l) => (l ? `  ${l}` : l))
      .join("\n")}\n\n- b`;
    for (const source of [quoted, listed]) {
      expect(mathBlocks(source)).toHaveLength(1);
      expect(roundtrip(source)).toBe(source);
    }
  });

  it("reads a block with tabs in it, also before its closing line", () => {
    for (const s of ["$$\nx\n\t$$", "$$ a\t$$", "$$\n\tx\t\ty\n  \t$$", "- $$\n\tx\n\t$$"]) {
      expect(mathBlocks(s)).toHaveLength(1);
      expect(mathBlocks(roundtrip(s))).toEqual(mathBlocks(s));
    }
    expect(mathBlocks("$$ a\t$$")).toEqual([" a\t"]);
  });

  it("reads a block that interrupts a paragraph", () => {
    expect(mathBlocks("text\n$$\nx\n- y\n$$\nmore")).toEqual(["x\n- y"]);
  });

  it("keeps a table's formulas, bars included", () => {
    const source = S`| a | b |
| - | - |
| $x_1$ and $\{y\}$ | $\frac{1}{2}$ |
| $\|x\|$ | $$a\,b$$ |`;
    expect(roundtrip(source)).toBe(source);
    expect(extractText(makeMarkdownDoc(source))).toContain("$|x|$");
  });
});

describe("dollars that are not formulas", () => {
  it.each(PROSE)("%s", (source) => {
    expect(mathBlocks(source)).toEqual([]);
    expect(roundtrip(source)).toBe(source);
  });

  it("keeps an escaped dollar escaped where it would make a formula", () => {
    for (const s of [
      S`A \$x\$ b`,
      S`A \$x$ b`,
      S`A $x\$ b`,
      S`\$a\$ and \$b\$`,
      S`$a$ and \$b\$`,
    ]) {
      const once = roundtrip(s);
      expect(once.replaceAll("\\", "")).toBe(s.replaceAll("\\", ""));
      expect(once).toContain("\\$");
      expect(roundtrip(once)).toBe(once);
      const texts = (m: string) =>
        JSON.stringify(makeMarkdownDoc(m).getXmlFragment("default").toJSON());
      expect(texts(once)).toBe(texts(s));
    }
  });

  it("keeps a dollar written as a character reference out of a formula", () => {
    for (const s of ["A &#36;x&#36; b", "A &#x24;x&dollar; b", "A &#36;x$ b"]) {
      const once = roundtrip(s);
      expect(once).toContain("\\$");
      expect(roundtrip(once)).toBe(once);
    }
    expect(roundtrip("[a](<b&#36;c>) costs &#36;5")).toBe("[a](b$c) costs $5");
  });

  it("keeps an escaped dollar beside an address", () => {
    for (const s of [S`See https://a.example for \$x\$.`, S`\$x\$ $y$ a@b.co \$z\$`]) {
      const once = roundtrip(s);
      expect(once.replace(/[\\<>]/g, "")).toBe(s.replaceAll("\\$", "$"));
      expect(once.match(/\\\$/g)).toHaveLength(s.includes("$y$") ? 2 : 1);
      expect(roundtrip(once)).toBe(once);
      expect(s.includes("@") ? /mailto/ : /https/).toSatisfy((re: RegExp) =>
        re.test(JSON.stringify(mdParser.parse(s))),
      );
    }
  });

  it("still links an address beside a formula, and keeps an escape after one", () => {
    const [p] = mdParser.parse(S`$x$ at www.a.example, $y$ or \$z\$`).children;
    expect("children" in p && p.children.map((c) => c.type)).toEqual([
      "text",
      "link",
      "text",
      "html",
      "text",
    ]);
    const [q] = mdParser.parse(S`a $x$ b \$z\$`).children;
    expect("children" in q && q.children).toMatchObject([
      { type: "text", value: "a $x$ b " },
      { type: "html", value: S`\$` },
      { type: "text", value: "z$" },
    ]);
  });

  it("does not let a block swallow prose", () => {
    expect(mathBlocks("$$a$$ is bigger than $$b$$")).toEqual([]);
    expect(mathBlocks("$$\na = b $$\n\nProse *text*\n\n- item\n\n$$\nc = d $$")).toEqual([
      "a = b ",
      "c = d ",
    ]);
  });

  it("gives up an opener whose closing line is outside its quote or list", () => {
    for (const s of ["> $$\n> a\n\n- one\n- two\n\nx $$", "- $$\n  a\n\npara\n\n1. b\n\n$$"]) {
      expect(mathBlocks(s)).toEqual([]);
      expect(mdParser.parse(s).children.some((c) => c.type === "list")).toBe(true);
    }
  });

  it("keeps the good blocks of a file with many that never close", () => {
    const bad = "> $$\n> a\n\ntext\n\n";
    const good = "$$\n\\{x\\}\n$$\n\n";
    for (const n of [1, 6, 7, 40]) {
      // Each bad opener reaches for the next `$$`, so an even count keeps the pairs aligned.
      const source = bad.repeat(2 * n) + good.repeat(3);
      expect(mathBlocks(source)).toEqual(["\\{x\\}", "\\{x\\}", "\\{x\\}"]);
    }
  });

  it("reads a tool argument with Windows line ends as it reads a file", async () => {
    const parsed = await parseMarkdownArgument("$$\r\nx\r\n\r\ny\r\n$$\r\n");
    if (!("tree" in parsed)) throw new Error("refused");
    expect(parsed.tree.children).toMatchObject([{ type: "code", lang: "math", value: "x\n\ny" }]);
  });

  it("reads a file at most four times, however its blocks fail", () => {
    let parses = 0;
    const text = "- - $$\n    a\n  $$\n\nb\n\n".repeat(50);
    parseWithMath(text, (syntax, tree) => {
      parses++;
      return fromMarkdown(text, { extensions: [syntax], mdastExtensions: [tree] });
    });
    expect(parses).toBeLessThanOrEqual(4);
  });
});

/** A document holding one paragraph of plain text, as the editor or `tandem_edit` leaves it. */
function typed(...runs: [string, Record<string, unknown>?][]): Y.Doc {
  const doc = new Y.Doc();
  const p = new Y.XmlElement("paragraph");
  const t = new Y.XmlText();
  p.insert(0, [t]);
  doc.getXmlFragment("default").insert(0, [p]);
  // `bold: null` stops a run taking the format of the one before it.
  for (const [text, marks] of runs) t.insert(t.length, text, { bold: null, ...marks });
  return doc;
}
const saved = (doc: Y.Doc): string => saveMarkdown(doc).replace(/\n$/, "");

describe("formulas made in the editor", () => {
  it("writes a typed formula verbatim", () => {
    expect(saved(typed([S`So $\{a_{1}\}$ and [b]`]))).toBe(S`So $\{a_{1}\}$ and [b]`);
    expect(saved(typed([S`$$ a_{1} \\ *b* $$`]))).toBe(S`$$ a_{1} \\ *b* $$`);
    expect(saved(typed(["$$\na\n- b\n$$"]))).toBe("$$\na\n- b\n$$");
  });

  it("never lets a formula's line start a block", () => {
    expect(saved(typed(["x $a\n- b$ y"]))).toBe("x $a\n    - b$ y");
    expect(saved(typed(["x $a % c\n- b$ y"]))).toBe("x $a % c\n    - b$ y");
    // Beside another inline piece `$$` opens no block, so its lines need the same care.
    const bold = { bold: {} };
    expect(saved(typed(["a", bold], ["$$\n- z\n$$"]))).toBe("**a**$$\n    - z\n$$");
    expect(saved(typed(["$$\n- z\n$$"], ["a", bold]))).toBe("$$\n    - z\n$$**a**");
  });

  it("keeps a $$ line below other text in its paragraph", () => {
    for (const formula of ["$$x$$", "$$a\nb$$", "$$a\n- b$$"]) {
      for (const text of [`a\n${formula}`, `a\n${formula}\nb`]) {
        const doc = typed([text]);
        const once = saved(doc);
        expect(mathBlocks(once)).toEqual([]);
        expect(extractText(makeMarkdownDoc(once))).toBe(text);
        expect(roundtrip(once)).toBe(once);
      }
      const broken = typed(["a"], [formula]);
      const text = (broken.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText;
      text.insertEmbed(1, new Y.XmlElement("hardBreak"));
      const once = saved(broken);
      expect(once.startsWith("a\\\n    $$")).toBe(true);
      expect(extractText(makeMarkdownDoc(once))).toBe(`a\n${formula}`);
      expect(roundtrip(once)).toBe(once);
    }
  });

  it("keeps a $$ formula that opens a paragraph in it", () => {
    for (const formula of ["$$a$$", "$$\na\n- b\n$$"]) {
      const once = saved(typed([`${formula}\nand more`]));
      expect(mathBlocks(once)).toEqual([]);
      expect(extractText(makeMarkdownDoc(once))).toBe(`${formula} and more`);
      expect(roundtrip(once)).toBe(once);
    }
  });

  it("reads back every formula whose lines could start a block", () => {
    const lines = ["- b", "1. b", "# b", "=", "---", "- | -", "***", "> b", "<b", "~~~", "$$"];
    for (const line of [
      "  - b",
      "+ b",
      "01) b",
      "    - b",
      "     - b",
      "        - b",
      "    + b",
      ...lines,
    ]) {
      for (const f of line === "$$" ? [`$$a\n$$`] : [`$a\n${line} c$`, `$$a % c\n${line} d$$`]) {
        for (const text of [`x ${f} y`, `x ${f}\nB\nx ${f}`, `x\n${f}\nB\n${f}`]) {
          if (line === "$$" && text.endsWith(" y")) continue;
          const once = saved(typed([text]));
          expect(mathBlocks(once)).toEqual([]);
          expect(extractText(makeMarkdownDoc(once))).toBe(text);
          expect(roundtrip(once)).toBe(once);
          const listed = `- ${once.replaceAll("\n", "\n  ")}`;
          expect(roundtrip(listed)).toBe(listed);
        }
      }
    }
    expect(roundtrip("where $$\nx\n$$")).toBe("where $$\nx\n$$");
    const two = "A\n    $$\nx\n    $$\nB\n    $$\ny\n    $$";
    expect(roundtrip(two)).toBe(two);
    expect(roundtrip("Let $a % c\n    - b$ end")).toBe("Let $a % c\n    - b$ end");
  });

  it("makes no formula of a dollar behind a typed backslash", () => {
    for (const text of [S`$x\$ and $y$`, S`$x\$`, S`a $x\\\$ b`, S`C:\$x and \$y`, S`$5 \$ 6$`]) {
      const once = saved(typed([text]));
      expect(extractText(makeMarkdownDoc(once)), once).toBe(text);
      expect(roundtrip(once)).toBe(once);
    }
  });

  it("indents no line that could not start a list here", () => {
    for (const s of ["x $a\n2. b$ y", "x $a\n12) b$ y", "x $a\n+\nb$ y"]) {
      expect(saved(typed([s]))).toBe(s);
      expect(roundtrip(s)).toBe(s);
      expect(extractText(makeMarkdownDoc(s))).toBe(s);
      expect(roundtrip(`- ${s.replaceAll("\n", "\n  ")}`)).toBe(`- ${s.replaceAll("\n", "\n  ")}`);
    }
    for (const line of ["1. b", "01. b", "+ b"]) {
      expect(saved(typed([`x $a\n${line}$ y`]))).toBe(`x $a\n    ${line}$ y`);
    }
  });

  it("shields no formula in a .pmd backup, whose reader has no math", () => {
    const doc = typed(["$*a*$ costs $$_b_$$"]);
    expect(pmdAdapter.backupText?.(doc).trim()).toBe(S`$\*a\*$ costs $$\_b\_$$`);
    // The next save of a .md is not affected.
    expect(saved(doc)).toBe("$*a*$ costs $$_b_$$");
  });

  it("keeps a noncharacter of the document's own", () => {
    expect(saved(typed(["\uFDD0$$ a\n$$ b"]))).toBe("\uFDD0$$ a\n$$ b");
  });

  it("escapes a dollar only where it would pair with one past a format change", () => {
    const doc = typed(["$"], ["a", { bold: {} }], ["$"]);
    expect(saved(doc)).toBe(S`\$**a**$`);
    expect(roundtrip(S`\$**a**$`)).toBe(S`\$**a**$`);
    expect(saved(typed(["$5 "], ["a", { bold: {} }], [" $6"]))).toBe("$5 **a** $6");
  });

  it("writes a math block that cannot stand between $$ as a fence", () => {
    const doc = makeMarkdownDoc("$$\nx\n$$");
    const el = doc.getXmlFragment("default").get(0) as Y.XmlElement;
    (el.get(0) as Y.XmlText).insert(0, "$$\n");
    expect(saved(doc)).toBe("```math\n$$\nx\n```");
    el.setAttribute("language", "latex");
    expect(saved(doc)).toBe("```latex\n$$\nx\n```");
  });

  it("escapes a typed $$ line only when a later one would close it", () => {
    const doc = typed(["$$"]);
    for (const text of ["- not a list", "$$"]) {
      const p = new Y.XmlElement("paragraph");
      p.insert(0, [new Y.XmlText(text)]);
      doc.getXmlFragment("default").push([p]);
    }
    expect(saved(doc)).toBe("\\$$\n\n\\- not a list\n\n$$");
    expect(saved(typed(["$$ - moderate"]))).toBe("$$ - moderate");
  });

  it("splits no table row on a typed bar or line end", () => {
    const doc = makeMarkdownDoc("| a |\n| - |\n| b |");
    const table = doc.getXmlFragment("default").get(0) as Y.XmlElement;
    const cell = (table.get(1) as Y.XmlElement).get(0) as Y.XmlElement;
    const text = (cell.get(0) as Y.XmlElement).get(0) as Y.XmlText;
    text.insert(1, S` $\|x\| + |y|` + "\n+ z$");
    expect(saved(doc)).toBe(S`| a |
| - |
| b $\Vert x\Vert  + \|y\| + z$ |`);
  });

  const cellWithBlock = (latex: string) => {
    const doc = makeMarkdownDoc("| a |\n| - |\n| b |");
    const table = doc.getXmlFragment("default").get(0) as Y.XmlElement;
    const cell = (table.get(1) as Y.XmlElement).get(0) as Y.XmlElement;
    const block = new Y.XmlElement("codeBlock");
    block.setAttribute("language", "math");
    block.setAttribute("mathFence", "fence");
    block.insert(0, [new Y.XmlText(latex)]);
    cell.insert(1, [block]);
    return doc;
  };

  it.each([
    ["on two lines", S`\{x_1\} * y *` + "\n" + S`\frac{a}{b}`, S`\{x_1\} * y * \frac{a}{b}`],
    ["with comments, which would hide the rest", "a % one\n+ b\n% two\n+ c", "a + b + c"],
    ["with an escaped percent sign", S`5\% x` + "\n" + S`\\% note` + "\n+ y", S`5\% x \\ + y`],
    [
      "with a percent sign in an address",
      S`\href{http://a.b/x%20y}{z}` + "\n+ 1",
      S`\href{http://a.b/x%20y}{z} + 1`,
    ],
    ["with a percent sign in a verb", S`\verb!%!` + "\n+ 1", S`\verb!%! + 1`],
    ["with a percent sign in a starred verb", S`\verb*!%!` + "\n+ 1", S`\verb*!%! + 1`],
    ["with a dollar in it", S`x_1 + \text{costs \$5}`, S`x_1 + \text{costs \$5}`],
  ])("writes a math block in a table cell as a formula in its line: %s", (_, latex, line) => {
    const file = `| a |\n| - |\n| b $$${line}$$ |`;
    expect(saved(cellWithBlock(latex))).toBe(file);
    expect(roundtrip(file)).toBe(file);
  });

  it("drops a LaTeX comment from a formula whose lines a table cell joins", () => {
    const doc = makeMarkdownDoc("| a |\n| - |\n| b |");
    const table = doc.getXmlFragment("default").get(0) as Y.XmlElement;
    const cell = (table.get(1) as Y.XmlElement).get(0) as Y.XmlElement;
    ((cell.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(1, " $a % one\n+ c$");
    expect(saved(doc)).toBe("| a |\n| - |\n| b $a  + c$ |");
  });
});

describe("scale", () => {
  it.each([
    "$",
    "$$",
    "$a ",
    "$a$",
    "$$a\n",
    "$$ a\n",
    "$$\n",
    "> $$\n",
    "> $$\n\n",
    "- $$\n",
    "\\$",
    "$$a$b",
    "\\[$x$",
    "[$x$] ",
  ])("reads and writes 100 KB of %j in reasonable time", (unit) => {
    const text = unit.repeat(Math.ceil(100_000 / unit.length));
    const start = performance.now();
    roundtrip(text);
    expect(performance.now() - start).toBeLessThan(15_000);
  });

  it("parses 100 KB of escaped dollars in reasonable time", () => {
    // Parse only: thousands of raw pieces in one paragraph are slow to load whatever they hold.
    const start = performance.now();
    mdParser.parse("\\$x\\$ ".repeat(17_000));
    expect(performance.now() - start).toBeLessThan(5000);
  });
});
