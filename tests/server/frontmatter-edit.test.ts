/**
 * What Claude or a local model writes leaves a file's front matter as front
 * matter, or removes it whole (`judgeFrontmatterEdit`). Each path that stores a
 * rewrite is driven through its registered handler: `tandem_edit`, a
 * `tandem_comment` with `suggestedText`, `tandem_editAnnotation`, a reply's
 * suggestion, `propose_replacement`, `tandem_appendContent` and `tandem_editList`.
 */
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import { frontmatterOf, judgeFrontmatterEdit } from "../../src/server/file-io/frontmatter-doc.js";
import { loadMarkdown, saveMarkdown } from "../../src/server/file-io/markdown.js";
import { dispatch } from "../../src/server/local-model/tools.js";
import { registerAnnotationTools } from "../../src/server/mcp/annotations.js";
import { registerDocumentTools } from "../../src/server/mcp/document.js";
import { extractText } from "../../src/server/mcp/document-model.js";
import { getOrCreateDocument, removeDocument } from "../../src/server/yjs/provider.js";
import { Y_MAP_AUTHORSHIP } from "../../src/shared/constants.js";
import { frontmatterEnd } from "../../src/shared/frontmatter.js";
import type { Annotation } from "../../src/shared/types.js";
import { clearOpenDocs } from "../helpers/doc-service.js";
import { parseResult, setupMcpServer } from "../helpers/mcp-harness.js";
import { ownershipTestDispatch, registerTestCallerRecord } from "../helpers/ownership-caller.js";
import { mulberry32 } from "../helpers/prng.js";
import { getAnnotationsMap, makeMarkdownDoc } from "../helpers/ydoc-factory.js";

registerTestCallerRecord();

const FM = "---\ntitle: My Note\ntags: [a, b]\n---";
const L = FM.length;
type Stamp = { range: { from: number } };

let client: Client;
let close: (() => Promise<void>) | undefined;
let docIds: string[] = [];

function open(markdown = `${FM}\n\nBody text\n`): Y.Doc {
  const id = `fm-${docIds.length}`;
  docIds.push(id);
  const ydoc = getOrCreateDocument(id);
  loadMarkdown(ydoc, markdown);
  addDoc(id, { id, filePath: `/tmp/${id}.md`, format: "md", readOnly: false, source: "file" });
  setActiveDocId(id);
  return ydoc;
}

const call = async (name: string, args: Record<string, unknown>) =>
  parseResult(await client.callTool({ name, arguments: args }));

beforeEach(async () => {
  clearOpenDocs();
  ({ client, close } = await setupMcpServer([registerDocumentTools, registerAnnotationTools], {
    dispatch: ownershipTestDispatch,
  }));
});

afterEach(async () => {
  await close?.();
  close = undefined;
  clearOpenDocs();
  for (const id of docIds) removeDocument(id);
  docIds = [];
});

