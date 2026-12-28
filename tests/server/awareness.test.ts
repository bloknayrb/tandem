import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { processInboxAnnotations } from "../../src/server/inbox/annotations.js";
import { resetInbox } from "../../src/server/inbox/state.js";
import { extractText, populateYDoc } from "../../src/server/mcp/document.js";
import { Y_MAP_ANNOTATIONS } from "../../src/shared/constants.js";
import type { Annotation } from "../../src/shared/types.js";
import { range } from "../helpers/positions.js";

let doc: Y.Doc;

function makeDoc(text: string): Y.Doc {
  doc = new Y.Doc();
  populateYDoc(doc, text);
  return doc;
}

function addAnnotation(map: Y.Map<unknown>, overrides: Partial<Annotation>): Annotation {
  // `Partial<Annotation>` distributes over the discriminated union, so the
  // spread's inferred type is a combinatorial mix of the three members'
  // optional fields rather than one coherent member — the cast reflects that
  // callers only ever pass a coherent override set for whatever `type` they choose.
  const ann = {
    id: `ann_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    author: "user",
    type: "highlight",
    range: range(0, 5),
    content: "",
    status: "pending",
    timestamp: Date.now(),
    ...overrides,
  } as Annotation;
  map.set(ann.id, ann);
  return ann;
}

beforeEach(() => {
  resetInbox();
});

afterEach(() => {
  doc?.destroy();
});

describe("surfacedIds deduplication", () => {
  // The inbox uses a ledger keyed by document + annotation id to track which
  // records have been returned.

  it("a surfaced comment does not come back until the ledger is cleared", () => {
    // The module-private ledger `resetInbox()` clears is unreachable from here,
    // so this asserts the dedup property the describe claims through the
    // exported `processInboxAnnotations` with a caller-owned Map instead.
    //
    // `type: "comment"` matters: the fixture default is `highlight`, and the
    // userActions bucket is gated on `author === "user" && type === "comment"`.
    // `audience: "outbound"` matters since #1619, for the same reason — the
    // bucket now also requires `isClaudeFacing`, and this factory sets no
    // default audience. `modeState` must be `"tandem"` — `"indeterminate"` is
    // not fail-closed and `"solo"` hides the record for an unrelated reason.
    const map = makeDoc("Hello world test").getMap(Y_MAP_ANNOTATIONS);
    const ann = addAnnotation(map, {
      author: "user",
      type: "comment",
      audience: "outbound",
      range: range(0, 5),
      content: "Why this word?",
    });
    const text = extractText(doc);
    const ledger = new Map<string, number>();
    const run = () =>
      processInboxAnnotations([ann], text, ledger, (anns) => anns, {
        modeState: "tandem",
        documentId: "doc1",
        wasChannelEmitted: () => false,
        admit: (_bucket, item) => item,
      });

    expect(run().userActions.map((a) => a.id)).toEqual([ann.id]);
    expect(run().userActions).toEqual([]);
    ledger.clear();
    expect(run().userActions.map((a) => a.id)).toEqual([ann.id]);
  });
});
