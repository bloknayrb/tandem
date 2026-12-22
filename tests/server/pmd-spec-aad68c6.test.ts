/**
 * Portable Markdown, spec c535290..aad68c6: struck text (e097755), boxes on
 * list items (6b090c2, aad68c6) and table rows without a pipe at each end
 * (51172ab). One test per changed rule, read and saved; the CommonMark
 * examples run in pmd-commonmark.test.ts.
 */
import type { Blockquote, List, ListItem, Paragraph, PhrasingContent, Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { parseBody } from "../../src/server/file-io/pmd/blocks.js";
import { PMD_SPEC_COMMIT } from "../../src/server/file-io/pmd/container.js";
import { loadPmd, savePmd } from "../../src/server/file-io/pmd/file.js";
import { newReport, writeBlock } from "../../src/server/file-io/pmd/write.js";
import { parseInlines } from "../../src/shared/pmd/inlines.js";
import { opensTable, parseTableLines } from "../../src/shared/pmd/table.js";

function file(body: string): string {
  return `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n%PMD:end\n`;
}

function bodyOf(text: string): string {
  return text.split("%PMD:body\n")[1].split("\n%PMD:end")[0];
}

/** The file read as the editor holds it, after a trip through the Y.Doc. */
function editorTree(text: string): Root {
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(text).tree);
  return yDocToMdast(doc);
}

/** Save `body` after `edit` changes the editor's tree; the saved body. */
function saved(body: string, edit: (tree: Root) => void): string {
  const text = file(body);
  const tree = editorTree(text);
  edit(tree);
  return bodyOf(savePmd(text, tree).text);
}

function types(nodes: readonly PhrasingContent[]): string[] {
  return nodes.map((n) => n.type);
}

function itemsOf(body: string): ListItem[] {
  return (parseBody(body).blocks[0].node as List).children;
}

function firstList(tree: Root): List {
  return tree.children.find((n) => n.type === "list") as List;
}

describe("PMD spec pin", () => {
  it("follows spec aad68c6", () => {
    expect(PMD_SPEC_COMMIT).toBe("aad68c6774784d691399dc9e8d56916895a8176b");
  });
});

describe("struck text (SPEC 3.3, e097755)", () => {
  it("reads a run of two tildes or of one on each side as struck text", () => {
    expect(types(parseInlines("a ~~b~~ and ~c~ d").nodes)).toEqual([
      "text",
      "delete",
      "text",
      "delete",
      "text",
    ]);
  });

  it("reads three tildes or more, and runs that pair with none, as text", () => {
    expect(types(parseInlines("~~~a~~~").nodes)).toEqual(["text"]);
    expect(types(parseInlines("~~a~").nodes)).toEqual(["text"]);
  });

  it("opens and closes where asterisks can, inside a word too", () => {
    expect(types(parseInlines("a~~b~~c").nodes)).toEqual(["text", "delete", "text"]);
    expect(types(parseInlines("a ~~ b~~").nodes)).toEqual(["text"]);
  });

  it("reads as GitHub's strikethrough does over tildes, letters, spaces and punctuation", () => {
    // Not with asterisks: GitHub's extension in micromark (remark-gfm) stops
    // `~` counting as punctuation beside a `*`, which CommonMark (and the
    // spec) keep.
    const alphabet = ["a", "~", "~~", " ", "!", "b c"];
    let seed = 7;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const gfm = unified().use(remarkParse).use(remarkGfm);
    // Adjacent text runs joined, as each parser splits them its own way.
    const merged = (nodes: PhrasingContent[]): PhrasingContent[] =>
      nodes.reduce<PhrasingContent[]>((out, n) => {
        const last = out[out.length - 1];
        if (n.type === "text" && last?.type === "text") last.value += n.value;
        else out.push(n.type === "delete" ? { ...n, children: merged(n.children) } : { ...n });
        return out;
      }, []);
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const html = (nodes: PhrasingContent[]): string =>
      nodes
        .map((n) =>
          n.type === "text"
            ? esc(n.value)
            : n.type === "delete"
              ? `<del>${html(n.children)}</del>`
              : `?${n.type}`,
        )
        .join("");
    for (let k = 0; k < 2000; k++) {
      let mid = "";
      const len = 1 + Math.floor(next() * 8);
      for (let i = 0; i < len; i++) mid += alphabet[Math.floor(next() * alphabet.length)];
      const source = `x${mid}x`;
      const para = gfm.parse(source).children[0] as Paragraph;
      const want = html(merged(para.children));
      expect(html(merged(parseInlines(source).nodes as PhrasingContent[])), source).toBe(want);
    }
  });

  it("saves struck text as `~~`, and an unedited file byte for byte", () => {
    const body = "Keep ~this~ and ~~that~~.";
    expect(savePmd(file(body), editorTree(file(body))).text).toBe(file(body));
    const out = saved("Plain words here.", (tree) => {
      const p = tree.children[0] as Paragraph;
      p.children = [
        { type: "text", value: "Plain " },
        { type: "delete", children: [{ type: "text", value: "words" }] },
        { type: "text", value: " here." },
      ];
    });
    expect(out).toBe("Plain ~~words~~ here.");
  });

  it("escapes a tilde that is text, so it cannot strike on reading", () => {
    const out = saved("x", (tree) => {
      (tree.children[0] as Paragraph).children = [{ type: "text", value: "~a~" }];
    });
    expect(out).toBe("\\~a\\~");
    expect(types((parseBody(out).blocks[0].node as Paragraph).children)).toEqual(["text"]);
  });
});