describe("tandem_edit", () => {
  it.each([
    ["before the opening fence", 0, 0, "Intro"],
    ["after the closing fence", L, L, "\n\nIntro"],
    ["a fence", 0, 3, "+++"],
    ["the closing fence", L - 3, L, ""],
    ["across its end into the body", 4, L + 5, "x"],
    ["the whole block for prose", 0, L, "Intro"],
    ["a second fence inside", 4, 4, "---\n"],
  ])("refuses %s and writes nothing", async (_name, from, to, newText) => {
    const doc = open();
    const before = saveMarkdown(doc);
    const res = await call("tandem_edit", { from, to, newText });
    expect(res).toMatchObject({
      error: true,
      code: "INVALID_RANGE",
      details: { reason: "frontmatter" },
    });
    expect(res.message).toContain(`insert at ${L + 1} or later`);
    expect(saveMarkdown(doc)).toBe(before);
  });

  it("changes a value, adds a line and replaces the whole block", async () => {
    const doc = open();
    const at = FM.indexOf("My Note");
    await call("tandem_edit", { from: at, to: at + 7, newText: "Other" });
    await call("tandem_edit", { from: 4, to: 4, newText: "date: 2026-01-02\n" });
    expect(saveMarkdown(doc)).toBe(
      "---\ndate: 2026-01-02\ntitle: Other\ntags: [a, b]\n---\n\nBody text\n",
    );
    const end = frontmatterOf(doc)?.text.length as number;
    await call("tandem_edit", { from: 0, to: end, newText: "---\na: 1\n---" });
    expect(saveMarkdown(doc)).toBe("---\na: 1\n---\n\nBody text\n");
  });

  it("points below a heading's prefix, where an edit is taken", async () => {
    open(`${FM}\n\n# Head\n`);
    const { message } = await call("tandem_edit", { from: 0, to: 0, newText: "x" });
    const at = Number(/insert at (\d+) or later/.exec(message)?.[1]);
    expect(at).toBe(L + 3);
    expect(await call("tandem_edit", { from: at, to: at, newText: "My " })).not.toHaveProperty(
      "error",
      true,
    );
  });

  it("writes at the start of the body, where the refusal points", async () => {
    const doc = open();
    await call("tandem_edit", { from: L + 1, to: L + 1, newText: "The " });
    expect(saveMarkdown(doc)).toBe(`${FM}\n\nThe Body text\n`);
  });

  it.each([
    ["a code block", "```js\nconst a = 1\n```"],
    ["a formula", "$$\nx^2\n$$"],
    ["a list", "- a\n- b"],
  ])("leaves %s below it what it is when it is removed", async (_name, block) => {
    const doc = open(`${FM}\n\n${block}\n`);
    const res = await call("tandem_edit", { from: 0, to: L + 1, newText: "" });
    expect(res).toMatchObject({ error: true, details: { reason: "frontmatter" } });
    expect(saveMarkdown(doc)).toBe(`${FM}\n\n${block}\n`);
    // What the refusal points to.
    expect(await call("tandem_edit", { from: 0, to: L, newText: "" })).toMatchObject({
      error: false,
    });
    expect(saveMarkdown(doc).trim()).toBe(block);
  });

  it("removes it whole, with or without the line break after it", async () => {
    for (const to of [L, L + 1]) {
      const doc = open();
      expect(await call("tandem_edit", { from: 0, to, newText: "" })).toMatchObject({
        error: false,
      });
      expect(frontmatterOf(doc)).toBeNull();
      expect(extractText(doc).trim()).toBe("Body text");
      // What is there now is prose, escaped and formatted like any other.
      await call("tandem_edit", { from: 0, to: 0, newText: "*a* " });
      expect(saveMarkdown(doc)).toContain("\\*a\\*");
    }
  });

  it("keeps a raw block below it raw when it is removed", async () => {
    const doc = open(`${FM}\n\n[x]: https://example.com\n\nText\n`);
    await call("tandem_edit", { from: 0, to: L + 1, newText: "" });
    expect(saveMarkdown(doc)).toBe("[x]: https://example.com\n\nText\n");
  });
});

describe("suggestions", () => {
  const range = () => ({ from: FM.indexOf("My Note"), to: FM.indexOf("My Note") + 7 });

  it("tandem_comment refuses one that would break it, and takes the rest", async () => {
    open();
    const bad = await call("tandem_comment", { from: 0, to: 9, text: "c", suggestedText: "x" });
    expect(bad).toMatchObject({ code: "INVALID_RANGE", details: { reason: "frontmatter" } });
    // Accept can't take the line break after the block along.
    const over = { from: 0, to: L + 1, text: "c", suggestedText: "" };
    expect(await call("tandem_comment", over)).toMatchObject({ code: "INVALID_RANGE" });
    for (const args of [
      { ...range(), text: "c", suggestedText: "Other" },
      { from: 0, to: L, text: "c", suggestedText: "" },
      { from: 0, to: L + 5, text: "a plain comment may span anything" },
    ]) {
      expect(await call("tandem_comment", args)).toMatchObject({ error: false });
    }
  });

  it("tandem_editAnnotation and a reply refuse one on an existing comment", async () => {
    const doc = open();
    const made = await call("tandem_comment", { from: 0, to: 9, text: "c" });
    const id = made.data.annotationId;
    const edit = await call("tandem_editAnnotation", { id, newText: "x" });
    expect(edit).toMatchObject({ error: true, code: "INVALID_ARGUMENT" });
    expect(edit.message).toContain("front matter");
    const reply = await call("tandem_annotationReply", {
      annotationId: id,
      text: "how about",
      suggestedText: "x",
    });
    expect(reply).toMatchObject({ error: true });
    expect(reply.message).toContain("front matter");
    expect((getAnnotationsMap(doc).get(id) as Annotation).suggestedText).toBeUndefined();
  });

  it("a local model's propose_replacement is refused the same way", () => {
    const doc = makeMarkdownDoc(`${FM}\n\nBody text\n`);
    const propose = (quoted_text: string, suggested_text: string) =>
      dispatch(
        "propose_replacement",
        { quoted_text, suggested_text, rationale: "r" },
        { ydoc: doc, canEdit: () => true },
      );
    const refused = propose("---\ntitle", "x");
    expect(refused.effect).toMatchObject({ ok: false, errorCode: "INVALID_RANGE" });
    // It quotes text, and has neither offsets nor `tandem_appendContent`.
    expect(JSON.stringify(refused.result)).toContain("Quote only text between its two fences");
    expect(JSON.stringify(refused.result)).not.toContain("tandem_appendContent");
    expect(propose("My Note", "Other").effect).toMatchObject({ ok: true });
    doc.destroy();
  });
});

