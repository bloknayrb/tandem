/**
 * The file limit and the sync bounds derived from it agree (#1982).
 *
 * `MAX_SYNC_PAYLOAD_BYTES` caps one inbound WebSocket frame, and a client that
 * re-sends a whole document after the server dropped its room sends roughly
 * `Y.encodeStateAsUpdate(doc)` in one frame. Before #1982 the file limit was
 * 50 MiB and the cap 66 MiB, so the issue's measured shape (20-character
 * paragraphs, ~3.09x) opened at ~154 MiB of state: admitted at open, then
 * wedged on the first reconnect.
 *
 * The ratio is SAMPLED at 2 MiB, not built at full size: a 16 MiB build of this
 * shape takes ~7 s and ~1.9 GB RSS (measured for #1982), too heavy for parallel
 * workers and the Windows job. The ratio rises slightly with size because the
 * varints get longer (3.086x at 2 MB, 3.23x at 16 MiB), so `VARINT_GROWTH`
 * covers that drift. Short-block shapes (empty lines, one-character list items,
 * tables) encode at 10-30x and are NOT covered by any size limit; the open-time
 * state check refuses those (`open-sync-state-cap.test.ts`).
 */

import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { MAX_DOCUMENT_STATE_BYTES, MAX_SYNC_PAYLOAD_BYTES } from "../../src/server/yjs/provider.js";
import { MAX_FILE_SIZE } from "../../src/shared/constants.js";
import { withInternal } from "../../src/shared/origins.js";

const MiB = 1024 * 1024;
const WS_DEFAULT_MAX_PAYLOAD = 100 * MiB;
/**
 * Re-measured with the pinned 5-byte client id: 3.089x at 2 MiB, 3.144x at 16 MiB
 * (+1.8%). The earlier 3.086x / 3.23x pair came from random ids and overstated
 * the growth; 1.06 keeps margin over either.
 */
const VARINT_GROWTH = 1.06;

function paragraphsDoc(textBytes: number, lineLength: number): Y.Doc {
  const doc = new Y.Doc();
  // Every item's origin IDs carry the client id as a varint, so a random id
  // under 2^28 (about 1 run in 16) encodes 4 bytes instead of 5 and shrinks
  // this shape's ratio from ~3.09 to ~2.94, under the floor below. The largest
  // id is also the conservative case for the upper bound.
  doc.clientID = 2 ** 32 - 1;
  const line = "x".repeat(lineLength);
  withInternal(doc, () => {
    const fragment = doc.getXmlFragment("default");
    const blocks: Y.XmlElement[] = [];
    for (let i = 0; i < textBytes / lineLength; i++) blocks.push(new Y.XmlElement("paragraph"));
    fragment.insert(0, blocks);
    for (const block of blocks) block.insert(0, [new Y.XmlText(line)]);
  });
  return doc;
}

describe("sync bounds derived from MAX_FILE_SIZE (#1982)", () => {
  it("keeps the frame cap below ws's 100 MiB default", () => {
    // Raising the cap to admit bigger documents would undo #1822's bound on
    // what an unauthenticated peer can make the process buffer.
    expect(MAX_SYNC_PAYLOAD_BYTES).toBeLessThan(WS_DEFAULT_MAX_PAYLOAD);
  });

  it("leaves at least 1 MiB of the frame cap above the admitted document state", () => {
    expect(MAX_DOCUMENT_STATE_BYTES).toBeLessThanOrEqual(MAX_SYNC_PAYLOAD_BYTES - MiB);
  });

  it("admits a MAX_FILE_SIZE document of the issue's densest measured shape", () => {
    const sampleBytes = 2 * MiB;
    const doc = paragraphsDoc(sampleBytes, 20);
    const ratio = Y.encodeStateAsUpdate(doc).byteLength / sampleBytes;
    doc.destroy();
    // A schema change that shrinks the shape must not quietly weaken this.
    expect(ratio).toBeGreaterThan(3);
    expect(ratio * VARINT_GROWTH * MAX_FILE_SIZE).toBeLessThanOrEqual(MAX_DOCUMENT_STATE_BYTES);
  });
});

describe("a full-size ordinary document opens under the real limits (#1982)", () => {
  it("opens a (MAX_FILE_SIZE - 1)-byte .txt of 4,000-character lines", {
    timeout: 60_000,
  }, async () => {
    const { openFromUpload } = await import("../../src/server/documents/open.js");
    const { removeDoc } = await import("../../src/server/documents/registry-testing.js");
    const line = `${"y".repeat(3999)}\n`;
    const content = line.repeat(Math.floor((MAX_FILE_SIZE - 1) / line.length));
    expect(Buffer.byteLength(content)).toBeLessThan(MAX_FILE_SIZE);
    const opened = await openFromUpload("full-size.txt", content);
    expect(opened.kind).toBe("fresh");
    removeDoc(opened.documentId);
  });
});