describe("boxes (SPEC 3.1, 6b090c2 and aad68c6)", () => {
  it("reads `[ ]`, `[x]` and `[X]` at an item's start as a box", () => {
    const items = itemsOf("- [ ] a\n- [x] b\n- [X] c\n- d");
    expect(items.map((i) => i.checked ?? null)).toEqual([false, true, true, null]);
    expect(((items[0].children[0] as Paragraph).children[0] as { value: string }).value).toBe("a");
  });

  it("needs a space, a tab or the line's end after the box", () => {
    expect(itemsOf("- [x]a")[0].checked ?? null).toBeNull();
    expect(itemsOf("- [x]")[0].checked).toBe(true);
    expect(itemsOf("- [x]")[0].children).toEqual([]);
  });

  it("reads any text after a box as a paragraph", () => {
    const item = itemsOf("- [ ] # a")[0];
    expect(item.checked).toBe(false);
    expect(item.children.map((c) => c.type)).toEqual(["paragraph"]);
  });

  it("sets content under a box alone one column after the marker", () => {
    const item = itemsOf("- [x]\n  more")[0];
    expect(item.checked).toBe(true);
    expect(item.children.map((c) => c.type)).toEqual(["paragraph"]);
  });

  it("counts the column after a box alone in columns, a tab in the indent too", () => {
    // Inside the quote the line is `\t- [x]`: the tab reaches column 2, the
    // marker ends at 3, so the content column is 4 and `more` (at 3) is not in the item.
    const quote = parseBody("> \t- [x]\n>    more").blocks[0].node as Blockquote;
    expect(quote.children.map((c) => c.type)).toEqual(["list", "paragraph"]);
    expect((quote.children[0] as List).children[0].children).toEqual([]);
  });

  it("lays typed text under a box alone after a tab-indented marker by columns", () => {
    const out = saved("> \t- [x]\n> \t- z", (tree) => {
      const item = ((tree.children[0] as Blockquote).children[0] as List).children[0];
      item.spread = true;
      item.children = [
        { type: "paragraph", children: [{ type: "text", value: "a" }] },
        { type: "paragraph", children: [{ type: "text", value: "b" }] },
      ];
    });
    const quote = parseBody(out).blocks[0].node as Blockquote;
    const item = (quote.children[0] as List).children[0];
    expect(item.checked).toBe(true);
    expect(item.children.map((c) => c.type)).toEqual(["paragraph", "paragraph"]);
  });

  it("does not count the box toward the content column", () => {
    const item = itemsOf("- [ ] a\n  - b")[0];
    expect(item.children.map((c) => c.type)).toEqual(["paragraph", "list"]);
  });

  it("saves an unedited list of boxes byte for byte", () => {
    const body = "- [ ] a\n- [X] b\n-  [x]\tc\n- [x]\n  d";
    expect(savePmd(file(body), editorTree(file(body))).text).toBe(file(body));
  });

  it("ticks, unticks and removes a box, keeping the rest of the line", () => {
    const tick = saved("- [ ] a\n- [X] b\n- [x] c", (tree) => {
      const items = firstList(tree).children;
      items[0].checked = true;
      items[1].checked = false;
      items[2].checked = null;
    });
    expect(tick).toBe("- [x] a\n- [ ] b\n- c");
  });

  it("puts a space back between a marker kept alone on its line and a new box", () => {
    const inline = saved("-\n  a", (tree) => {
      firstList(tree).children[0].checked = true;
    });
    expect(inline).toBe("- [x] a");
    const empty = saved("-\n- b", (tree) => {
      firstList(tree).children[0].checked = false;
    });
    expect(empty).toBe("- [ ]\n- b");
  });

  it("lays text typed after a box that stood alone at the marker's own width", () => {
    const out = saved("-   [x]\n- z", (tree) => {
      const item = firstList(tree).children[0];
      item.spread = true;
      item.children = [
        { type: "paragraph", children: [{ type: "text", value: "a" }] },
        { type: "paragraph", children: [{ type: "text", value: "b" }] },
      ];
    });
    const item = itemsOf(out)[0];
    expect(item.checked).toBe(true);
    expect(item.children.map((c) => c.type)).toEqual(["paragraph", "paragraph"]);
  });

  it("lays an item's content at the marker's width once a box that stood alone is removed", () => {
    const out = saved("-   [x]\n  a\n\n  b", (tree) => {
      firstList(tree).children[0].checked = null;
    });
    const item = itemsOf(out)[0];
    expect(item.checked ?? null).toBeNull();
    expect(item.children.map((c) => c.type)).toEqual(["paragraph", "paragraph"]);
  });

  it("counts a tab after the marker by its column when a box that stood alone moves", () => {
    const typed = saved("-\t[x]\n- z", (tree) => {
      const item = firstList(tree).children[0];
      item.spread = true;
      item.children = [
        { type: "paragraph", children: [{ type: "text", value: "a" }] },
        { type: "paragraph", children: [{ type: "text", value: "b" }] },
      ];
    });
    expect(itemsOf(typed)[0].children.map((c) => c.type)).toEqual(["paragraph", "paragraph"]);
    const removed = saved("-\t[x]\n  a\n\n  b", (tree) => {
      firstList(tree).children[0].checked = null;
    });
    const item = itemsOf(removed)[0];
    expect(item.checked ?? null).toBeNull();
    expect(item.children.map((c) => c.type)).toEqual(["paragraph", "paragraph"]);
  });

  it("keeps the content of a renumbered item with a box alone one column after the marker", () => {
    const out = saved("1.  [x]\n      - y\n2. z", (tree) => {
      const list = firstList(tree);
      list.children.unshift({
        type: "listItem",
        spread: false,
        children: [{ type: "paragraph", children: [{ type: "text", value: "new" }] }],
      });
    });
    expect(out).toBe("1.  new\n2.  [x]\n      - y\n3. z");
  });

  it("writes a box on an item that had none", () => {
    const out = saved("- a\n- b", (tree) => {
      firstList(tree).children[1].checked = false;
    });
    expect(out).toBe("- a\n- [ ] b");
  });

  it("writes a new boxed item afresh, its first paragraph on the box's line", () => {
    const list: List = {
      type: "list",
      ordered: false,
      spread: false,
      children: [
        {
          type: "listItem",
          checked: true,
          spread: false,
          children: [{ type: "paragraph", children: [{ type: "text", value: "done" }] }],
        },
        {
          type: "listItem",
          checked: false,
          spread: false,
          children: [{ type: "code", value: "x", lang: null }],
        },
      ],
    };
    const lines = writeBlock(list, newReport());
    expect(lines).toEqual(["- [x] done", "- [ ]", "  ```", "  x", "  ```"]);
    const read = (parseBody(lines.join("\n")).blocks[0].node as List).children;
    expect(read.map((i) => i.checked)).toEqual([true, false]);
  });

  it("writes afresh an item that lost its box when its text would read as a heading", () => {
    const out = saved("- [ ] # a", (tree) => {
      firstList(tree).children[0].checked = null;
    });
    expect(out).not.toBe("- # a");
    const item = itemsOf(out)[0];
    expect(item.checked ?? null).toBeNull();
    expect(item.children.map((c) => c.type)).toEqual(["paragraph"]);
  });

  it("keeps `[x]` before a soft line end from reading as a box", () => {
    const out = saved("- see [x]\n  more\n\n[x]: /u", (tree) => {
      const p = firstList(tree).children[0].children[0] as Paragraph;
      p.children = [
        { type: "html", value: "[x]" },
        { type: "text", value: "\nmore" },
      ];
    });
    expect(out.split("\n")[0]).toBe("- [x][]");
    expect(itemsOf(out)[0].checked ?? null).toBeNull();
  });

  it("removes a box before text that would read as a definition without it", () => {
    const out = saved("- [ ] [foo]: /u\n\n[foo]: /x", (tree) => {
      firstList(tree).children[0].checked = null;
    });
    const item = itemsOf(out)[0];
    expect(item.checked ?? null).toBeNull();
    expect(item.children.map((c) => c.type)).toEqual(["paragraph"]);
  });

  it("keeps a link by reference `[x]` at an item's start from reading as a box", () => {
    const out = saved("- [x] text\n- see\n\n[x]: /u", (tree) => {
      const items = firstList(tree).children;
      items[0].checked = null;
      const p = items[0].children[0] as Paragraph;
      p.children = [
        { type: "html", value: "[x]" },
        { type: "text", value: " edited" },
      ];
    });
    expect(out.split("\n")[0]).toBe("- [x][] edited");
    expect(itemsOf(out)[0].checked ?? null).toBeNull();
  });
});

