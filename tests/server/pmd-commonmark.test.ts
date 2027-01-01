/**
 * The PMD body reader against CommonMark 0.31.2 (spec 6c9d3d0 made the body
 * CommonMark plus PMD's tables, attribute blocks and directives).
 *
 * The reference is commonmark.js, the spec's own reference parser, at the
 * spec's version. Three checks:
 * - every spec example that uses no syntax PMD reads its own way gives the
 *   same tree, but for the two listed below;
 * - seeded random documents built from CommonMark's block and inline
 *   starters give the same tree;
 * - the writer's output of any such document (HTML aside) reads back as the
 *   tree it was written from, and an unedited save is byte-identical.
 *
 * The trees are compared as a projection: list looseness as one flag, text
 * runs merged, whitespace before a line end or a hard break dropped (the
 * parsers differ there and the editor keeps none of it), URLs compared
 * percent-decoded (commonmark.js encodes them; the mdast reader does not),
 * and trailing blank lines of an HTML block left out.
 */
import { createRequire } from "node:module";
import type { Root } from "mdast";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { isDefinitionsNode, parseBody } from "../../src/server/file-io/pmd/blocks.js";
import { keyOf } from "../../src/server/file-io/pmd/canon.js";
import { loadPmd, savePmd } from "../../src/server/file-io/pmd/file.js";
import { readBack } from "../../src/server/file-io/pmd/normalize.js";
import { emitBody } from "../../src/server/file-io/pmd/save.js";
import { referenceOf } from "../../src/shared/pmd/inlines.js";

const require = createRequire(import.meta.url);

import type * as Commonmark from "commonmark";
import { mulberry32 } from "../helpers/prng.js";

const commonmark = require("commonmark") as typeof Commonmark;
const specTests = (require("commonmark-spec") as { tests: SpecExample[] }).tests;

interface SpecExample {
  markdown: string;
  number: number;
  section: string;
}

interface PNode {
  type: string;
  value?: string;
  children?: PNode[];
  [key: string]: unknown;
}

// -- Projection ------------------------------------------------------------------

function decodedUrl(url: string): string {
  try {
    return decodeURI(url);
  } catch {
    return url;
  }
}

function projectOne(n: PNode): PNode {
  const o: PNode = { type: n.type };
  if (n.type === "list") {
    const items = (n.children ?? []) as PNode[];
    o.ordered = n.ordered;
    o.start = n.ordered ? (n.start ?? 1) : null;
    o.loose = n.spread === true || items.some((i) => i.spread === true);
  }
  if (n.type === "heading") o.depth = n.depth;
  if (n.type === "code") {
    o.lang = n.lang ?? null;
    o.meta = n.meta ?? null;
  }
  if (n.type === "link") {
    o.url = decodedUrl(n.url as string);
    o.title = n.title || null;
  }
  if (typeof n.value === "string") {
    o.value = n.type === "html" ? n.value.replace(/(\n[ \t]*)+$/, "") : n.value;
  }
  if (n.children) o.children = project(n.children);
  return o;
}

function project(nodes: PNode[]): PNode[] {
  const out: PNode[] = [];
  for (const c of nodes.map(projectOne)) {
    const last = out[out.length - 1];
    if (c.type === "text" && last?.type === "text") last.value = `${last.value}${c.value}`;
    else out.push(c);
  }
  out.forEach((c, k) => {
    if (c.type !== "text") return;
    c.value = (c.value as string).replace(/[ \t]+\n/g, "\n");
    if (out[k + 1]?.type === "break") c.value = c.value.replace(/[ \t]+$/, "");
  });
  return out.filter((c) => !(c.type === "text" && c.value === ""));
}

// -- commonmark.js to mdast ------------------------------------------------------

const CM_TYPE: Record<string, string> = {
  paragraph: "paragraph",
  heading: "heading",
  thematic_break: "thematicBreak",
  block_quote: "blockquote",
  list: "list",
  item: "listItem",
  code_block: "code",
  html_block: "html",
  text: "text",
  softbreak: "text",
  linebreak: "break",
  emph: "emphasis",
  strong: "strong",
  code: "inlineCode",
  link: "link",
  image: "image",
  html_inline: "html",
};

