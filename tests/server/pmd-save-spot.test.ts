/**
 * A refused `.pmd` save names the place and the remedy (#2799).
 *
 * Every remedy the message offers is applied here and must make the save go
 * through; the range handed to the editor must cover the text at fault; and
 * the message must hold none of the document's text, since Claude reads it.
 */
import type { PhrasingContent, Root, RootContent } from "mdast";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { spotMessage, spotRange } from "../../src/server/documents/pmd-save-spot.js";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { LOCATE_LIMITS, saveBody } from "../../src/server/file-io/pmd/locate.js";
import { PmdSaveError, type PmdSaveSpot } from "../../src/server/file-io/pmd/save-error.js";
import { extractText } from "../../src/server/mcp/document-model.js";
import { mulberry32 } from "../helpers/prng.js";

const text = (value: string): PhrasingContent => ({ type: "text", value });
const para = (...children: PhrasingContent[]): RootContent => ({ type: "paragraph", children });
type MarkName = "emphasis" | "strong" | "delete";
const marked = (type: MarkName, ...children: PhrasingContent[]): PhrasingContent => ({
  type,
  children,
});
const link = (...children: PhrasingContent[]) =>
  ({ type: "link", url: "u", title: null, children }) as PhrasingContent;
const cell = (...children: PhrasingContent[]) => ({ type: "tableCell" as const, children });
const table = (...rows: PhrasingContent[][]): RootContent => ({
  type: "table",
  align: [null],
  children: rows.map((r) => ({ type: "tableRow", children: [cell(...r)] })),
});
const list = (...items: RootContent[][]) =>
  ({
    type: "list",
    ordered: false,
    spread: false,
    children: items.map((children) => ({ type: "listItem", spread: false, children })),
  }) as RootContent;
const root = (...children: RootContent[]): Root => ({ type: "root", children });

/** Save `blocks` as the editor would send them; the spot, or null when it saved. */
function save(blocks: RootContent[], disk = "hello", shape?: (doc: Y.Doc) => void) {
  const doc = new Y.Doc();
  mdastToYDoc(doc, root(...blocks));
  shape?.(doc);
  const edited = yDocToMdast(doc);
  try {
    saveBody(disk, edited);
    return null;
  } catch (err) {
    if (!(err instanceof PmdSaveError)) throw err;
    if (!err.spot) throw new Error("refused without a spot");
    const range = spotRange(doc, JSON.stringify(edited), err.spot);
    const at = range && extractText(doc).slice(range.from, range.to);
    return { spot: err.spot, at, doc, edited };
  }
}

const IN_BLOCK: Record<string, (c: PhrasingContent[]) => RootContent> = {
  paragraph: (c) => para(...c),
  heading: (c) => ({ type: "heading", depth: 2, children: c }),
  "list item": (c) => list([para(text("first"))], [para(...c)]),
  "nested list": (c) => list([para(text("outer")), list([para(text("in"))], [para(...c)])]),
  quote: (c) =>
    ({ type: "blockquote", children: [para(text("said"))].concat(para(...c)) }) as never,
  "table cell": (c) => table([text("head")], c),
};
const MARKS: MarkName[] = ["emphasis", "strong", "delete"];

