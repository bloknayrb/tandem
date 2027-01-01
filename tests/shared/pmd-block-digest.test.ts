import { describe, expect, it } from "vitest";
import {
  blockText,
  digestOf,
  headingIdTail,
  markName,
  type NeutralBlock,
} from "../../src/shared/pmd/block-digest.js";
import { topBlockMap } from "../../src/shared/pmd/block-map.js";

/** ADR-063 rule 3: the canonical form both sides digest. */

const p = (parts: NeutralBlock["parts"], attrs: Record<string, unknown> = {}): NeutralBlock => ({
  type: "paragraph",
  attrs,
  parts,
});
const digest = (b: NeutralBlock) => blockText(b)?.digest;

describe("blockText", () => {
  it("reads no attribute outside the allowlist, and no mark attribute", () => {
    const base = p([{ text: "a", marks: ["link"] }]);
    expect(digest(p([{ text: "a", marks: ["link"] }], { textAlign: "left", id: null }))).toBe(
      digest(base),
    );
    expect(digest(p([{ text: "a", marks: ["link--AbCd1234"] }]))).toBe(digest(base));
    expect(markName("comment--x")).toBe("comment--x"); // only y-tiptap's 8-character suffix
  });

  it("merges neighbouring parts with the same marks, in any mark order", () => {
    const one = p([{ text: "ab", marks: ["bold", "italic"] }]);
    const two = p([
      { text: "a", marks: ["italic", "bold"] },
      { text: "", marks: [] },
      { text: "b", marks: ["bold", "italic", "bold"] },
    ]);
    expect(digest(two)).toBe(digest(one));
    expect(blockText(two)?.parts).toHaveLength(1);
  });

  it("changes with a character, a mark, a leaf or a heading's level", () => {
    const d = digest(p([{ text: "abc", marks: [] }]));
    expect(digest(p([{ text: "abd", marks: [] }]))).not.toBe(d);
    expect(digest(p([{ text: "abc", marks: ["bold"] }]))).not.toBe(d);
    expect(
      digest(p([{ text: "ab", marks: [] }, { leaf: "hardBreak" }, { text: "c", marks: [] }])),
    ).not.toBe(d);
    const h = (level?: number) =>
      digest({
        type: "heading",
        attrs: level === undefined ? {} : { level },
        parts: [{ text: "abc", marks: [] }],
      });
    expect(h()).toBe(h(1));
    expect(h(2)).not.toBe(h(1));
    expect(h(2)).not.toBe(d);
  });

  it("gives no text for raw source, a bad level or another kind of block", () => {
    for (const a of ["markdownHtml", "markdownRaw", "markdownFrontmatter"])
      expect(blockText(p([{ text: "x", marks: [] }], { [a]: true }))).toBeNull();
    expect(blockText(p([{ text: "x", marks: [] }], { markdownRaw: null }))).not.toBeNull();
    expect(blockText({ type: "heading", attrs: { level: 7 }, parts: [] })).toBeNull();
    expect(blockText({ type: "codeBlock", attrs: {}, parts: [] })).toBeNull();
  });

  it("counts a leaf as one character and does not normalise Unicode", () => {
    expect(blockText(p([{ text: "a", marks: [] }, { leaf: "hardBreak" }]))?.text).toBe("a\ufffc");
    expect(digest(p([{ text: "e\u0301", marks: [] }]))).not.toBe(
      digest(p([{ text: "\u00e9", marks: [] }])),
    );
  });

  it("is 16 hex digits", () => {
    expect(digestOf("")).toMatch(/^[0-9a-f]{16}$/);
    expect(digestOf("a")).not.toBe(digestOf("b"));
  });
});

describe("headingIdTail", () => {
  const h = (parts: NeutralBlock["parts"]) =>
    blockText({ type: "heading", attrs: { level: 2 }, parts }) as NonNullable<
      ReturnType<typeof blockText>
    >;
  it("finds a heading's trailing raw {#id}, and nothing else", () => {
    const id = h([
      { text: "Title", marks: [] },
      { text: " {#top}", marks: ["rawMarkdown"] },
    ]);
    expect(headingIdTail(id)).toBe(5);
    // Not raw source, not last, not only an id, or not a heading: no tail.
    const plain = h([{ text: "Title {#top}", marks: [] }]);
    expect(headingIdTail(plain)).toBe(plain.text.length);
    const notLast = h([
      { text: "{#top}", marks: ["rawMarkdown"] },
      { text: " Title", marks: [] },
    ]);
    expect(headingIdTail(notLast)).toBe(notLast.text.length);
    const more = h([
      { text: "Title", marks: [] },
      { text: " {#top} x", marks: ["rawMarkdown"] },
    ]);
    expect(headingIdTail(more)).toBe(more.text.length);
    const para = blockText(
      p([
        { text: "Title", marks: [] },
        { text: " {#top}", marks: ["rawMarkdown"] },
      ]),
    );
    expect(para && headingIdTail(para)).toBe(12);
    // A heading that is only an attribute block is shown as text: no tail.
    const bare = h([{ text: "{.cover}", marks: ["rawMarkdown"] }]);
    expect(headingIdTail(bare)).toBe(bare.text.length);
  });

  it("finds a whole attribute block: a class, several, key=value (fault 8)", () => {
    for (const attrs of [
      " {#top .title}",
      " {.title}",
      " {#id key=value}",
      "{.a .b}",
      " {}",
      ' {title="a}b"}',
    ]) {
      const t = h([
        { text: "Title", marks: [] },
        { text: attrs, marks: ["rawMarkdown"] },
      ]);
      expect(headingIdTail(t), attrs).toBe(5);
    }
    // What the editor's parser (parseAttrBlock) refuses: two blocks, a brace
    // inside, a line end, two ids, a bare word.
    for (const attrs of [" {#a} {#b}", " {#a{b}}", " {#a\n.b}", " {#a #b}", " {x}"]) {
      const t = h([
        { text: "Title", marks: [] },
        { text: attrs, marks: ["rawMarkdown"] },
      ]);
      expect(headingIdTail(t), JSON.stringify(attrs)).toBe(t.text.length);
    }
  });
});

describe("topBlockMap", () => {
  const b = (type: string, empty = false) => ({ type, empty });
  it("maps one for one, or with empty paragraphs left out, or not at all", () => {
    expect(topBlockMap([b("paragraph"), b("heading")], ["paragraph", "heading"])).toEqual([0, 1]);
    expect(topBlockMap([b("paragraph", true), b("heading")], ["heading"])).toEqual([1]);
    expect(topBlockMap([b("heading", true), b("heading")], ["heading"])).toBeNull();
    expect(topBlockMap([b("paragraph")], ["?"])).toEqual([0]);
  });
});