const CM_LEAVES = new Set([
  "text",
  "softbreak",
  "linebreak",
  "code",
  "html_inline",
  "code_block",
  "html_block",
  "thematic_break",
]);

function fromCm(node: Commonmark.Node): PNode {
  const t = node.type;
  const o: PNode = { type: CM_TYPE[t] ?? t };
  if (t === "heading") o.depth = node.level;
  if (t === "list") {
    o.ordered = node.listType === "ordered";
    o.start = o.ordered ? node.listStart : null;
    o.spread = !node.listTight;
  }
  if (t === "code_block") {
    const info = /^(\S+)(?:\s+([\s\S]*))?$/.exec((node.info ?? "").trim());
    o.lang = info ? info[1] : null;
    o.meta = info?.[2] ? info[2] : null;
    o.value = (node.literal ?? "").replace(/\n$/, "");
  }
  if (t === "html_block") o.value = (node.literal ?? "").replace(/\n$/, "");
  if (t === "text" || t === "code" || t === "html_inline") o.value = node.literal ?? "";
  if (t === "softbreak") o.value = "\n";
  if (t === "link" || t === "image") {
    o.url = node.destination;
    o.title = node.title;
  }
  if (!CM_LEAVES.has(t)) {
    o.children = [];
    for (let c = node.firstChild; c; c = c.next) o.children.push(fromCm(c));
  }
  return o;
}

/** A CommonMark document: its last line ends with a line break, which a PMD body line does not hold. */
function reference(body: string): PNode[] {
  const doc = new commonmark.Parser().parse(`${body}\n`);
  const out: PNode[] = [];
  for (let c = doc.firstChild; c; c = c.next) out.push(fromCm(c));
  return project(out);
}

/**
 * A link by reference is a raw run in PMD (the editor keeps it as written);
 * compared as the link it reads as. A run of definitions is no block.
 */
function asRead(nodes: PNode[]): PNode[] {
  return nodes
    .filter((n) => !isDefinitionsNode(n))
    .map((n) => {
      const ref = referenceOf(n);
      if (ref && !ref.image) {
        return {
          type: "link",
          url: ref.url,
          title: ref.title,
          children: asRead((ref.children ?? []) as PNode[]),
        };
      }
      return n.children ? { ...n, children: asRead(n.children) } : n;
    });
}

function ours(body: string): PNode[] {
  return project(asRead(parseBody(body).blocks.map((b) => b.node as unknown as PNode)));
}

// -- Random documents ------------------------------------------------------------

const INLINE_FRAGMENTS = [
  "text",
  "word",
  "x",
  "*em*",
  "_u_",
  "**s**",
  "__t__",
  "*",
  "_",
  "**",
  "__",
  "***x***",
  "_a_b_",
  "*a **b** c*",
  "a*b*c",
  "`code`",
  "``",
  "`",
  '[l](u "t")',
  "[l](<a b>)",
  "[a",
  "]",
  "(",
  ")",
  "&amp;",
  "&copy;",
  "&#35;",
  "&#x41;",
  "&#0;",
  "&bogus;",
  "\\*",
  "\\",
  "<http://a.b>",
  "<a@b.c>",
  "a  ",
  "[r]",
  "[t][r]",
  "[r][]",
  "[R]",
  "[x]",
  "[r]: /u",
  '[r]: </v> "t"',
  "#",
  "===",
  "---",
  "***",
  "___",
];
const BLOCK_FRAGMENTS = [
  "",
  "- ",
  "* ",
  "+ ",
  "1. ",
  "2) ",
  "10. ",
  "   - ",
  " > ",
  "> ",
  ">",
  "    ",
  "     ",
  "  ",
  " ",
  "\t",
  " \t- ",
  "-\t",
  "1.\t",
  "    - ",
  "# ",
  "## ",
  "```",
  "~~~",
  "```js",
];
const HTML_FRAGMENTS = [
  "<div>",
  "</div>",
  "<!-- c -->",
  "<!--",
  "-->",
  "<?x?>",
  "<![CDATA[",
  "]]>",
  "<pre>",
  "</pre>",
  "<script>",
  "</script>",
  "<span>",
  '<a href="x">',
  "</a>",
];