describe("the spot of a refused save", () => {
  for (const [where, block] of Object.entries(IN_BLOCK)) {
    for (const mark of MARKS) {
      it(`${mark} against other text in a ${where}, and both remedies save`, () => {
        const intro = para(text("intro words"));
        const inner = text("(draft)");
        const run = (pre: string, node: PhrasingContent, post: string) =>
          [text(pre), node, text(post)].filter((n) => n.type !== "text" || n.value !== "");
        const cases = [
          ["before", "v2", "", "v2 ", ""],
          ["after", "", "v2", "", " v2"],
          ["around", "v2", "v3", "v2 ", " v3"],
        ] as const;
        for (const [cause, pre, post, preFixed, postFixed] of cases) {
          const got = save([intro, block(run(pre, marked(mark, inner), post))]);
          expect(got?.spot, cause).toMatchObject({ cause, mark, count: 1 });
          expect(got?.at, cause).toBe("(draft)");
          expect(save([intro, block(run(preFixed, marked(mark, inner), postFixed))])).toBeNull();
          expect(save([intro, block(run(pre, inner, post))])).toBeNull();
        }
      });
    }
  }

  it("judges the written character, not the shown one", () => {
    const at = (...c: PhrasingContent[]) => save([para(...c)]);
    const code: PhrasingContent = { type: "inlineCode", value: "x" };
    // Shown as "the doc"+"s", written `*[doc](u)*s`.
    const linked = at(text("the "), marked("emphasis", link(text("doc"))), text("s here"));
    expect(linked?.spot).toMatchObject({ cause: "after", mark: "emphasis" });
    expect(linked?.at).toBe("doc");
    const coded = at(text("a"), marked("strong", code), text(" b"));
    expect(coded?.spot).toMatchObject({ cause: "before", mark: "strong" });
    expect(coded?.at).toBe("x");
  });

  it("names the inner mark when a nested one is at fault", () => {
    const got = save([
      para(marked("strong", text("see v2"), marked("emphasis", text("(draft)")), text(" now"))),
    ]);
    expect(got?.spot).toMatchObject({ cause: "before", mark: "emphasis" });
    expect(got?.at).toBe("(draft)");
  });

  it("asks for a mark to come off where a space would not help", () => {
    const got = save([
      para(text("un"), marked("delete", marked("strong", text("do"))), text(" x")),
    ]);
    expect(got?.spot.cause).toBe("clash");
    expect(got?.at).toBe("do");
  });

  it("counts the places and points at the first", () => {
    const got = save([
      para(text("v2"), marked("emphasis", text("(a)")), text(" v2"), marked("strong", text("(b)"))),
      para(text("fine")),
      para(text("v3"), marked("delete", text("(c)"))),
    ]);
    expect(got?.spot.count).toBe(3);
    expect(got?.at).toBe("(a)");
    expect(spotMessage(got?.spot as PmdSaveSpot)).toContain("the first of 3 such places");
  });

  describe("when time runs out", () => {
    const { searchMs, mergeMs } = LOCATE_LIMITS;
    afterEach(() => {
      Object.assign(LOCATE_LIMITS, { searchMs, mergeMs });
      vi.restoreAllMocks();
    });
    const faulty = (n: number) =>
      para(...Array.from({ length: n }, () => [text("v"), marked("emphasis", text("(a)"))]).flat());

    it("keeps what it found in the paragraph it was in, and says there may be more", () => {
      // A clock that moves only when read: the search stops after a fixed number of tries.
      let now = 0;
      vi.spyOn(Date, "now").mockImplementation(() => now++);
      Object.assign(LOCATE_LIMITS, { searchMs: 400 });
      const got = save([faulty(200)]);
      expect(got?.at).toBe("(a)");
      expect(got?.spot).toMatchObject({ cause: "around", mark: "emphasis", partial: true });
      expect(got?.spot.count).toBeGreaterThan(1);
      expect(got?.spot.count).toBeLessThan(200);
      expect(spotMessage(got?.spot as PmdSaveSpot)).toContain("the first of at least ");
    });

    it("does not search after a slow merge", () => {
      Object.assign(LOCATE_LIMITS, { mergeMs: -1 });
      expect(() => save([faulty(1)])).toThrow("refused without a spot");
    });
  });

  it("passes over text the file already holds", () => {
    // The same characters as the fault, but as plain text the save copies.
    const disk = "- kept \\* v2*(a)*\n- two";
    const got = save(
      [
        list([para(text("kept * v2*(a)*"))], [para(text("two"))]),
        para(text("v2"), marked("emphasis", text("(new)"))),
      ],
      disk,
    );
    expect(got?.at).toBe("(new)");
    expect(got?.spot.count).toBe(1);
  });

  it("finds the text of a cell that also holds a blank paragraph", () => {
    const got = save(
      [table([text("head")], [text("v2"), marked("emphasis", text("(d)"))])],
      "hello",
      (doc) => {
        const tableEl = doc.getXmlFragment("default").get(0) as Y.XmlElement;
        const cellEl = (tableEl.get(1) as Y.XmlElement).get(0) as Y.XmlElement;
        cellEl.insert(0, [new Y.XmlElement("paragraph")]);
      },
    );
    expect(got?.at).toBe("(d)");
  });

  it("gives no range once the document has changed since the save began", () => {
    const got = save([para(text("v2"), marked("emphasis", text("(draft)")))]);
    if (!got) throw new Error("saved");
    const before = JSON.stringify(got.edited);
    const p = got.doc.getXmlFragment("default").get(0) as Y.XmlElement;
    (p.get(0) as Y.XmlText).insert(0, "typed ");
    expect(spotRange(got.doc, before, got.spot)).toBeUndefined();
  });

  it("points at one whole block when no mark is to blame, and never throws on a bad path", () => {
    const doc = new Y.Doc();
    mdastToYDoc(doc, root(para(text("one")), para(text("two"))));
    const edited = JSON.stringify(yDocToMdast(doc));
    const at = (path: number[]) => {
      const r = spotRange(doc, edited, { cause: "block", path, count: 1 });
      return r && extractText(doc).slice(r.from, r.to);
    };
    expect(at([1])).toBe("two");
    expect(at([7])).toBeUndefined();
    expect(at([1, 4])).toBeUndefined();
  });

  it("random marked-up text: every refusal has a spot whose range is real, and quotes nothing", () => {
    const rand = mulberry32(2799);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
    const words = ["Zeta", "(quux)", " ", "9%", "“Yo”", "vex.", " wug "];
    let refused = 0;
    for (let n = 0; n < 300; n++) {
      const inline = (depth: number): PhrasingContent[] =>
        Array.from({ length: 1 + Math.floor(rand() * 4) }, () =>
          depth > 0 && rand() < 0.5
            ? rand() < 0.15
              ? link(text(pick(words)))
              : marked(pick(MARKS), ...inline(depth - 1))
            : text(pick(words)),
        );
      const block = pick(Object.values(IN_BLOCK));
      const got = save([para(text("intro")), block(inline(2))]);
      if (!got) continue;
      refused++;
      expect(got.at, `case ${n}`).toBeTruthy();
      const message = spotMessage(got.spot);
      expect(message).not.toMatch(/Zeta|quux|Yo|vex|wug|9%/);
    }
    expect(refused).toBeGreaterThan(20);
  });
});
