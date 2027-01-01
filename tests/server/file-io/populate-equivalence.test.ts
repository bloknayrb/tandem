/**
 * Populate equivalence goldens (#2610).
 *
 * #2610 rewrote the two populate hot spots (`populateYDoc`'s per-line insert and
 * `normalizeElement`'s index walk) and bumped two remark dependencies. Every one
 * of those changes is meant to leave the produced Y.Doc unchanged, so this file
 * pins what populate produces, on code from BEFORE those changes:
 *
 *   - `update`    sha256 of `Y.encodeStateAsUpdate` with `clientID` pinned. This
 *                 is the strongest claim: same items, same origins, same clocks.
 *   - `structure` sha256 of a canonical dump (node names, attributes, text
 *                 deltas). Survives a change that reorders clocks but not content.
 *   - `text` / `blocks`  `extractText` and per-top-level-block flat lengths and
 *                 heading prefixes, kept apart from the hashes so a failure says
 *                 WHICH coordinate moved, not just that bytes did.
 *
 * Running `vitest -u` on this file erases the proof: the snapshots were written
 * on the pre-#2610 code, and a regenerated one only proves the code agrees with
 * itself. The two `legacy*` oracles below are what keep proving equivalence
 * after a refresh for an unrelated reason, because they carry the old code.
 *
 * Three `update` hashes were refreshed when a paragraph's runs came to be written in
 * whole passes instead of one insert each (`mcp/delta-segments.ts`): text where runs
 * with different marks touch now holds fewer leftover format items. No `text` or `blocks`
 * line changed. One `structure` line did, `roundtrip/nested-marks.md`, and only because
 * marks are now listed in order of their names (`sortKeys`): with that sort the old writer
 * gives the same hash. `tests/server/delta-segments.test.ts` compares the two writers.
 *
 * 2027-01-01: the goldens of files with a table were written again, for the
 * `separator` attribute a table now carries. With `noteSeparators` taken out of the
 * parser, every one of the old ones still matched.
 *
 * The corpus is frozen under `tests/fixtures/populate-equivalence/` rather than
 * read live from `sample/` and the e2e fixtures, so an edit to those does not
 * churn these goldens.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { normalizeHardBreaks } from "../../../src/server/file-io/hardbreak-normalize.js";
import { getAdapter } from "../../../src/server/file-io/index.js";
import {
  extractText,
  getElementText,
  isHardBreakElement,
  populateYDoc,
} from "../../../src/server/mcp/document-model.js";
import { withInternal } from "../../../src/shared/origins.js";
import { getHeadingPrefixLength } from "../../../src/shared/positions/ydoc.js";
import { insertPerRun } from "../../helpers/per-run-writer.js";

const CORPUS_DIR = fileURLToPath(new URL("../../fixtures/populate-equivalence/", import.meta.url));

function corpusFiles(ext: string): string[] {
  const out: string[] = [];
  for (const sub of readdirSync(CORPUS_DIR).sort()) {
    for (const name of readdirSync(path.join(CORPUS_DIR, sub)).sort()) {
      if (name.endsWith(ext)) out.push(`${sub}/${name}`);
    }
  }
  return out;
}

const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

function freshDoc(): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = 1;
  return doc;
}

type Node = Y.XmlElement | Y.XmlText | Y.XmlHook;

/** Keys in order: a run's marks are a set, and the order Yjs lists them in means nothing. */
const sortKeys = <T>(o: Record<string, T> | undefined) =>
  o &&
  Object.fromEntries(
    Object.keys(o)
      .sort()
      .map((k) => [k, o[k]]),
  );

function dumpNode(node: Node): unknown {
  if (node instanceof Y.XmlText) {
    return {
      text: (
        node.toDelta() as Array<{ insert: unknown; attributes?: Record<string, unknown> }>
      ).map((op) => ({
        insert: op.insert instanceof Y.XmlElement ? { embed: op.insert.nodeName } : op.insert,
        attributes: sortKeys(op.attributes),
      })),
    };
  }
  if (node instanceof Y.XmlElement) {
    const sorted = sortKeys(node.getAttributes());
    return { name: node.nodeName, attrs: sorted, children: node.toArray().map(dumpNode) };
  }
  return { hook: true };
}

