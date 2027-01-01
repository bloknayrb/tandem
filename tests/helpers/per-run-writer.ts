/**
 * `insertDeltaSegments` as it stood before it wrote a text in whole passes:
 * one insert per run. Kept as the oracle the new one is compared with, and for
 * the older oracles that used it, which would otherwise run the code they check.
 */

import * as Y from "yjs";

export function insertPerRun(
  target: Y.XmlText,
  segments: Iterable<{ insert: string | object; attributes?: Record<string, unknown> }>,
  pos = 0,
): void {
  for (const seg of segments) {
    // Copied: Yjs writes `null`s into the attributes it is given.
    const attributes = { ...seg.attributes };
    if (typeof seg.insert === "string") {
      target.insert(pos, seg.insert, attributes);
      pos += seg.insert.length;
    } else {
      const attached = seg.insert instanceof Y.XmlElement && seg.insert.doc !== null;
      target.insertEmbed(
        pos,
        attached ? (seg.insert as Y.XmlElement).clone() : seg.insert,
        attributes,
      );
      pos += 1;
    }
  }
}
