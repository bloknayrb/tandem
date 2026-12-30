import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { countUnwritten } from "../../../src/server/file-io/lost-marks.js";
import { saveMarkdown } from "../../../src/server/file-io/markdown.js";

/** A document of paragraphs, the last run of each marked with the given marks. */
function docWith(...paragraphs: Record<string, unknown>[]): Y.Doc {
  const doc = new Y.Doc();
  const quote = new Y.XmlElement("blockquote");
  doc.getXmlFragment("default").insert(0, [quote]);
  for (const marks of paragraphs) {
    const p = new Y.XmlElement("paragraph");
    quote.insert(quote.length, [p]);
    const text = new Y.XmlText();
    p.insert(0, [text]);
    text.insert(0, "plain ", {});
    text.insert(6, "marked", marks);
  }
  return doc;
}

describe("countUnwritten", () => {
  it.each(["underline", "highlight", "superscript", "subscript", "highlight--x9"])(
    "counts %s, which a Markdown save leaves out",
    (mark) => {
      const doc = docWith({ [mark]: {} }, {}, { [mark]: {} });
      expect(countUnwritten(doc)).toEqual({ marks: 2, mergedCells: 0 });
      expect(saveMarkdown(doc)).toBe("> plain marked\n>\n> plain marked\n>\n> plain marked\n");
    },
  );

  it.each(["bold", "italic", "strike", "code", "link"])(
    "does not count %s, which it writes",
    (mark) => {
      const doc = docWith({ [mark]: mark === "link" ? { href: "https://a.test" } : {} });
      expect(countUnwritten(doc)).toEqual({ marks: 0, mergedCells: 0 });
      expect(saveMarkdown(doc)).not.toBe("> plain marked\n");
    },
  );

  it("counts merged table cells", () => {
    const doc = new Y.Doc();
    const row = new Y.XmlElement("tableRow");
    doc.getXmlFragment("default").insert(0, [row]);
    const cells = [{}, { colspan: 1, rowspan: 1 }, { colspan: 2 }, { rowspan: 3 }].map((attrs) => {
      const cell = new Y.XmlElement("tableCell");
      for (const [k, v] of Object.entries(attrs)) cell.setAttribute(k, v as never);
      return cell;
    });
    row.insert(0, cells);
    expect(countUnwritten(doc)).toEqual({ marks: 0, mergedCells: 2 });
  });
});