interface Golden {
  update?: string;
  structure: string;
  textSha: string;
  textLength: number;
  blockCount: number;
  blocksSha: string;
}

function golden(doc: Y.Doc, withUpdate: boolean): Golden {
  const fragment = doc.getXmlFragment("default");
  const top = fragment.toArray() as Node[];
  const text = extractText(doc);
  const blocks = top.map((el) =>
    el instanceof Y.XmlElement
      ? [el.nodeName, getElementText(el).length, getHeadingPrefixLength(el)]
      : ["?", 0, 0],
  );
  return {
    ...(withUpdate ? { update: sha(Y.encodeStateAsUpdate(doc)) } : {}),
    structure: sha(JSON.stringify(top.map(dumpNode))),
    textSha: sha(text),
    textLength: text.length,
    blockCount: top.length,
    blocksSha: sha(JSON.stringify(blocks)),
  };
}

async function applyVia(format: "md" | "txt", doc: Y.Doc, content: string): Promise<void> {
  const adapter = getAdapter(format);
  const prepared = await adapter.parse(content);
  withInternal(doc, () => {
    adapter.apply(doc, prepared, { fileName: `input.${format}` });
  });
}

async function populated(format: "md" | "txt", content: string, reload?: string): Promise<Y.Doc> {
  const doc = freshDoc();
  await applyVia(format, doc, content);
  if (reload !== undefined) await applyVia(format, doc, reload);
  return doc;
}

// -- Synthetic shapes -------------------------------------------------------

const N = 2000;
const rep = (n: number, f: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => f(i)).join("");

/** Bulk shapes at a size where the old quadratic code is still fast enough to run. */
const BULK: Record<string, string> = {
  "tight list": rep(N, (i) => `- item ${i}\n`),
  "list of bold + hard break": rep(N, (i) => `- **a${i}**  \n  b${i}\n`),
  blockquote: rep(N, (i) => `> para ${i}\n>\n`),
  "paragraphs with a hard break": rep(N, (i) => `x${i}  \ny${i}\n\n`),
  "one paragraph, 500 hard breaks": `${rep(500, (i) => `line ${i}  \n`)}end\n`,
  table: `| a | b |\n|---|---|\n${rep(N / 4, (i) => `| ${i} | **${i}** |\n`)}`,
  "nested list in blockquote": rep(N / 4, (i) => `> - outer ${i}\n>   - inner ${i}  \n>     brk\n`),
  "headings and paragraphs": rep(N, (i) => `${"#".repeat((i % 3) + 1)} h${i}\n\npara ${i}\n\n`),
};

/**
 * Small inputs aimed at the two remark dependencies #2610 bumps:
 * `mdast-util-find-and-replace` (gfm autolink literals) and
 * `mdast-util-from-markdown` (`prepareList`'s list looseness and item ends).
 */
const DEPENDENCY_EDGES: Record<string, string> = {
  "autolink: trailing dot": "see www.a.com.\n",
  "autolink: parenthesised": "(see https://x.y/z).\n",
  "autolink: close paren then text": "https://x.y/a), next\n",
  "autolink: two in a row": "www.a.com. www.b.com!\n",
  "autolink: email after url": "https://x.y/z. a@b.co, then\n",
  "autolink: email trailing dot": "mail a@b.co.\n",
  "autolink: email trailing comma": "mail a@b.co, ok\n",
  "autolink: inside link text": "[www.x.com](https://u.example)\n",
  "autolink: inside link reference": "[www.x.com][r]\n\n[r]: https://u.example\n",
  "autolink: heading": "# www.a.com and a@b.co\n",
  "autolink: table cell": "| a |\n|---|\n| www.a.com. |\n",
  "autolink: list item": "- www.a.com.\n- a@b.co.\n",
  "autolink: blockquote": "> www.a.com.\n",
  "autolink: emphasis": "*www.a.com.* and **a@b.co**\n",
  "autolink: astral before url": "😀www.a.com 😀https://x.y\n",
  "autolink: astral before email": "😀a@b.co\n",
  "list: blank between items": "- a\n\n- b\n\n- c\n",
  "list: blank only inside multi-paragraph item": "- a\n\n  a2\n- b\n- c\n",
  "list: nested with blank lines": "- a\n\n  - a1\n\n  - a2\n- b\n",
  "list: then blank then paragraph": "- a\n- b\n\npara\n",
  "list: followed by other-type list": "- a\n- b\n1. c\n2. d\n",
  "list: empty items": "-\n-\n",
  "list: whitespace-only blank line": "- a\n   \n- b\n",
  "list: lazy continuation": "- a\nlazy\n- b\n",
  "list: ordered starting at 7": "7. a\n8. b\n",
  "list: inside blockquote with blank > lines": "> - a\n>\n> - b\n>\n> - c\n",
  "list: three levels, blank innermost": "- a\n  - b\n    - c\n\n    - d\n",
};

