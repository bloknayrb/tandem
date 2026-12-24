/**
 * What the edit tools record for "Review the AI's direct edits", driven through
 * the registered tools: after any edits, undoing the records must give back
 * exactly the document the user had.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { extractText, registerDocumentTools } from "../../src/server/mcp/document.js";
import { Y_MAP_DIRECT_EDITS } from "../../src/shared/constants.js";
import { blocksJson, locate } from "../../src/shared/direct-edits/locate.js";
import {
  directEditsOf,
  MAX_DIRECT_EDIT_BYTES,
  plainText,
  readDirectEdit,
} from "../../src/shared/direct-edits/record.js";
import { withBrowser, withMcp } from "../../src/shared/origins.js";
import {
  bodySignature,
  setReviewDirectEdits,
  signatureWithEditsUndone,
} from "../helpers/direct-edits.js";
import { clearOpenDocs, setupMarkdownDoc } from "../helpers/doc-service.js";
import { parseResult, setupMcpServer } from "../helpers/mcp-harness.js";
import { ownershipTestDispatch } from "../helpers/ownership-caller.js";

let client: Client;
let close: (() => Promise<void>) | undefined;
let n = 0;

beforeEach(async () => {
  clearOpenDocs();
  setReviewDirectEdits(true);
  ({ client, close } = await setupMcpServer([registerDocumentTools], {
    dispatch: ownershipTestDispatch,
  }));
});

afterEach(async () => {
  setReviewDirectEdits(false);
  await close?.();
  close = undefined;
});

const open = (md: string) => setupMarkdownDoc(`direct-edits-${n++}`, md);

async function call(name: string, args: Record<string, unknown>) {
  const parsed = parseResult(await client.callTool({ name, arguments: args }));
  expect(parsed.error, JSON.stringify(parsed)).toBe(false);
}

function at(doc: Y.Doc, needle: string): number {
  const index = extractText(doc).indexOf(needle);
  expect(index, needle).toBeGreaterThanOrEqual(0);
  return index;
}

async function edit(doc: Y.Doc, target: string, newText: string) {
  const from = at(doc, target);
  await call("tandem_edit", { from, to: from + target.length, newText });
}

const editList = (doc: Y.Doc, item: string, rest: Record<string, unknown>) =>
  call("tandem_editList", { at: at(doc, item), ...rest });

describe("recording direct edits", () => {
  it("records nothing unless the option is stored as true", async () => {
    const doc = open("one two three");
    for (const value of [false, "true", 1, undefined]) {
      setReviewDirectEdits(value);
      await edit(doc, "two", "2");
      await edit(doc, "2", "two");
    }
    expect(directEditsOf(doc)).toEqual([]);
  });

  const cases: [string, string, (doc: Y.Doc) => Promise<void>, number][] = [
    ["a replacement", "one two three", (d) => edit(d, "two", "2"), 1],
    [
      "a replacement of formatted text",
      "one **two** [three](https://x.y)",
      (d) => edit(d, "two three", "2"),
      1,
    ],
    ["a deletion", "one two three", (d) => edit(d, "two ", ""), 1],
    ["a whole paragraph's text", "one\n\ntwo\n\nthree", (d) => edit(d, "two", ""), 1],
    [
      "an insertion",
      "one three",
      (_d) => call("tandem_edit", { from: 4, to: 4, newText: "two " }),
      1,
    ],
    [
      "an edit across paragraphs",
      "# T\n\none two\n\nthree four\n\nfive",
      (d) => edit(d, "two\nthree", "2"),
      1,
    ],
    [
      "two edits side by side",
      "one two three",
      async (d) => {
        await edit(d, "one", "1");
        await edit(d, "two", "2");
      },
      2,
    ],
    [
      "edits that overlap",
      "one two three four",
      async (d) => {
        await edit(d, "two three", "2 3");
        await edit(d, "one 2", "1");
        await edit(d, "3 fo", "xx");
      },
      1,
    ],
    [
      "a deletion next to a replacement",
      "one two three",
      async (d) => {
        await edit(d, "two", "2");
        await edit(d, "one ", "");
      },
      1,
    ],
    [
      "an edit across blocks that hold earlier edits",
      "one two\n\nthree four\n\nfive",
      async (d) => {
        await edit(d, "one", "1");
        await edit(d, "four", "4");
        await edit(d, "two\nthree", "x");
        await edit(d, "x", "y");
      },
      1,
    ],
    [
      "ticking a box",
      "- [ ] one\n- [ ] two",
      (d) => editList(d, "two", { op: "setChecked", checked: true }),
      1,
    ],
    ["removing an item", "- one\n- two\n- three", (d) => editList(d, "two", { op: "remove" }), 1],
    [
      "removing items one after the other",
      "- one\n- two\n- three\n- four",
      async (d) => {
        await editList(d, "two", { op: "remove" });
        await editList(d, "three", { op: "remove" });
        await editList(d, "one", { op: "remove" });
      },
      1,
    ],
    [
      "removing a list's only item",
      "one\n\n- two\n\nthree",
      (d) => editList(d, "two", { op: "remove" }),
      1,
    ],
    [
      "removing the only nested item",
      "- one\n  - two\n- three",
      (d) => editList(d, "two", { op: "remove" }),
      1,
    ],
    [
      "adding items, then changing one",
      "- one\n- two",
      async (d) => {
        await editList(d, "one", { op: "insertAfter", markdown: "- new\n- newer" });
        await edit(d, "newer", "newest");
      },
      1,
    ],
    [
      "changing an item, then removing it",
      "- one\n- two\n- three",
      async (d) => {
        await edit(d, "two", "2");
        await editList(d, "2", { op: "remove" });
      },
      1,
    ],
    ["appending", "one", () => call("tandem_appendContent", { content: "## Two\n\n- three" }), 1],
    [
      "appending to an empty document",
      "",
      () => call("tandem_appendContent", { content: "one" }),
      1,
    ],
    ["an edit in a table cell", "| a | b |\n| - | - |\n| c | d |", (d) => edit(d, "c", "see"), 1],
  ];

  it.each(cases)("undoes %s", async (_name, md, run, count) => {
    const doc = open(md);
    const original = bodySignature(doc);
    await run(doc);
    expect(bodySignature(doc)).not.toBe(original);
    const records = directEditsOf(doc);
    expect(records).toHaveLength(count);
    for (const record of records) expect(locate(doc, record)).not.toBeNull();
    expect(signatureWithEditsUndone(doc)).toBe(original);
  });

  it("drops the record when a later edit restores the original", async () => {
    const doc = open("one two three");
    await edit(doc, "two", "2");
    await edit(doc, "2", "two");
    expect(directEditsOf(doc)).toEqual([]);
  });

  it("lists an edit too large to keep, without its text", async () => {
    const doc = open("one two");
    await edit(doc, "two", "x".repeat(MAX_DIRECT_EDIT_BYTES));
    const [record] = directEditsOf(doc);
    expect(record).toMatchObject({ before: null, after: [] });
    expect(locate(doc, record)).toBeNull();
  });
});

describe("finding an edit again", () => {
  /** Replace one text block's text as Enter, a join or a reload does: new Yjs items. */
  function rewriteBlock(doc: Y.Doc, index: number, md: string) {
    const other = open(md);
    const fragment = doc.getXmlFragment("default");
    const node = other.getXmlFragment("default").get(0) as Y.XmlElement;
    withBrowser(doc, () => {
      fragment.delete(index, 1);
      fragment.insert(index, [node.clone() as Y.XmlElement]);
    });
  }

  async function edited(md: string, target: string, newText: string) {
    const doc = open(md);
    await edit(doc, target, newText);
    return { doc, record: directEditsOf(doc)[0] };
  }

  const textAt = (doc: Y.Doc, record: Parameters<typeof locate>[1]) => {
    const place = locate(doc, record);
    if (!place) return null;
    const json = blocksJson(doc.getXmlFragment("default"), place.path[0], place.path[0] + 1);
    return plainText(json ?? []).slice(place.from, place.to);
  };

  it("follows the text when its block was re-created", async () => {
    const { doc, record } = await edited("one two three\n\nlast", "two", "2 and a bit more");
    rewriteBlock(doc, 0, "one 2 and a bit more three");
    expect(textAt(doc, record)).toBe("2 and a bit more");
  });

  it("gives up when the user changed the text", async () => {
    const { doc, record } = await edited("one two three", "two", "2 and a bit more");
    rewriteBlock(doc, 0, "one 2 and a lot more three");
    expect(locate(doc, record)).toBeNull();
  });

  it("gives up between two copies", async () => {
    const { doc, record } = await edited("one two three\n\nx", "two", "2 and a bit more");
    rewriteBlock(doc, 0, "one 2 and a bit more three");
    rewriteBlock(doc, 1, "one 2 and a bit more three");
    expect(locate(doc, record)).toBeNull();
  });

  it("never puts a deletion back twice", async () => {
    const { doc, record } = await edited("one two three", "two ", "");
    expect(locate(doc, record)).not.toBeNull();
    rewriteBlock(doc, 0, "one two three");
    expect(locate(doc, record)).toBeNull();
  });
});

