/**
 * Whitespace at the edge of a bold, italic or struck run is written outside it.
 * Double-clicking a word on Windows selects the space after it, so Ctrl+B used
 * to save `**target&#x20;**&#x77;ord`.
 */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { loadMarkdown, saveMarkdown } from "../../../src/server/file-io/markdown.js";
import { extractText } from "../../../src/server/mcp/document-model.js";

type Run = [text: string, ...marks: string[]];
type Block = "paragraph" | "heading" | "tableCell";

/** One block of `runs`, built directly, because parsing would trim the spaces under test. */
function docWith(runs: Run[], block: Block = "paragraph"): Y.Doc {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment("default");
  let host: Y.XmlFragment = fragment;
  const nest = (name: string) => {
    const el = new Y.XmlElement(name);
    host.insert(host.length, [el]);
    return el;
  };
  if (block === "tableCell") {
    const table = nest("table");
    host = table;
    const header = nest("tableRow");
    host = header;
    host = nest("tableHeader");
    nest("paragraph").insert(0, [new Y.XmlText("head")]);
    host = table;
    host = nest("tableRow");
    host = nest("tableCell");
  }
  const el = nest(block === "heading" ? "heading" : "paragraph");
  if (block === "heading") el.setAttribute("level", 2 as never);
  const text = new Y.XmlText();
  el.insert(0, [text]);
  for (const [value, ...marks] of runs) {
    text.insert(
      text.length,
      value,
      Object.fromEntries(
        ["bold", "italic", "strike", "link"].map((mark) => [
          mark,
          marks.includes(mark) ? (mark === "link" ? { href: "https://a.test" } : {}) : null,
        ]),
      ),
    );
  }
  return doc;
}

function save(runs: Run[], block?: Block) {
  const doc = docWith(runs, block);
  const markdown = saveMarkdown(doc);
  const reloaded = new Y.Doc();
  loadMarkdown(reloaded, markdown);
  return {
    markdown,
    text: extractText(doc),
    reloadedText: extractText(reloaded),
    again: saveMarkdown(reloaded),
  };
}

describe("whitespace at the edge of a marked run", () => {
  it.each<[string, Run[], string]>([
    ["after a bold word", [["a "], ["target ", "bold"], ["word"]], "a **target** word\n"],
    ["before it", [["a"], [" target", "bold"], [" word"]], "a **target** word\n"],
    ["both sides", [["a"], [" b ", "italic"], ["c"]], "a *b* c\n"],
    ["strikethrough", [["foo ", "strike"], ["bar"]], "~~foo~~ bar\n"],
    ["nested marks", [["a "], ["b ", "bold", "italic"], ["c"]], "a ***b*** c\n"],
    [
      "bold inside a link",
      [
        ["a ", "bold", "link"],
        ["b", "link"],
      ],
      "[**a** b](https://a.test)\n",
    ],
    ["a run of only spaces", [["a"], [" ", "bold"], ["b"]], "a b\n"],
  ])("%s", (_name, runs, expected) => {
    const result = save(runs);
    expect(result.markdown).toBe(expected);
    expect(result.reloadedText).toBe(result.text);
    expect(result.again).toBe(expected);
  });

  it("works in a heading and inside a table cell", () => {
    const runs: Run[] = [["a "], ["target ", "bold"], ["word"]];
    expect(save(runs, "heading").markdown).toBe("## a **target** word\n");
    expect(save(runs, "tableCell").markdown).toContain("| a **target** word |");
  });

  it.each<[string, Run[]]>([
    ["at the end", [["a "], ["target ", "bold"]]],
    ["at the start", [[" lead", "bold"], [" b"]]],
    ["inside nested marks", [["a "], ["b", "bold"], ["c ", "bold", "italic"]]],
    [
      "as a run of its own",
      [
        ["a", "link"],
        ["  ", "bold"],
      ],
    ],
  ])("keeps a table cell's edge space %s, which a reader would trim", (_name, runs) => {
    const result = save(runs, "tableCell");
    expect(result.reloadedText).toBe(result.text);
    expect(result.again).toBe(result.markdown);
  });

  it("gives up a table cell's edge space rather than its strikethrough", () => {
    expect(save([["a "], ["foo ", "strike"]], "tableCell").markdown).toContain("~~foo~~");
  });

  it("leaves a newline inside the run, where it cannot become a blank line", () => {
    for (const runs of [
      [["d\n", "bold"]],
      [["d\n"], ["\ne", "bold"]],
      [["foo\n", "bold"], ["bar"]],
    ] satisfies Run[][]) {
      const result = save(runs);
      expect(result.reloadedText).toBe(result.text);
      expect(result.again).toBe(result.markdown);
    }
  });

  // Every marked run is followed by a plain one: marks that touch with nothing
  // between them (`**a***b*`) are ambiguous Markdown whatever the spaces do.
  it("keeps the text of any mix of runs", () => {
    let seed = 7;
    const pick = <T>(items: readonly T[]): T => {
      seed = (seed * 48271) % 2147483647;
      return items[seed % items.length];
    };
    const values = ["a", " ", "a ", " a", " a ", "b\u00a0", "- c", "  ", "1. d", "a b"];
    const marks = [[], ["bold"], ["italic"], ["bold", "italic"], ["link"], ["bold", "link"]];
    for (let i = 0; i < 1500; i++) {
      const runs = Array.from(
        { length: pick([1, 2, 3, 4]) },
        (_, at): Run => [pick(values), ...(at % 2 ? [] : pick(marks))],
      );
      const block = pick(["paragraph", "heading", "tableCell"] as const);
      // Plain text at both ends: a table cell trims its own edge spaces anyway.
      const result = save([["z"], ...runs, ["z"]], block);
      expect(result.reloadedText, JSON.stringify([block, runs, result.markdown])).toBe(result.text);
    }
  });
});