/** Line-ending and BOM handling at the adapter level, for both formats. */
const LINE_ENDINGS: Record<string, string> = {
  crlf: "# a\r\n\r\npara\r\n- x\r\n- y\r\n",
  "lone cr": "# a\r\rpara\r",
  bom: "\uFEFF# a\n\npara\n",
  "bom + crlf": "\uFEFFpara one\r\npara two\r\n",
};

/** Edge strings for the txt arm, where heading prefixes and empty lines live. */
const TXT_EDGES = [
  "",
  "\n",
  "\n\n",
  "a",
  "a\n",
  "#",
  "# ",
  "#x",
  "## ",
  "### x",
  "#### x",
  "# a\n\n## b\n### c\n",
];

// -- Goldens ----------------------------------------------------------------

describe("populate goldens (#2610)", () => {
  describe("md adapter", () => {
    const cases: Array<[string, () => string]> = [
      ...corpusFiles(".md").map((f): [string, () => string] => [
        `corpus ${f}`,
        () => readFileSync(path.join(CORPUS_DIR, f), "utf-8"),
      ]),
      ...Object.entries({ ...BULK, ...DEPENDENCY_EDGES, ...LINE_ENDINGS }).map(
        ([k, v]): [string, () => string] => [k, () => v],
      ),
    ];
    it.each(cases)("%s", async (_name, read) => {
      const input = read();
      const doc = await populated("md", input);
      expect(golden(doc, true)).toMatchSnapshot();
      // Determinism guard: if two runs disagree, the update hash is noise.
      expect(Y.encodeStateAsUpdate(await populated("md", input))).toEqual(
        Y.encodeStateAsUpdate(doc),
      );
    });

    it("reload over existing content", async () => {
      const first = readFileSync(path.join(CORPUS_DIR, "sample/welcome.md"), "utf-8");
      const doc = await populated("md", first, BULK["list of bold + hard break"]);
      expect(golden(doc, true)).toMatchSnapshot();
    });
  });

  describe("txt adapter", () => {
    const cases: Array<[string, string]> = [
      ...corpusFiles(".md").map((f): [string, string] => [
        `corpus ${f}`,
        readFileSync(path.join(CORPUS_DIR, f), "utf-8"),
      ]),
      ...Object.entries(LINE_ENDINGS),
      ...TXT_EDGES.map((s): [string, string] => [`edge ${JSON.stringify(s)}`, s]),
      [
        "bulk mixed lines",
        rep(N, (i) => (i % 5 === 0 ? "\n" : i % 7 === 0 ? `# h${i}\n` : `line ${i}\n`)),
      ],
    ];
    it.each(cases)("%s", async (_name, input) => {
      const doc = await populated("txt", input);
      expect(golden(doc, true)).toMatchSnapshot();
    });

    it("reload over existing content", async () => {
      const doc = await populated(
        "txt",
        rep(50, (i) => `old ${i}\n`),
        "# new\n\nbody\n",
      );
      expect(golden(doc, true)).toMatchSnapshot();
    });
  });
});

// -- Durable oracles --------------------------------------------------------

