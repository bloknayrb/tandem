import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { extractText } from "../../src/server/mcp/document-model.js";
import { decodeSessionToScratchDoc, restoreYDoc } from "../../src/server/session/manager.js";
import type { SessionData } from "../../src/shared/types.js";

/** A session as a version with Word support left it, footnote marks and all. */
function sessionWithFootnote(): SessionData {
  const doc = new Y.Doc();
  const list = new Y.XmlElement("blockquote");
  doc.getXmlFragment("default").insert(0, [new Y.XmlElement("paragraph"), list]);
  const nested = new Y.XmlElement("paragraph");
  list.insert(0, [nested]);
  for (const parent of [doc.getXmlFragment("default").get(0) as Y.XmlElement, nested]) {
    const text = new Y.XmlText();
    parent.insert(0, [text]);
    text.insert(0, "Claim[1] stands", {});
    text.format(0, 5, { bold: {} });
    text.format(5, 3, { "footnote-ref": { id: "1", kind: "footnote" } });
  }
  return {
    filePath: "/docs/a.md",
    ydocState: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"),
  } as SessionData;
}

function marks(doc: Y.Doc): string[] {
  const found: string[] = [];
  const walk = (node: unknown): void => {
    if (node instanceof Y.XmlText)
      for (const op of node.toDelta()) found.push(...Object.keys(op.attributes ?? {}));
    else if (node instanceof Y.XmlElement || node instanceof Y.XmlFragment)
      node.toArray().forEach(walk);
  };
  walk(doc.getXmlFragment("default"));
  return found;
}

describe("a restored session's Word footnote marks (ADR-060)", () => {
  // The editor's schema lost the mark, and y-prosemirror deletes the whole text
  // run that carries an unknown one (`editor-schema-marks.test.ts`'s CONTROL).
  it("restoreYDoc drops the mark and keeps the text and every other mark", () => {
    const doc = new Y.Doc();
    restoreYDoc(doc, sessionWithFootnote());
    expect(extractText(doc)).toBe("Claim[1] stands\nClaim[1] stands");
    expect(marks(doc)).toEqual(["bold", "bold"]);
  });

  it("the corrupt-winner fallback clone drops it too", () => {
    expect(marks(decodeSessionToScratchDoc(sessionWithFootnote()))).toEqual(["bold", "bold"]);
  });
});