function randomBody(rnd: () => number, fragments: string[]): string {
  const pick = () => fragments[Math.floor(rnd() * fragments.length)];
  const lines: string[] = [];
  const n = 1 + Math.floor(rnd() * 12);
  for (let i = 0; i < n; i++) {
    let line = "";
    const parts = Math.floor(rnd() * 6);
    for (let j = 0; j < parts; j++) line += pick();
    lines.push(line);
  }
  return lines.join("\n");
}

/** PMD's own since spec aad68c6, which commonmark.js does not read: struck text and boxes. */
const PMD_FRAGMENTS = ["~a~", "~~b~~", "~", "~~", "- [ ] ", "- [x] ", "* [X]", "[ ]", "a | b"];
const ALL = [...INLINE_FRAGMENTS, ...BLOCK_FRAGMENTS, ...HTML_FRAGMENTS];
const HTML_HEAVY = [...HTML_FRAGMENTS, "a", "    ", "\t", "> ", "- ", "- [x] ", "[r]", "![i](u)"];
const MARK_HEAVY = ["*a*\\", "*b*", "[l](u)\\", "[l](u)", "**s**", "-", "=", "***", "\\"];
const REF_HEAVY = [
  ...["_[r]_", "*[s]*", "[r]", "[s]", "[r][s]", "**[r]**", "__[s]__", "![r]"],
  ...["*a*", "*b*\\", "[l](u)\\", "\\", "-", " x"],
];
const NO_HTML = [...INLINE_FRAGMENTS, ...BLOCK_FRAGMENTS, ...PMD_FRAGMENTS];

// -- Tests -------------------------------------------------------------------------