/** `populateYDoc` as it stood before #2610, verbatim. */
function legacyPopulateYDoc(doc: Y.Doc, text: string): void {
  const fragment = doc.getXmlFragment("default");

  if (fragment.length > 0) {
    fragment.delete(0, fragment.length);
  }

  if (text === "") return;

  const lines = text.split("\n");
  for (const line of lines) {
    if (line === "") {
      const empty = new Y.XmlElement("paragraph");
      empty.insert(0, [new Y.XmlText("")]);
      fragment.insert(fragment.length, [empty]);
      continue;
    }

    let element: Y.XmlElement;

    if (line.startsWith("### ")) {
      element = new Y.XmlElement("heading");
      element.setAttribute("level", 3 as any);
      element.insert(0, [new Y.XmlText(line.slice(4))]);
    } else if (line.startsWith("## ")) {
      element = new Y.XmlElement("heading");
      element.setAttribute("level", 2 as any);
      element.insert(0, [new Y.XmlText(line.slice(3))]);
    } else if (line.startsWith("# ")) {
      element = new Y.XmlElement("heading");
      element.setAttribute("level", 1 as any);
      element.insert(0, [new Y.XmlText(line.slice(2))]);
    } else {
      element = new Y.XmlElement("paragraph");
      element.insert(0, [new Y.XmlText(line)]);
    }

    fragment.insert(fragment.length, [element]);
  }
}

type DeltaOp = { insert: string | object; attributes?: Record<string, unknown> };
type Piece = { kind: "text"; segments: DeltaOp[] } | { kind: "break" };

/** `normalizeElement` as it stood before #2610, verbatim. */
function legacyNormalizeElement(element: Y.XmlElement): void {
  let i = 0;
  while (i < element.length) {
    const child = element.get(i);

    if (child instanceof Y.XmlElement) {
      legacyNormalizeElement(child);
      i += 1;
      continue;
    }

    if (!(child instanceof Y.XmlText)) {
      i += 1;
      continue;
    }

    const delta = child.toDelta() as DeltaOp[];
    if (!delta.some((op) => isHardBreakElement(op.insert))) {
      i += 1;
      continue;
    }

    const pieces = legacySplitDeltaOnHardBreak(delta);
    element.delete(i, 1);

    let insertAt = i;
    for (const piece of pieces) {
      if (piece.kind === "break") {
        element.insert(insertAt, [new Y.XmlElement("hardBreak")]);
      } else {
        const text = new Y.XmlText();
        element.insert(insertAt, [text]);
        insertPerRun(text, piece.segments);
      }
      insertAt += 1;
    }

    i = insertAt;
  }
}

function legacySplitDeltaOnHardBreak(delta: DeltaOp[]): Piece[] {
  const pieces: Piece[] = [];
  let current: DeltaOp[] = [];
  const flush = () => {
    pieces.push({ kind: "text", segments: current });
    current = [];
  };
  for (const op of delta) {
    if (isHardBreakElement(op.insert)) {
      flush();
      pieces.push({ kind: "break" });
    } else {
      current.push(op);
    }
  }
  flush();
  return pieces;
}

/**
 * Build the pre-normalize (embed) shape the importers produce: attach first,
 * then fill each XmlText with text runs and `hardBreak` embeds. `spec` is a
 * tiny DSL: `|` is a hard break, `*x*` is a bold run.
 */
function buildEmbedShape(
  doc: Y.Doc,
  blocks: Array<{ wrap?: string[]; lines: string[] }>,
): Y.XmlElement[] {
  const fragment = doc.getXmlFragment("default");
  const tops: Y.XmlElement[] = [];
  const fills: Array<[Y.XmlText, string]> = [];
  for (const block of blocks) {
    const wrappers = (block.wrap ?? []).map((name) => new Y.XmlElement(name));
    const paragraphs = block.lines.map((spec) => {
      const p = new Y.XmlElement("paragraph");
      const t = new Y.XmlText();
      p.insert(0, [t]);
      fills.push([t, spec]);
      return p;
    });
    let inner: Y.XmlElement[] = paragraphs;
    for (const w of wrappers.reverse()) {
      w.insert(0, inner);
      inner = [w];
    }
    tops.push(...inner);
  }
  fragment.insert(0, tops);
  for (const [t, spec] of fills) {
    let pos = 0;
    for (const part of spec.split(/(\||\*[^*]+\*)/).filter((s) => s !== "")) {
      if (part === "|") {
        t.insertEmbed(pos, new Y.XmlElement("hardBreak"), {});
        pos += 1;
      } else if (part.startsWith("*")) {
        t.insert(pos, part.slice(1, -1), { bold: true });
        pos += part.length - 2;
      } else {
        t.insert(pos, part, {});
        pos += part.length;
      }
    }
  }
  return tops;
}