describe("added content", () => {
  it("tandem_appendContent into a note keeps a second block as code", async () => {
    const doc = open();
    await call("tandem_appendContent", { content: "---\nb: 2\n---\n\nMore" });
    expect(saveMarkdown(doc)).toBe(`${FM}\n\nBody text\n\n\`\`\`yaml\nb: 2\n\`\`\`\n\nMore\n`);
  });

  it("into an empty document it is that document's front matter", async () => {
    const doc = open("");
    const fragment = doc.getXmlFragment("default");
    if (fragment.length === 0)
      doc.transact(() => fragment.insert(0, [new Y.XmlElement("paragraph")]));
    const res = await call("tandem_appendContent", { content: `${FM}\n\n# Head` });
    expect(saveMarkdown(doc)).toBe(`${FM}\n\n# Head\n`);
    // It took the empty paragraph's place, and is the AI's text like the rest.
    expect(res.data.blockCount).toBe(2);
    const stamped = [...doc.getMap(Y_MAP_AUTHORSHIP).values()].map((v) => (v as Stamp).range.from);
    expect(stamped.sort((a, b) => a - b)[0]).toBe(0);
  });

  it("a section between two rules is appended as that", async () => {
    const text = "---\n\n## Summary\n\nNote: points\n\n---\n\nMore\n";
    const doc = open();
    await call("tandem_appendContent", { content: text });
    expect(saveMarkdown(doc)).toBe(`${FM}\n\nBody text\n\n${text}`);
  });

  it("removing it is one update for everyone else", async () => {
    const doc = open();
    let between = 0;
    doc.on("update", () => {
      const first = doc.getXmlFragment("default").get(0) as Y.XmlElement;
      if (!first.toString().includes("title") && first.getAttribute("markdownFrontmatter")) {
        between++;
      }
    });
    await call("tandem_edit", { from: 0, to: L + 1, newText: "" });
    expect(between).toBe(0);
    expect(saveMarkdown(doc)).toBe("Body text\n");
  });

  it("tandem_editList never puts it in a list", async () => {
    const doc = open("- one\n- two\n");
    await call("tandem_editList", { at: 0, op: "insertAfter", markdown: "---\nb: 2\n---" });
    const saved = saveMarkdown(doc);
    expect(saved).toContain("b: 2");
    const again = makeMarkdownDoc(saved);
    expect(saveMarkdown(again)).toBe(saved);
    again.destroy();
  });
});

describe("any edit", () => {
  it("keeps the front matter, removes it whole, or is refused", () => {
    const TEXTS = ["", "x", "-", "---", "\n", "\n---\n", "---\n", " ", "a: 1\n", "+++"];
    const next = mulberry32(7);
    const tally = { ok: 0, removes: 0, refused: 0 };
    const doc = makeMarkdownDoc(`${FM}\n\nBody text\n`);
    const text = extractText(doc);
    for (let i = 0; i < 4000; i++) {
      const pick = () => (next() < 0.3 ? [0, 3, 4, L - 3, L, L + 1][Math.floor(next() * 6)] : -1);
      const at = () => {
        const p = pick();
        return p >= 0 ? p : Math.floor(next() * (text.length + 1));
      };
      const [from, to] = [at(), at()].sort((a, b) => a - b);
      const newText = TEXTS[Math.floor(next() * TEXTS.length)];
      const { kind } = judgeFrontmatterEdit(doc, from, to, newText);
      tally[kind]++;
      if (kind !== "ok") continue;
      // Allowed as an ordinary edit: the block, taken alone, must still be front matter.
      const block = to <= L ? text.slice(0, from) + newText + text.slice(to, L) : FM;
      expect(from > L || frontmatterEnd(block) === block.length, `${from} ${to} ${newText}`).toBe(
        true,
      );
    }
    for (const n of Object.values(tally)) expect(n).toBeGreaterThan(0);
    doc.destroy();
  });
});