describe("searching a long paragraph", () => {
  it("does not read it again for every character", async () => {
    const doc = open(`one two ${"lorem ipsum ".repeat(8_000)}`);
    await edit(doc, "two ", "");
    const [{ anchors: _dead, ...record }] = directEditsOf(doc);
    const start = performance.now();
    expect(locate(doc, record)).not.toBeNull();
    expect(locate(doc, { ...record, prev: "nowhere" })).toBeNull();
    // It took 2 s when every offset rebuilt the text; it takes a few ms.
    expect(performance.now() - start).toBeLessThan(500);
  });

  it("remembers whole characters around an edit", async () => {
    const doc = open(`ab\u{1F600}${"x".repeat(15)}two three`);
    await edit(doc, "two", "2");
    const [{ prev }] = directEditsOf(doc);
    expect(prev).toBe("x".repeat(15));
  });
});

describe("reading a stored record", () => {
  it("reads attributes that refuse to be a string", () => {
    const src = { toString: null, valueOf: null };
    const value = { ...good, after: [{ type: "image", attrs: { src } }] };
    const record = readDirectEdit("k", value);
    expect(record && locate(open("one"), record)).toBeNull();
  });

  const good = { kind: "inline", at: 1, before: [], after: [], prev: "", next: "" };

  it("takes the map key as the id", () => {
    expect(readDirectEdit("k", { ...good, id: "other" })?.id).toBe("k");
  });

  it.each([
    null,
    "x",
    [],
    { ...good, kind: "other" },
    { ...good, at: Number.NaN },
    { ...good, before: "text" },
    { ...good, after: [{ type: "text" }] },
    { ...good, after: [{ type: "paragraph", content: {} }] },
    { ...good, before: [{ type: "text", text: "x", marks: [null] }] },
    { ...good, prev: 3 },
  ])("refuses %j", (value) => {
    expect(readDirectEdit("k", value)).toBeNull();
  });

  it("does not let a broken entry in the map stop an edit", async () => {
    const doc = open("one two");
    withMcp(doc, () => {
      const map = doc.getMap(Y_MAP_DIRECT_EDITS);
      map.set("bad", { kind: "inline" });
      map.set("dead", {
        ...good,
        before: [{ type: "text", text: "x" }],
        anchors: { from: {}, to: 7 },
      });
    });
    await edit(doc, "two", "2");
    expect(extractText(doc)).toBe("one 2");
    expect(directEditsOf(doc)).toHaveLength(2);
  });
});
