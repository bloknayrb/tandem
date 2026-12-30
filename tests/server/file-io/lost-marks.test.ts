import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { countUnwrittenMarks } from "../../../src/server/file-io/lost-marks.js";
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

describe("countUnwrittenMarks", () => {
  it.each(["underline", "highlight", "superscript", "subscript", "highlight--x9"])(
    "counts %s, which a Markdown save leaves out",
    (mark) => {
      const doc = docWith({ [mark]: {} }, {}, { [mark]: {} });
      expect(countUnwrittenMarks(doc)).toBe(2);
      expect(saveMarkdown(doc)).toBe("> plain marked\n>\n> plain marked\n>\n> plain marked\n");
    },
  );

  it.each(["bold", "italic", "strike", "code", "link"])(
    "does not count %s, which it writes",
    (mark) => {
      const doc = docWith({ [mark]: mark === "link" ? { href: "https://a.test" } : {} });
      expect(countUnwrittenMarks(doc)).toBe(0);
      expect(saveMarkdown(doc)).not.toBe("> plain marked\n");
    },
  );
});