const EMBED_SHAPES: Record<string, Array<{ wrap?: string[]; lines: string[] }>> = {
  "plain paragraph, no break": [{ lines: ["abc"] }],
  "leading, trailing and doubled breaks": [{ lines: ["|a||b|"] }],
  "marks around breaks": [{ lines: ["*x*|y*z*|w"] }],
  "only a break": [{ lines: ["|"] }],
  "many paragraphs": Array.from({ length: 300 }, (_, i) => ({ lines: [`p${i}|q${i}`] })),
  "blockquote with many paragraphs": [
    {
      wrap: ["blockquote"],
      lines: Array.from({ length: 300 }, (_, i) => (i % 3 ? `a${i}` : `a${i}|b`)),
    },
  ],
  "list items": Array.from({ length: 200 }, (_, i) => ({
    wrap: ["bulletList", "listItem"],
    lines: [`*i${i}*|t${i}`, "plain"],
  })),
  "one paragraph, 400 breaks": [
    { lines: [Array.from({ length: 400 }, (_, i) => `l${i}`).join("|")] },
  ],
};

describe("durable oracles (#2610): new code is byte-identical to the pre-#2610 code", () => {
  const txtInputs: Array<[string, string]> = [
    ...TXT_EDGES.map((s): [string, string] => [`edge ${JSON.stringify(s)}`, s]),
    ...corpusFiles(".md").map((f): [string, string] => [
      `corpus ${f}`,
      readFileSync(path.join(CORPUS_DIR, f), "utf-8"),
    ]),
    [
      "bulk mixed lines",
      rep(N, (i) => (i % 5 === 0 ? "\n" : i % 7 === 0 ? `# h${i}\n` : `line ${i}\n`)),
    ],
  ];

  it.each(txtInputs)("populateYDoc: %s (fresh and over existing content)", (_name, input) => {
    for (const before of [undefined, "# old\n\nold body\n## x"]) {
      const run = (populate: (doc: Y.Doc, text: string) => void) => {
        const doc = freshDoc();
        if (before !== undefined) withInternal(doc, () => populate(doc, before));
        withInternal(doc, () => populate(doc, input));
        return Y.encodeStateAsUpdate(doc);
      };
      expect(run(populateYDoc)).toEqual(run(legacyPopulateYDoc));
    }
  });

  it.each(Object.entries(EMBED_SHAPES))("normalizeHardBreaks: %s", (_name, blocks) => {
    const run = (normalize: (els: Y.XmlElement[]) => void) => {
      const doc = freshDoc();
      withInternal(doc, () => normalize(buildEmbedShape(doc, blocks)));
      return Y.encodeStateAsUpdate(doc);
    };
    const legacy = run((els) => {
      for (const el of els) legacyNormalizeElement(el);
    });
    expect(run(normalizeHardBreaks)).toEqual(legacy);
  });

  it("normalizeHardBreaks: a Y.XmlHook child is skipped, as the index loop skipped it", () => {
    const run = (normalize: (els: Y.XmlElement[]) => void) => {
      const doc = freshDoc();
      withInternal(doc, () => {
        const quote = new Y.XmlElement("blockquote");
        const para = new Y.XmlElement("paragraph");
        doc.getXmlFragment("default").insert(0, [quote]);
        const hook = () => new Y.XmlHook("widget") as unknown as Y.XmlElement;
        quote.insert(0, [hook(), para, hook()]);
        const [a, b] = [new Y.XmlText(), new Y.XmlText()];
        para.insert(0, [a, hook(), b, hook()]);
        for (const t of [a, b]) {
          t.insert(0, "x");
          t.insertEmbed(1, new Y.XmlElement("hardBreak"));
          t.insert(2, "y");
        }
        normalize([quote]);
      });
      return Y.encodeStateAsUpdate(doc);
    };
    const legacy = run((els) => {
      for (const el of els) legacyNormalizeElement(el);
    });
    expect(run(normalizeHardBreaks)).toEqual(legacy);
  });
});