describe("table rows without edge pipes (SPEC 3.1, 51172ab)", () => {
  it("reads them as a table, which is not valid PMD (bad-table)", () => {
    const r = parseBody("a | b\n--|--\n1 | 2");
    expect(r.blocks[0].node).toMatchObject({ type: "html", value: "a | b\n--|--\n1 | 2" });
    expect(r.issues.map((i) => i.code)).toEqual(["bad-table", "bad-table", "bad-table"]);
  });

  it("ends a table at a line that starts a block", () => {
    const r = parseBody("| a |\n|---|\n| 1 |\n# h");
    expect(r.blocks.map((b) => b.node.type)).toEqual(["table", "heading"]);
  });

  it("goes on over a line with no pipe, as a row (bad-table)", () => {
    const r = parseBody("| a |\n|---|\nloose");
    expect(r.blocks.map((b) => b.node.type)).toEqual(["html"]);
    expect(r.issues.map((i) => `${i.line}:${i.code}`)).toEqual(["3:bad-table"]);
  });

  it("needs a pipe that is not escaped in the row above the delimiter row", () => {
    expect(parseBody("a \\| b\n|-").blocks.map((b) => b.node.type)).toEqual(["paragraph"]);
    expect(parseBody("a \\| b\n|-").issues).toEqual([]);
  });

  it("trims a row by spaces and tabs only, as GitHub does", () => {
    expect(parseTableLines(["\u00A0| a |", "|---|"]).delimiterAt).toBe(-1);
    expect(parseTableLines(["  | a |", "|---|"]).delimiterAt).toBe(1);
  });

  it("reads a no-break space after the last pipe as a cell, so the row is open", () => {
    expect(parseTableLines(["| a |", "|---|", "| 1 |\u00A0"]).badRows).toEqual([2]);
    expect(parseTableLines(["| a |", "|---|\u00A0", "| 1 |"]).badRows).toEqual([1]);
    expect(parseTableLines(["| a |", "|---|", "| 1 | "]).badRows).toEqual([]);
  });

  it("reads a row with no pipe as one cell, never as a row id", () => {
    expect(parseTableLines(["| a |", "|---|", "{#dup}"]).ids).toEqual([]);
    expect(parseTableLines(["| a |", "|---|", "| 1 | {#row}"]).ids).toEqual(["row"]);
  });

  it("tells a table's opening rows without parsing a cell", () => {
    expect(opensTable("a | b\n--|--\n1 | 2")).toBe(true);
    expect(opensTable("| a |\n|---|")).toBe(true);
    // Several header rows (kept raw by the editor).
    expect(opensTable("| h1 |\n| h2 |\n|---|\n| 1 |")).toBe(true);
    expect(opensTable("a \\| b\n|-")).toBe(false);
    expect(opensTable("a | b\n--")).toBe(false);
    expect(opensTable("a | b\ntext\n--|--")).toBe(false);
    expect(opensTable("a | b")).toBe(false);
    // Header rows above the one next to the delimiter row are closed, as the reader asks.
    expect(opensTable("x | y\n| a | b |\n|--|--|")).toBe(false);
    expect(opensTable("| x | y |\na | b\n--|--")).toBe(true);
  });

  it("starts no table on a lazy line", () => {
    const r = parseBody("> quote\na | b\n--|--");
    expect(r.blocks.map((b) => b.node.type)).not.toContain("table");
    expect(r.issues.map((i) => i.code)).not.toContain("bad-table");
  });

  it("escapes a paragraph line that would read as a delimiter row", () => {
    const out = saved("a\n\nb", (tree) => {
      (tree.children[0] as Paragraph).children = [
        { type: "text", value: "x | y" },
        { type: "break" },
        { type: "text", value: "--|--" },
      ];
    });
    expect(parseBody(out).blocks.map((b) => b.node.type)).toEqual(["paragraph", "paragraph"]);
  });

  it("parts a table from a quote or list above it in a tight item", () => {
    const table = {
      type: "table",
      align: [null],
      children: [
        {
          type: "tableRow",
          children: [{ type: "tableCell", children: [{ type: "text", value: "a" }] }],
        },
        {
          type: "tableRow",
          children: [{ type: "tableCell", children: [{ type: "text", value: "1" }] }],
        },
      ],
    } as unknown as Root["children"][number];
    for (const first of [
      {
        type: "blockquote",
        children: [{ type: "paragraph", children: [{ type: "text", value: "q" }] }],
      },
      {
        type: "list",
        ordered: false,
        spread: false,
        children: [
          {
            type: "listItem",
            spread: false,
            children: [{ type: "paragraph", children: [{ type: "text", value: "n" }] }],
          },
        ],
      },
    ]) {
      const out = saved("- x", (tree) => {
        firstList(tree).children[0].children = [first as never, table as never];
      });
      const item = itemsOf(out)[0];
      expect(
        item.children.map((c) => c.type),
        out,
      ).toEqual([first.type, "table"]);
    }
  });

  it("parts a paragraph from a table above it with a blank line", () => {
    const out = saved("| a |\n|---|\n| 1 |\n\nafter", (tree) => {
      (tree.children[1] as Paragraph).children = [{ type: "text", value: "after, edited" }];
    });
    expect(out).toBe("| a |\n|---|\n| 1 |\n\nafter, edited");
  });
});