/** Syntax PMD reads its own way: images, attributes, tables, directives. */
const PMD_OWN = /!\[|\{|\||%PMD|::|:[a-z][a-z0-9-]*\[/;

/**
 * A link with empty text (`[](u)`, `[]()`) is a raw run in PMD: the editor
 * cannot hold a link with nothing in it, so it is carried as written.
 */
const KNOWN = new Map([
  [484, "empty link text is a raw run"],
  [487, "empty link text is a raw run"],
]);

describe("PMD body reader: CommonMark spec examples", () => {
  const examples = specTests.filter((t) => !PMD_OWN.test(t.markdown));

  it("covers most of the spec", () => {
    expect(examples.length).toBeGreaterThan(500);
  });

  it("reads every example as the reference parser does", () => {
    const wrong: number[] = [];
    for (const t of examples) {
      if (KNOWN.has(t.number)) continue;
      const body = t.markdown.replace(/\n$/, "");
      if (JSON.stringify(ours(body)) !== JSON.stringify(reference(body))) wrong.push(t.number);
    }
    expect(wrong).toEqual([]);
  });

  it("still differs on the known examples, so the list stays honest", () => {
    for (const [n] of KNOWN) {
      const t = specTests.find((e) => e.number === n) as SpecExample;
      const body = t.markdown.replace(/\n$/, "");
      expect(JSON.stringify(ours(body)), `example ${n}`).not.toBe(JSON.stringify(reference(body)));
    }
  });
});

describe("PMD body reader: random documents against commonmark.js", () => {
  it("reads 1500 random documents as the reference parser does", () => {
    let boxed = 0;
    for (let seed = 1; seed <= 1500; seed++) {
      // CommonMark ends a definition's line with "spaces or tabs"; commonmark.js
      // takes spaces alone, so none here ends with a tab.
      const body = randomBody(mulberry32(seed), ALL).replace(/(\]:[^\n]*?)\t+$/gm, "$1");
      // A box (`- [x]`, SPEC 3.1) is PMD's, not CommonMark's.
      if (holdsBox(body)) {
        boxed++;
        continue;
      }
      expect(ours(body), `seed ${seed}: ${JSON.stringify(body)}`).toEqual(reference(body));
    }
    expect(boxed).toBeLessThan(100);
  });
});

/** Does the body read with a box on any list item? */
function holdsBox(body: string): boolean {
  const walk = (n: { checked?: boolean | null; children?: unknown[] }): boolean =>
    n.checked != null || (n.children ?? []).some((c) => walk(c as typeof n));
  return parseBody(body).blocks.some((b) => walk(b.node as never));
}

function editorTree(text: string): Root {
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(text).tree);
  return yDocToMdast(doc);
}

/**
 * A block's key with the spaces that open a line of text left out: a code
 * span the editor holds as text can carry one, and no paragraph line can
 * start with a space as written.
 */
function lineKey(node: Parameters<typeof keyOf>[0]): string {
  return keyOf(node).replace(/\\n(?: |\\t)+/g, "\\n");
}

describe("PMD writer: random documents", () => {
  it("writes each document so that it reads back as the tree written", () => {
    let dropped = 0;
    for (let seed = 1; seed <= 1500; seed++) {
      const body = randomBody(mulberry32(seed), NO_HTML);
      const canon = readBack(body);
      const { lines, ctx } = emitBody("", canon, "rewrite");
      // A mark no delimiter can hold where it stands (`*` after a letter and
      // before punctuation) is dropped and reported; the save then refuses.
      if (ctx.report.droppedMarks) {
        dropped++;
        continue;
      }
      const written = lines.map((l) => l.text).join("\n");
      expect(readBack(written).map(lineKey), `seed ${seed}: ${JSON.stringify(body)}`).toEqual(
        canon.map(lineKey),
      );
    }
    // The skip stays the exception.
    expect(dropped).toBeLessThan(75);
  });

  it("leaves the rest byte for byte when one block is edited", () => {
    // The edited block holds the only sure `[r][s]`, which touching `[r]` and
    // `[s]` in two marks also read as once the editor merges them.
    const file = (first: string, rest: string) =>
      `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${first}\n\nx ${rest}\n\n[r]: /u\n[s]: /v\n%PMD:end\n`;
    for (let seed = 1; seed <= 400; seed++) {
      const rest = randomBody(mulberry32(seed), REF_HEAVY);
      const before = file("See [r][s].", rest);
      const tree = editorTree(before);
      tree.children[0] = { type: "paragraph", children: [{ type: "text", value: "See." }] };
      expect(savePmd(before, tree).text, `seed ${seed}: ${JSON.stringify(rest)}`).toBe(
        file("See.", rest),
      );
    }
    // Only the definitions edited: every link keeps its spelling.
    const DEFS = "[r]: /u\n[s]: /v";
    for (const defs of ["[r]: /v\n[s]: /u", "[r]: /v\n[s]: /v", "[r]: /w\n[s]: /u"]) {
      for (let seed = 1; seed <= 200; seed++) {
        const rest = randomBody(mulberry32(seed), REF_HEAVY);
        const before = file("See.", rest);
        const tree = editorTree(before);
        const last = tree.children[tree.children.length - 1] as { value: string };
        expect(last.value).toBe(DEFS);
        last.value = defs;
        expect(savePmd(before, tree).text, `${defs} seed ${seed}: ${JSON.stringify(rest)}`).toBe(
          before.replace(DEFS, defs),
        );
      }
    }
  });

  it("saves an unedited document byte for byte", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const body = randomBody(mulberry32(seed), ALL);
      const text = `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n%PMD:end\n`;
      expect(savePmd(text, editorTree(text)).text, `seed ${seed}: ${JSON.stringify(body)}`).toBe(
        text,
      );
    }
    // With struck text and boxes too (spec aad68c6).
    for (let seed = 1; seed <= 400; seed++) {
      const body = randomBody(mulberry32(seed), [...ALL, ...PMD_FRAGMENTS]);
      const text = `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n%PMD:end\n`;
      expect(savePmd(text, editorTree(text)).text, `seed ${seed}: ${JSON.stringify(body)}`).toBe(
        text,
      );
    }
    // Mostly HTML, so that runs touch where a line starts (#2788).
    for (let seed = 1; seed <= 400; seed++) {
      const body = randomBody(mulberry32(seed), HTML_HEAVY);
      const text = `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n%PMD:end\n`;
      expect(savePmd(text, editorTree(text)).text, `seed ${seed}: ${JSON.stringify(body)}`).toBe(
        text,
      );
    }
    // Mostly marks, which the editor regroups where they touch.
    for (let seed = 1; seed <= 400; seed++) {
      const body = randomBody(mulberry32(seed), MARK_HEAVY);
      const text = `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n%PMD:end\n`;
      expect(savePmd(text, editorTree(text)).text, `seed ${seed}: ${JSON.stringify(body)}`).toBe(
        text,
      );
    }
  });
});
