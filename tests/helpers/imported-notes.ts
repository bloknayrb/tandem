import type * as Y from "yjs";
import { extractText } from "../../src/server/mcp/document-model.js";
import { anchoredRange } from "../../src/server/positions.js";
import { Y_MAP_ANNOTATIONS } from "../../src/shared/constants.js";
import { withInternal } from "../../src/shared/origins.js";
import { toFlatOffset } from "../../src/shared/positions/types.js";
import type { Annotation } from "../../src/shared/types.js";
import { makeImportNote } from "./ydoc-factory.js";

/**
 * Seed one imported note per anchor, in the shape a file importer stores: a
 * private note by `author: "import"`, anchored to the anchor's text, written
 * under `withInternal` so no channel event fires. Only the `.pmd`
 * importer writes this record today (`import-author-seam.test.ts`); stored
 * documents hold older ones.
 */
export function seedImportedNotes(
  doc: Y.Doc,
  anchors: readonly string[],
  file = "review.docx",
): string[] {
  const flat = extractText(doc);
  const records = anchors.map((anchor, i): Annotation => {
    const from = flat.indexOf(anchor);
    if (from < 0) throw new Error(`anchor not found in flat text: "${anchor}"`);
    const anchored = anchoredRange(doc, toFlatOffset(from), toFlatOffset(from + anchor.length));
    if (!anchored.ok || !anchored.fullyAnchored) throw new Error(`cannot anchor "${anchor}"`);
    return makeImportNote({
      id: `import-${i + 1}`,
      range: anchored.range,
      relRange: anchored.relRange,
      content: `Please revisit: ${anchor}`,
      timestamp: 1700000000000 + i,
      importSource: { author: `Reviewer ${i + 1}`, file, commentId: `${i + 1}` },
    });
  });
  withInternal(doc, () => {
    for (const record of records) doc.getMap(Y_MAP_ANNOTATIONS).set(record.id, record);
  });
  return records.map((r) => r.id);
}
