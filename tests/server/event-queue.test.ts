import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { AnnotationDocV1 } from "../../src/server/annotations/schema.js";
import {
  deliveryItemKey,
  getDeliveryState,
  resetDeliveryStateForTests,
  resolveDeliveryRound,
  setDeliveryRoundSeam,
} from "../../src/server/events/delivery-state.js";
import {
  _pushEventForTests,
  attachCtrlObservers,
  attachObservers,
  detachObservers,
  emitModeReleaseWake,
  getAnnotationEditedChannelKey,
  getBufferedSelection,
  reattachObservers,
  replaySince,
  resetForTesting,
  type SubscriberKind,
  subscribe,
  unsubscribe,
  wasEmittedViaChannel,
  wasEmittedViaChannelInDocument,
} from "../../src/server/events/queue.js";
import type { TandemEvent } from "../../src/server/events/types.js";
import { defaultSubscribeToEvents } from "../../src/server/launcher/supervisor/events.js";
import { getOpenDocs } from "../../src/server/mcp/document-service.js";
import { keyedDeliveryRounds } from "../../src/server/ownership/records.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import {
  CHANNEL_EVENT_BUFFER_SIZE,
  CTRL_ROOM,
  SELECTION_DWELL_DEFAULT_MS,
  Y_MAP_ANNOTATION_REPLIES,
  Y_MAP_ANNOTATIONS,
  Y_MAP_CHAT,
  Y_MAP_MODE,
  Y_MAP_USER_AWARENESS,
} from "../../src/shared/constants.js";
import { FILE_SYNC_ORIGIN, MCP_ORIGIN } from "../../src/shared/origins.js";
import { CHAT_QUOTE_CAP, cutQuote } from "../../src/shared/snapshot.js";
import type { ChatMessage } from "../../src/shared/types.js";
import { setCtrlMode } from "../helpers/ctrl-mode.js";
import { makeDoc } from "../helpers/ydoc-factory.js";

// Both push-path Solo holds fail CLOSED: they test for mode === "tandem", so an
// ABSENT mode key ("indeterminate") withholds. Stand in for the connected client
// that broadcasts its mode on connect, so tests not about mode see events flow.
// Describes that own the mode (the WS-A2 hold and the forwarder gate) set or
// clear it themselves, and run after this.
beforeEach(() => {
  setCtrlMode("tandem");
  // The delivery-round seam as `index.ts` wires it (#2358, the delivery-rounds
  // PR; review round 1, item 4): flag on (the default since the flip) these
  // tests run keyed rounds, as a real server does; flag off, master's one round.
  setDeliveryRoundSeam({
    keyed: keyedDeliveryRounds,
    isDocumentOpen: (documentId) => getOpenDocs().has(documentId),
  });
});

afterEach(() => {
  setDeliveryRoundSeam(undefined);
  resetForTesting();
});

// --- Helper to collect events from the subscriber ---

function collectEvents(kind: SubscriberKind = "external"): {
  events: TandemEvent[];
  cleanup: () => void;
} {
  const events: TandemEvent[] = [];
  const cb = (event: TandemEvent) => {
    events.push(event);
  };
  // Default "external" — these stand in for a channel shim / plugin monitor,
  // which is what `wasEmittedViaChannel` and the doctor's push check ask about.
  // Pass "internal" to model the in-process collaborator, which the Solo
  // forwarder gate deliberately does not hold.
  subscribe(cb, kind);
  return { events, cleanup: () => unsubscribe(cb) };
}

// --- Origin filtering ---

describe("origin filtering", () => {
  let doc: Y.Doc;

  beforeEach(() => {
    doc = new Y.Doc();
    attachObservers("test-doc", doc);
  });

  afterEach(() => {
    detachObservers("test-doc");
    doc.destroy();
  });

  it("MCP_ORIGIN-tagged writes do not emit events", () => {
    const { events, cleanup } = collectEvents();
    const map = doc.getMap(Y_MAP_ANNOTATIONS);
    doc.transact(() => {
      map.set("ann_1", {
        id: "ann_1",
        type: "comment",
        author: "user",
        content: "test",
        status: "pending",
        textSnapshot: "hello",
        range: { from: 0, to: 5 },
      });
    }, MCP_ORIGIN);

    expect(events).toHaveLength(0);
    cleanup();
  });

  it("FILE_SYNC_ORIGIN-tagged annotation writes do not emit events", () => {
    const { events, cleanup } = collectEvents();
    const map = doc.getMap(Y_MAP_ANNOTATIONS);

    // Simulates the annotation file-writer replaying persisted JSON into the Y.Map.
    // These writes MUST NOT fan out as channel events, otherwise every disk reload
    // would spam annotation:created/accepted/dismissed SSE events to subscribers.
    doc.transact(() => {
      map.set("ann_file_sync_new", {
        id: "ann_file_sync_new",
        type: "comment",
        author: "user",
        content: "reloaded from disk",
        status: "pending",
        textSnapshot: "hello",
        range: { from: 0, to: 5 },
      });
    }, FILE_SYNC_ORIGIN);

    // Also simulate a status-change replay (claude annotation being updated)
    doc.transact(() => {
      map.set("ann_file_sync_accept", {
        id: "ann_file_sync_accept",
        type: "comment",
        author: "claude",
        content: "prior suggestion",
        status: "accepted",
        textSnapshot: "hello",
        range: { from: 0, to: 5 },
      });
    }, FILE_SYNC_ORIGIN);

    expect(events).toHaveLength(0);
    cleanup();
  });

  it("FILE_SYNC_ORIGIN-tagged reply writes do not emit events", () => {
    const { events, cleanup } = collectEvents();
    const annMap = doc.getMap(Y_MAP_ANNOTATIONS);
    const repliesMap = doc.getMap(Y_MAP_ANNOTATION_REPLIES);

    // Seed a parent annotation via MCP so its write is not observable as an event
    doc.transact(() => {
      annMap.set("ann_parent", {
        id: "ann_parent",
        type: "comment",
        author: "claude",
        content: "parent",
        status: "pending",
        textSnapshot: "hello",
        range: { from: 0, to: 5 },
      });
    }, MCP_ORIGIN);

    // File-sync replay of a user reply — must NOT emit annotation:reply
    doc.transact(() => {
      repliesMap.set("reply_file_sync", {
        id: "reply_file_sync",
        annotationId: "ann_parent",
        author: "user",
        text: "reloaded reply",
        timestamp: Date.now(),
      });
    }, FILE_SYNC_ORIGIN);

    expect(events).toHaveLength(0);
    cleanup();
  });

  it("non-MPC writes emit annotation:created for user annotations", () => {
    const { events, cleanup } = collectEvents();
    const map = doc.getMap(Y_MAP_ANNOTATIONS);

    // Write without MCP_ORIGIN — simulates browser-originated change
    map.set("ann_1", {
      id: "ann_1",
      type: "comment",
      author: "user",
      content: "test",
      status: "pending",
      textSnapshot: "hello",
      range: { from: 0, to: 5 },
    });

    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event.type).toBe("annotation:created");
    if (event.type !== "annotation:created") throw new Error("expected annotation:created event");
    expect(event.payload.annotationId).toBe("ann_1");
    // ADR-027: directedAt is removed from the payload type. Defense-in-depth
    // assertion against a future spread regression on AnnotationCreatedPayload.
    expect(event.payload).not.toHaveProperty("directedAt");
    cleanup();
  });

  it("does NOT emit annotation:created for user highlights", () => {
    const { events, cleanup } = collectEvents();
    const map = doc.getMap(Y_MAP_ANNOTATIONS);

    map.set("ann_hl", {
      id: "ann_hl",
      type: "highlight",
      author: "user",
      color: "yellow",
      status: "pending",
      textSnapshot: "hello",
      range: { from: 0, to: 5 },
    });

    expect(events).toHaveLength(0);
    cleanup();
  });

  it("does NOT emit annotation:created for user notes", () => {
    const { events, cleanup } = collectEvents();
    const map = doc.getMap(Y_MAP_ANNOTATIONS);

    map.set("ann_note", {
      id: "ann_note",
      type: "note",
      author: "user",
      content: "private thought",
      status: "pending",
      textSnapshot: "hello",
      range: { from: 0, to: 5 },
    });

    expect(events).toHaveLength(0);
    cleanup();
  });

  it("emits annotation:accepted when claude annotation is updated to accepted", () => {
    const { events, cleanup } = collectEvents();
    const map = doc.getMap(Y_MAP_ANNOTATIONS);

    // First add the annotation via MCP (no event)
    doc.transact(() => {
      map.set("ann_c", {
        id: "ann_c",
        type: "comment",
        author: "claude",
        content: "fix this",
        status: "pending",
        textSnapshot: "broken",
        range: { from: 0, to: 5 },
      });
    }, MCP_ORIGIN);
    expect(events).toHaveLength(0);

    // Browser user accepts it (non-MCP update)
    map.set("ann_c", {
      id: "ann_c",
      type: "comment",
      author: "claude",
      content: "fix this",
      status: "accepted",
      textSnapshot: "broken",
      range: { from: 0, to: 5 },
    });

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("annotation:accepted");
    cleanup();
  });

  // Claude resolved it; the browser's write only carries where its words are now.
  it.each(["accepted", "dismissed"])(
    "does NOT emit when an already %s one only moves",
    (status) => {
      const map = doc.getMap(Y_MAP_ANNOTATIONS);
      const decided = {
        id: "ann_moved",
        type: "comment",
        author: "claude",
        content: "fix this",
        status,
        textSnapshot: "broken",
        range: { from: 0, to: 6 },
      };
      doc.transact(() => map.set("ann_moved", decided), MCP_ORIGIN);
      const { events, cleanup } = collectEvents();
      map.set("ann_moved", { ...decided, range: { from: 5, to: 11 } });
      expect(events).toHaveLength(0);
      cleanup();
    },
  );

  it("emits annotation:dismissed when claude annotation is dismissed", () => {
    const { events, cleanup } = collectEvents();
    const map = doc.getMap(Y_MAP_ANNOTATIONS);

    doc.transact(() => {
      map.set("ann_d", {
        id: "ann_d",
        type: "comment",
        author: "claude",
        content: "try this",
        status: "pending",
        textSnapshot: "original",
        range: { from: 0, to: 5 },
      });
    }, MCP_ORIGIN);

    map.set("ann_d", {
      id: "ann_d",
      type: "comment",
      author: "claude",
      content: "try this",
      status: "dismissed",
      textSnapshot: "original",
      range: { from: 0, to: 5 },
    });

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("annotation:dismissed");
    cleanup();
  });

  // ADR-027: notes are user-private. The annotation:created skip on notes
  // is pinned above; these extend the same guard to edit / accept / dismiss.
  it("does NOT emit annotation:edited for user notes", () => {
    const { events, cleanup } = collectEvents();
    const map = doc.getMap(Y_MAP_ANNOTATIONS);

    doc.transact(() => {
      map.set("ann_note_edit", {
        id: "ann_note_edit",
        type: "note",
        author: "user",
        content: "before",
        status: "pending",
        textSnapshot: "PRIVATE",
        range: { from: 0, to: 5 },
        editedAt: 1000,
      });
    }, MCP_ORIGIN);

    map.set("ann_note_edit", {
      id: "ann_note_edit",
      type: "note",
      author: "user",
      content: "after — must not leak",
      status: "pending",
      textSnapshot: "PRIVATE",
      range: { from: 0, to: 5 },
      editedAt: 2000,
    });

    expect(events).toHaveLength(0);
    cleanup();
  });

  // Synthetic `author: "claude", type: "note"` shape — structurally
  // impossible in the live model, but we pin the observer's defense-in-depth
  // type filter so a future code path that leaked a Claude-authored note
  // (file-sync echo, schema drift) wouldn't surface status events. With
  // `author: "user"` this assertion would pass via the author gate alone,
  // which is misleading; using `author: "claude"` makes it load-bearing.
  it("does NOT emit annotation:accepted or annotation:dismissed for claude-authored notes (synthetic)", () => {
    const { events, cleanup } = collectEvents();
    const map = doc.getMap(Y_MAP_ANNOTATIONS);

    doc.transact(() => {
      map.set("ann_note_status", {
        id: "ann_note_status",
        type: "note",
        author: "claude",
        content: "private",
        status: "pending",
        textSnapshot: "PRIVATE",
        range: { from: 0, to: 5 },
      });
    }, MCP_ORIGIN);

    map.set("ann_note_status", {
      id: "ann_note_status",
      type: "note",
      author: "claude",
      content: "private",
      status: "accepted",
      textSnapshot: "PRIVATE",
      range: { from: 0, to: 5 },
    });
    map.set("ann_note_status", {
      id: "ann_note_status",
      type: "note",
      author: "claude",
      content: "private",
      status: "dismissed",
      textSnapshot: "PRIVATE",
      range: { from: 0, to: 5 },
    });

    expect(events).toHaveLength(0);
    cleanup();
  });
});

// --- Buffer eviction and replaySince ---

describe("buffer eviction and replaySince", () => {
  it("buffer is capped at CHANNEL_EVENT_BUFFER_SIZE", () => {
    const { events, cleanup } = collectEvents();
    const doc = new Y.Doc();
    attachObservers("cap-doc", doc);
    const map = doc.getMap(Y_MAP_ANNOTATIONS);

    const total = CHANNEL_EVENT_BUFFER_SIZE + 50;
    for (let i = 0; i < total; i++) {
      map.set(`ann_cap_${i}`, {
        id: `ann_cap_${i}`,
        type: "comment",
        author: "user",
        content: `cap ${i}`,
        status: "pending",
        textSnapshot: `text ${i}`,
        range: { from: 0, to: 5 },
      });
    }

    // All events were delivered to the subscriber
    expect(events).toHaveLength(total);

    // But replaySince (which reads from the capped buffer) should be at most CHANNEL_EVENT_BUFFER_SIZE
    const replayed = replaySince("nonexistent");
    expect(replayed.length).toBeLessThanOrEqual(CHANNEL_EVENT_BUFFER_SIZE);

    detachObservers("cap-doc");
    doc.destroy();
    cleanup();
  });

  it("replaySince returns events after the given ID", () => {
    const { events, cleanup } = collectEvents();
    const doc = new Y.Doc();
    attachObservers("replay-doc", doc);
    const map = doc.getMap(Y_MAP_ANNOTATIONS);

    // Create 3 events
    for (let i = 0; i < 3; i++) {
      map.set(`ann_${i}`, {
        id: `ann_${i}`,
        type: "comment",
        author: "user",
        content: `test ${i}`,
        status: "pending",
        textSnapshot: `text ${i}`,
        range: { from: 0, to: 5 },
      });
    }

    expect(events).toHaveLength(3);

    // Replay since the first event — should return events 2 and 3
    const replayed = replaySince(events[0].id);
    expect(replayed).toHaveLength(2);
    expect(replayed[0].id).toBe(events[1].id);
    expect(replayed[1].id).toBe(events[2].id);

    detachObservers("replay-doc");
    doc.destroy();
    cleanup();
  });

  it("replaySince returns entire buffer for unknown ID", () => {
    const { events, cleanup } = collectEvents();
    const doc = new Y.Doc();
    attachObservers("unknown-doc", doc);
    const map = doc.getMap(Y_MAP_ANNOTATIONS);

    map.set("ann_x", {
      id: "ann_x",
      type: "comment",
      author: "user",
      content: "test",
      status: "pending",
      textSnapshot: "hello",
      range: { from: 0, to: 5 },
    });

    expect(events).toHaveLength(1);
    const replayed = replaySince("nonexistent_id");
    expect(replayed).toHaveLength(1);
    expect(replayed[0].id).toBe(events[0].id);

    detachObservers("unknown-doc");
    doc.destroy();
    cleanup();
  });

  it("replaySince returns empty array when buffer is empty", () => {
    expect(replaySince("any_id")).toEqual([]);
  });
});

// --- Ref-counted dedup ---

describe("wasEmittedViaChannel (ref-counted, subscriber-gated)", () => {
  const ANN = {
    id: "ann_dedup",
    type: "comment",
    author: "user",
    content: "test",
    status: "pending",
    textSnapshot: "hello",
    range: { from: 0, to: 5 },
  };

  it("returns true after an event is handed to a subscriber", () => {
    const doc = new Y.Doc();
    attachObservers("dedup-doc", doc);
    const consumer = () => {};
    subscribe(consumer, "external");

    doc.getMap(Y_MAP_ANNOTATIONS).set("ann_dedup", ANN);

    expect(wasEmittedViaChannel("ann_dedup")).toBe(true);

    unsubscribe(consumer);
    detachObservers("dedup-doc");
    doc.destroy();
  });

  // The gate that keeps `alreadyPushed` from lying. "Pushed to nobody" is a
  // fact the server CAN establish, and tracking regardless of it made the hint
  // false on every comment in the default install (no channel shim, no
  // monitor). What stays unknowable is whether an ATTACHED consumer's host did
  // anything with the frame — so this narrows the claim, it doesn't verify it.
  it("returns false when the event was pushed with no subscribers attached", () => {
    const doc = new Y.Doc();
    attachObservers("dedup-nosub", doc);

    doc.getMap(Y_MAP_ANNOTATIONS).set("ann_dedup", ANN);

    expect(wasEmittedViaChannel("ann_dedup")).toBe(false);

    detachObservers("dedup-nosub");
    doc.destroy();
  });

  it("tracks edited annotations with the composite edited channel key", () => {
    const { events, cleanup } = collectEvents();
    const doc = new Y.Doc();
    attachObservers("edited-dedup-doc", doc);
    const map = doc.getMap(Y_MAP_ANNOTATIONS);

    doc.transact(() => {
      map.set("ann_edited_dedup", {
        id: "ann_edited_dedup",
        type: "comment",
        author: "user",
        content: "before",
        status: "pending",
        textSnapshot: "hello",
        range: { from: 0, to: 5 },
        editedAt: 1000,
      });
    }, MCP_ORIGIN);

    map.set("ann_edited_dedup", {
      id: "ann_edited_dedup",
      type: "comment",
      author: "user",
      content: "after",
      status: "pending",
      textSnapshot: "hello",
      range: { from: 0, to: 5 },
      editedAt: 2000,
    });

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("annotation:edited");
    expect(wasEmittedViaChannel("ann_edited_dedup")).toBe(false);
    expect(wasEmittedViaChannel(getAnnotationEditedChannelKey("ann_edited_dedup", 2000))).toBe(
      true,
    );

    detachObservers("edited-dedup-doc");
    doc.destroy();
    cleanup();
  });

  it("returns false for unknown IDs", () => {
    expect(wasEmittedViaChannel("nonexistent")).toBe(false);
  });

  // NOTE: despite its historical name this test never created two events sharing
  // an id — it seeds `ann_rc` once and fills with distinct ids, so it only ever
  // exercised the count<=1 delete path. The genuine collision case is the test
  // below it. Renamed to what it actually asserts.
  it("an evicted event's id stops being tracked", () => {
    const { events, cleanup } = collectEvents();
    const doc = new Y.Doc();
    attachObservers("refcount-doc", doc);
    const map = doc.getMap(Y_MAP_ANNOTATIONS);

    // Create annotation (emits annotation:created with annotationId)
    map.set("ann_rc", {
      id: "ann_rc",
      type: "comment",
      author: "user",
      content: "test",
      status: "pending",
      textSnapshot: "hello",
      range: { from: 0, to: 5 },
    });
    expect(events).toHaveLength(1);
    expect(wasEmittedViaChannel("ann_rc")).toBe(true);

    // Now push enough events to evict the first one from the buffer
    for (let i = 0; i < CHANNEL_EVENT_BUFFER_SIZE + 10; i++) {
      map.set(`ann_filler_${i}`, {
        id: `ann_filler_${i}`,
        type: "comment",
        author: "user",
        content: `filler ${i}`,
        status: "pending",
        textSnapshot: `filler text ${i}`,
        range: { from: 0, to: 5 },
      });
    }

    // The original ann_rc event should have been evicted from the buffer,
    // so its ref count goes to 0 and it should no longer be tracked
    expect(wasEmittedViaChannel("ann_rc")).toBe(false);

    // But filler events near the end should still be tracked
    expect(wasEmittedViaChannel(`ann_filler_${CHANNEL_EVENT_BUFFER_SIZE}`)).toBe(true);

    detachObservers("refcount-doc");
    doc.destroy();
    cleanup();
  });

  // The real ref-count collision, in the shape that is actually reachable.
  //
  // An imported note's id hashes only commentId + range +
  // body text — no path, no docId — so the SAME file comment living in two files
  // imports under one id in both. `emittedPayloadIds` is process-global. Promoting
  // it in each document ("Send to Claude") therefore emits two `annotation:created`
  // events sharing that id, both with author "user".
  //
  // Tracking is gated on having a subscriber; eviction must be gated on the same
  // fact. Without that symmetry the untracked event's eviction decrements — and
  // deletes — the tracked event's entry, silently clearing a hint that was earned.
  it("an untracked event's eviction does not clear a tracked sibling sharing its id", () => {
    const sharedId = "import-deadbeefcafe"; // same Word comment, two documents
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    attachObservers("import-doc-a", docA);
    attachObservers("import-doc-b", docB);
    const mapA = docA.getMap(Y_MAP_ANNOTATIONS);
    const mapB = docB.getMap(Y_MAP_ANNOTATIONS);

    const importedNote = {
      id: sharedId,
      type: "note",
      author: "import",
      content: "Word comment",
      status: "pending",
      textSnapshot: "hello",
      range: { from: 0, to: 5 },
    };
    // Promotion preserves the id and flips author import->user, type note->comment
    // (client/panels/annotation-actions.ts#promotedAnnotation spreads ...rest).
    const promoted = { ...importedNote, type: "comment", author: "user" };

    // Doc A: import (emits nothing — the add branch requires author "user"), then
    // promote with NOBODY subscribed. Buffered, deliberately not tracked.
    mapA.set(sharedId, importedNote);
    mapA.set(sharedId, promoted);
    expect(wasEmittedViaChannel(sharedId)).toBe(false);

    // A consumer attaches.
    const { cleanup } = collectEvents();

    // Doc B: same comment, same id, promoted while subscribed. Genuinely handed
    // to a consumer, so the hint is earned.
    mapB.set(sharedId, importedNote);
    mapB.set(sharedId, promoted);
    expect(wasEmittedViaChannel(sharedId)).toBe(true);

    // Evict exactly doc A's event: the buffer holds A's + B's, so one more than
    // the cap minus those two pushes A's out and leaves B's in place.
    for (let i = 0; i < CHANNEL_EVENT_BUFFER_SIZE - 1; i++) {
      mapB.set(`ann_filler_${i}`, {
        id: `ann_filler_${i}`,
        type: "comment",
        author: "user",
        content: `filler ${i}`,
        status: "pending",
        textSnapshot: `filler text ${i}`,
        range: { from: 0, to: 5 },
      });
    }

    // Doc B's event is still buffered and was tracked, so the id must still read
    // as pushed. Without the trackedEvents guard this is false.
    expect(wasEmittedViaChannel(sharedId)).toBe(true);

    detachObservers("import-doc-a");
    detachObservers("import-doc-b");
    docA.destroy();
    docB.destroy();
    cleanup();
  });
});

// --- Document-scoped tracking (PR #2225 review) ---
//
// Since #2187 a default tandem_checkInbox returns the same imported comment once
// per document, so the inbox asks "was THIS document's event pushed?". The global
// bare-id answer above is unchanged; these rows pin the scoped one beside it.
describe("wasEmittedViaChannelInDocument", () => {
  const promoted = {
    id: "import-scoped-shared",
    type: "comment",
    author: "user",
    content: "Word comment",
    status: "pending",
    textSnapshot: "hello",
    range: { from: 0, to: 5 },
  };

  it("answers for the document whose event was pushed, and only that one", () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    attachObservers("scoped-doc-a", docA);
    attachObservers("scoped-doc-b", docB);
    const { cleanup } = collectEvents();

    docA.getMap(Y_MAP_ANNOTATIONS).set(promoted.id, promoted);
    // The same id sits in B, written with no event (MCP origin is skipped).
    docB.transact(() => docB.getMap(Y_MAP_ANNOTATIONS).set(promoted.id, promoted), MCP_ORIGIN);

    expect(wasEmittedViaChannel(promoted.id)).toBe(true);
    expect(wasEmittedViaChannelInDocument(promoted.id, "scoped-doc-a")).toBe(true);
    expect(wasEmittedViaChannelInDocument(promoted.id, "scoped-doc-b")).toBe(false);

    cleanup();
    detachObservers("scoped-doc-a");
    detachObservers("scoped-doc-b");
    docA.destroy();
    docB.destroy();
  });

  it("untracks the scoped key on eviction, together with the bare one", () => {
    const doc = new Y.Doc();
    attachObservers("scoped-evict", doc);
    const { cleanup } = collectEvents();
    const map = doc.getMap(Y_MAP_ANNOTATIONS);
    map.set(promoted.id, promoted);
    expect(wasEmittedViaChannelInDocument(promoted.id, "scoped-evict")).toBe(true);

    for (let i = 0; i < CHANNEL_EVENT_BUFFER_SIZE + 5; i++) {
      map.set(`scoped_filler_${i}`, { ...promoted, id: `scoped_filler_${i}` });
    }

    expect(wasEmittedViaChannel(promoted.id)).toBe(false);
    expect(wasEmittedViaChannelInDocument(promoted.id, "scoped-evict")).toBe(false);

    cleanup();
    detachObservers("scoped-evict");
    doc.destroy();
  });

  it("is cleared by resetForTesting together with the bare map", () => {
    const doc = new Y.Doc();
    attachObservers("scoped-reset", doc);
    const { cleanup } = collectEvents();
    doc.getMap(Y_MAP_ANNOTATIONS).set(promoted.id, promoted);
    expect(wasEmittedViaChannelInDocument(promoted.id, "scoped-reset")).toBe(true);
    cleanup();
    detachObservers("scoped-reset");
    doc.destroy();

    resetForTesting();

    expect(wasEmittedViaChannelInDocument(promoted.id, "scoped-reset")).toBe(false);
  });
});

// --- The delivery round's pending items (PR #2225 review) ---
//
// pushEvent hands the round the inbox item an annotation forward is waiting on,
// so a poll that could not hand that item over leaves the round open.
describe("pushEvent records which inbox item a forward waits on", () => {
  const T = 1_700_000_000_000;
  // Master's one global round (the delivery-rounds PR): these pin its item
  // hold, so they run with the round seam unwired even in a flag-on run.
  // The keyed twin is the describe after this one.
  beforeEach(() => setDeliveryRoundSeam(undefined));

  it("an annotation forward is held by its document being unreadable", () => {
    const { cleanup } = collectEvents();
    _pushEventForTests({
      id: "ev-pending-ann",
      type: "annotation:created",
      timestamp: Date.now(),
      documentId: "pending-doc",
      payload: {
        annotationId: "ann-pending",
        annotationType: "comment",
        content: "look",
        textSnippet: "",
      },
    });

    resolveDeliveryRound(T, { documents: new Set(["pending-doc"]), items: new Set() });
    expect(getDeliveryState(T, 1).state).toBe("awaiting-poll");

    // Only ITS key holds it: another item's refusal does not.
    resolveDeliveryRound(T, {
      documents: new Set(),
      items: new Set([deliveryItemKey("pending-doc", "some-other-item")]),
    });
    expect(getDeliveryState(T, 1).state).toBe("polled");
    cleanup();
  });

  it("a reply forward is keyed by its reply id", () => {
    const { cleanup } = collectEvents();
    _pushEventForTests({
      id: "ev-pending-reply",
      type: "annotation:reply",
      timestamp: Date.now(),
      documentId: "pending-doc",
      payload: {
        annotationId: "ann-parent",
        replyId: "reply-pending",
        replyAuthor: "user",
        replyText: "hi",
        textSnippet: "",
        parentAuthor: "claude",
      },
    });

    resolveDeliveryRound(T, {
      documents: new Set(),
      items: new Set([deliveryItemKey("pending-doc", "reply-pending")]),
    });
    expect(getDeliveryState(T, 1).state).toBe("awaiting-poll");
    cleanup();
  });

  it("a chat naming an unreadable document still closes the round", () => {
    // The inbox reads chat from CTRL_ROOM whatever document it names, so the
    // document being unreadable says nothing about the chat's delivery.
    const { cleanup } = collectEvents();
    _pushEventForTests({
      id: "ev-pending-chat",
      type: "chat:message",
      timestamp: Date.now(),
      documentId: "pending-doc",
      payload: { messageId: "msg-pending", text: "hello", replyTo: null, anchor: null },
    });
    expect(getDeliveryState(T, 1).state).toBe("awaiting-poll");

    resolveDeliveryRound(T, { documents: new Set(["pending-doc"]), items: new Set() });
    expect(getDeliveryState(T, 1).state).toBe("polled");
    cleanup();
  });

  it("the Solo release wake names no item, so it closes normally", () => {
    const { cleanup } = collectEvents();
    emitModeReleaseWake();
    expect(getDeliveryState(T, 1).state).toBe("awaiting-poll");

    resolveDeliveryRound(T, { documents: new Set(["any-doc"]), items: new Set() });
    expect(getDeliveryState(T, 1).state).toBe("polled");
    cleanup();
  });
});

// The keyed twin (#2358, the delivery-rounds PR): with rounds keyed, pushEvent
// decides each forward's key beside the event. The seam is wired directly
// (keyed, with "pending-doc" open), so this runs keyed in both CI jobs.
describe("pushEvent keys each forward's round (keyed rounds)", () => {
  const T = 1_700_000_000_000;
  beforeEach(() =>
    setDeliveryRoundSeam({ keyed: () => true, isDocumentOpen: (id) => id === "pending-doc" }),
  );
  const poll = (documents: string[], messages: string[] = []) =>
    resolveDeliveryRound(
      T,
      { documents: new Set(), items: new Set() },
      { documents: new Set(documents), messages: new Set(messages) },
    );

  it("an annotation forward on an open document is held until a poll reads that document", () => {
    const { cleanup } = collectEvents();
    _pushEventForTests({
      id: "ev-keyed-ann",
      type: "annotation:created",
      timestamp: Date.now(),
      documentId: "pending-doc",
      payload: { annotationId: "ann-k", annotationType: "comment", content: "x", textSnippet: "" },
    });
    poll(["other-doc"]);
    expect(getDeliveryState(T, 1).state).toBe("awaiting-poll");
    poll(["pending-doc"]);
    expect(getDeliveryState(T, 1).state).toBe("polled");
    cleanup();
  });

  it("a reply forward is held by its document, and one on a document that is not open is key-less", () => {
    const { cleanup } = collectEvents();
    const reply = (id: string, documentId: string): TandemEvent => ({
      id,
      type: "annotation:reply",
      timestamp: Date.now(),
      documentId,
      payload: {
        annotationId: "ann-parent",
        replyId: `${id}-reply`,
        replyAuthor: "user",
        replyText: "hi",
        textSnippet: "",
        parentAuthor: "claude",
      },
    });
    _pushEventForTests(reply("ev-r1", "pending-doc"));
    _pushEventForTests(reply("ev-r2", "closed-doc"));
    poll([]);
    // The key-less round closed; the document's is still open.
    expect(getDeliveryState(T, 1).state).toBe("awaiting-poll");
    poll(["pending-doc"]);
    expect(getDeliveryState(T, 1).state).toBe("polled");
    cleanup();
  });

  it("a chat forward pushed without a noted row key is key-less, whatever document it names", () => {
    const { cleanup } = collectEvents();
    _pushEventForTests({
      id: "ev-keyed-chat",
      type: "chat:message",
      timestamp: Date.now(),
      documentId: "pending-doc",
      payload: { messageId: "msg-k", text: "hello", replyTo: null, anchor: null },
    });
    poll([]);
    expect(getDeliveryState(T, 1).state).toBe("polled");
    cleanup();
  });

  it("the Solo release wake is key-less: any poll closes it", () => {
    const { cleanup } = collectEvents();
    emitModeReleaseWake();
    poll([]);
    expect(getDeliveryState(T, 1).state).toBe("polled");
    cleanup();
  });
});

// --- Subscriber error isolation ---

describe("subscriber error isolation", () => {
  it("a throwing subscriber does not prevent other subscribers from receiving events", () => {
    const received: TandemEvent[] = [];

    const badSub = () => {
      throw new Error("bad subscriber");
    };
    const goodSub = (event: TandemEvent) => {
      received.push(event);
    };

    subscribe(badSub, "external");
    subscribe(goodSub, "external");

    const doc = new Y.Doc();
    attachObservers("error-doc", doc);
    const map = doc.getMap(Y_MAP_ANNOTATIONS);

    map.set("ann_err", {
      id: "ann_err",
      type: "comment",
      author: "user",
      content: "test",
      status: "pending",
      textSnapshot: "hello",
      range: { from: 0, to: 5 },
    });

    expect(received).toHaveLength(1);

    unsubscribe(badSub);
    unsubscribe(goodSub);
    detachObservers("error-doc");
    doc.destroy();
  });
});

// --- Selection buffering (#188) ---

describe("selection buffering", () => {
  let doc: Y.Doc;

  beforeEach(() => {
    vi.useFakeTimers();
    doc = new Y.Doc();
    attachObservers("sel-doc", doc);
  });

  afterEach(() => {
    detachObservers("sel-doc");
    doc.destroy();
    vi.useRealTimers();
  });

  it("does not buffer cursor-only selections (from === to)", () => {
    const awareness = doc.getMap(Y_MAP_USER_AWARENESS);
    awareness.set("selection", { from: 42, to: 42, timestamp: Date.now() });
    vi.advanceTimersByTime(SELECTION_DWELL_DEFAULT_MS * 2);

    expect(getBufferedSelection("sel-doc")).toBeUndefined();
  });

  it("buffers real text selections after dwell (no event emitted)", () => {
    const { events, cleanup } = collectEvents();
    const awareness = doc.getMap(Y_MAP_USER_AWARENESS);

    awareness.set("selection", {
      from: 10,
      to: 50,
      selectedText: "some selected text",
      timestamp: Date.now(),
    });

    vi.advanceTimersByTime(SELECTION_DWELL_DEFAULT_MS);

    // No selection:changed event emitted
    expect(events).toHaveLength(0);
    // But selection is buffered
    // (#1123 A2: the buffer also keeps the record's `stamp`, server-side only.)
    expect(getBufferedSelection("sel-doc")).toMatchObject({
      from: 10,
      to: 50,
      selectedText: "some selected text",
    });
    cleanup();
  });

  it("buffers with empty selectedText when field is missing", () => {
    const awareness = doc.getMap(Y_MAP_USER_AWARENESS);
    awareness.set("selection", { from: 10, to: 50, timestamp: Date.now() });
    vi.advanceTimersByTime(SELECTION_DWELL_DEFAULT_MS);

    expect(getBufferedSelection("sel-doc")).toMatchObject({
      from: 10,
      to: 50,
      selectedText: "",
    });
  });

  it("does not buffer for MCP-origin selection writes", () => {
    const awareness = doc.getMap(Y_MAP_USER_AWARENESS);

    doc.transact(() => {
      awareness.set("selection", {
        from: 10,
        to: 50,
        selectedText: "test",
        timestamp: Date.now(),
      });
    }, MCP_ORIGIN);

    vi.advanceTimersByTime(SELECTION_DWELL_DEFAULT_MS * 2);
    expect(getBufferedSelection("sel-doc")).toBeUndefined();
  });

  it("clears buffer when selection is cleared (from === to)", () => {
    const awareness = doc.getMap(Y_MAP_USER_AWARENESS);

    // Buffer a selection
    awareness.set("selection", { from: 5, to: 20, selectedText: "hello" });
    vi.advanceTimersByTime(SELECTION_DWELL_DEFAULT_MS);
    expect(getBufferedSelection("sel-doc")).toBeDefined();

    // Clear selection
    awareness.set("selection", { from: 3, to: 3 });
    expect(getBufferedSelection("sel-doc")).toBeUndefined();
  });
});

// --- reattachObservers (doc swap on Hocuspocus onLoadDocument) ---

describe("reattachObservers", () => {
  it("stops emitting events from the old doc and starts emitting from the new one", () => {
    const { events, cleanup } = collectEvents();

    const oldDoc = new Y.Doc();
    attachObservers("swap-doc", oldDoc);

    // Write to old doc — should emit
    const oldMap = oldDoc.getMap(Y_MAP_ANNOTATIONS);
    oldMap.set("ann_old", {
      id: "ann_old",
      type: "comment",
      author: "user",
      content: "from old doc",
      status: "pending",
      textSnapshot: "old text",
      range: { from: 0, to: 5 },
    });
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("annotation:created");

    // Simulate Hocuspocus doc swap: reattach to a new doc
    const newDoc = new Y.Doc();
    reattachObservers("swap-doc", newDoc);

    // Write to old doc — should NOT emit (observers detached)
    oldMap.set("ann_old_2", {
      id: "ann_old_2",
      type: "comment",
      author: "user",
      content: "stale write",
      status: "pending",
      textSnapshot: "stale",
      range: { from: 0, to: 5 },
    });
    expect(events).toHaveLength(1); // Still 1 — old doc write was ignored

    // Write to new doc — should emit
    const newMap = newDoc.getMap(Y_MAP_ANNOTATIONS);
    newMap.set("ann_new", {
      id: "ann_new",
      type: "comment",
      author: "user",
      content: "from new doc",
      status: "pending",
      textSnapshot: "new text",
      range: { from: 0, to: 5 },
    });
    expect(events).toHaveLength(2);
    const newEvent = events[1];
    if (newEvent.type !== "annotation:created") {
      throw new Error("expected annotation:created event");
    }
    expect(newEvent.payload.annotationId).toBe("ann_new");

    detachObservers("swap-doc");
    oldDoc.destroy();
    newDoc.destroy();
    cleanup();
  });

  it("preserves the documentId in events emitted from the new doc", () => {
    const { events, cleanup } = collectEvents();

    const doc1 = new Y.Doc();
    attachObservers("my-room", doc1);

    const doc2 = new Y.Doc();
    reattachObservers("my-room", doc2);

    const map = doc2.getMap(Y_MAP_ANNOTATIONS);
    map.set("ann_room", {
      id: "ann_room",
      type: "comment",
      author: "user",
      content: "room test",
      status: "pending",
      textSnapshot: "room",
      range: { from: 0, to: 5 },
    });

    expect(events).toHaveLength(1);
    expect(events[0].documentId).toBe("my-room");

    detachObservers("my-room");
    doc1.destroy();
    doc2.destroy();
    cleanup();
  });

  it("still filters MCP_ORIGIN writes after swap", () => {
    const { events, cleanup } = collectEvents();
    const doc1 = new Y.Doc();
    attachObservers("origin-swap-doc", doc1);

    const doc2 = new Y.Doc();
    reattachObservers("origin-swap-doc", doc2);

    // MCP-origin write to new doc should be filtered
    const map = doc2.getMap(Y_MAP_ANNOTATIONS);
    doc2.transact(() => {
      map.set("ann_mcp", {
        id: "ann_mcp",
        type: "comment",
        author: "claude",
        content: "echo",
        status: "pending",
        textSnapshot: "echo text",
        range: { from: 0, to: 5 },
      });
    }, MCP_ORIGIN);

    expect(events).toHaveLength(0);

    detachObservers("origin-swap-doc");
    doc1.destroy();
    doc2.destroy();
    cleanup();
  });

  it("is idempotent — reattaching to the same doc twice does not duplicate events", () => {
    const { events, cleanup } = collectEvents();

    const doc = new Y.Doc();
    attachObservers("idempotent-doc", doc);
    reattachObservers("idempotent-doc", doc);
    reattachObservers("idempotent-doc", doc);

    const map = doc.getMap(Y_MAP_ANNOTATIONS);
    map.set("ann_idem", {
      id: "ann_idem",
      type: "comment",
      author: "user",
      content: "once only",
      status: "pending",
      textSnapshot: "idem",
      range: { from: 0, to: 5 },
    });

    expect(events).toHaveLength(1);

    detachObservers("idempotent-doc");
    doc.destroy();
    cleanup();
  });
});

// --- detachObservers edge cases ---

describe("detachObservers edge cases", () => {
  it("detachObservers on a never-attached doc does not throw", () => {
    expect(() => detachObservers("never-attached-doc")).not.toThrow();
  });
});

// --- File-sync context registry (durable annotations) ---
//
// reattachObservers re-registers the annotation file-writer observer against
// the new Y.Doc after a Hocuspocus doc swap. If this branch regresses,
// disk persistence silently stops on every first-browser-connect — the
// plan's #1 silent-failure mode. Guard it with a test that proves a
// post-swap Y.Map write reaches the store via the re-registered observer.

describe("reattachObservers — file-sync context rebind", () => {
  it("rebinds the annotation observer to the new Y.Doc on swap", async () => {
    const { setFileSyncContext, clearFileSyncContext } = await import(
      "../../src/server/events/queue.js"
    );
    const { MCP_ORIGIN: mcpOrigin } = await import("../../src/shared/origins.js");

    const docName = "reattach-filesync-doc";
    const doc1 = new Y.Doc();
    const doc2 = new Y.Doc();

    // Minimal DocStore stub — we only care about queueWrite being called.
    const queueWriteSpy = vi.fn();
    const store = {
      load: async () => ({
        schemaVersion: 1 as const,
        docHash: "stub",
        meta: { filePath: "/virtual/doc.md", lastUpdated: 0 },
        annotations: [],
        tombstones: [],
        replies: [],
      }),
      queueWrite: queueWriteSpy,
      flush: async () => {},
      cancelPendingWrite: () => {},
      clear: async () => {},
      isReadOnly: () => false,
      isDisabled: () => false,
    };

    // Imitate what file-opener.ts:wireAnnotationStore does — register a
    // real observer via the sync module and stash the context.
    const { registerAnnotationObserver } = await import("../../src/server/annotations/sync.js");
    const cleanup = registerAnnotationObserver({
      ydoc: doc1,
      store,
      docHash: "stub",
      meta: { filePath: "/virtual/doc.md" },
    });
    setFileSyncContext(
      docName,
      { ydoc: doc1, store, docHash: "stub", meta: { filePath: "/virtual/doc.md" } },
      cleanup,
    );

    // Simulate a Hocuspocus onLoadDocument swap.
    reattachObservers(docName, doc2);

    // Writing to the NEW doc must fire the re-registered observer → store.queueWrite.
    doc2.transact(() => {
      doc2.getMap(Y_MAP_ANNOTATIONS).set("ann_1", { id: "ann_1", rev: 1 });
    }, mcpOrigin);

    expect(queueWriteSpy).toHaveBeenCalledTimes(1);

    // And the OLD doc must no longer trigger writes — the old observer
    // should have been disposed before the rebind.
    queueWriteSpy.mockClear();
    doc1.transact(() => {
      doc1.getMap(Y_MAP_ANNOTATIONS).set("ann_ghost", { id: "ann_ghost", rev: 1 });
    }, mcpOrigin);
    expect(queueWriteSpy).not.toHaveBeenCalled();

    clearFileSyncContext(docName);
    doc1.destroy();
    doc2.destroy();
  });

  it("reattachObservers on a doc with no file-sync context is a no-op", () => {
    const doc = new Y.Doc();
    expect(() => reattachObservers("never-wired-doc", doc)).not.toThrow();
    doc.destroy();
  });

  // #333: A pending debounced write can still be queued against the store when
  // a Y.Doc swap happens. If the observer cleanup deletes the per-doc
  // tombstone ledger on swap, the pending snapshot thunk — invoked at flush
  // time — would persist `tombstones: []` and silently drop a real deletion.
  // The cleanup must skip tombstone wipe on `"swap"` and only drop the ledger
  // on `"close"`.
  it("preserves tombstones across a Y.Doc swap (#333)", async () => {
    const { setFileSyncContext, clearFileSyncContext } = await import(
      "../../src/server/events/queue.js"
    );
    const { recordTombstone, registerAnnotationObserver, getTombstones } = await import(
      "../../src/server/annotations/sync.js"
    );

    const docName = "tombstone-swap-doc";
    const docHash = "tombstone-hash";
    const filePath = "/virtual/tombstone.md";
    const doc1 = new Y.Doc();
    const doc2 = new Y.Doc();

    // Capture the snapshot thunk so we can invoke it at "flush" time, mirroring
    // what the real debounced store does at debounce-fire.
    let pendingThunk: (() => AnnotationDocV1) | null = null;
    const store = {
      load: async () => ({
        schemaVersion: 1 as const,
        docHash,
        meta: { filePath, lastUpdated: 0 },
        annotations: [],
        tombstones: [],
        replies: [],
      }),
      queueWrite: (thunk: () => AnnotationDocV1) => {
        pendingThunk = thunk;
      },
      flush: async () => {},
      cancelPendingWrite: () => {},
      clear: async () => {},
      isReadOnly: () => false,
      isDisabled: () => false,
    };

    const cleanup = registerAnnotationObserver({
      ydoc: doc1,
      store,
      docHash,
      meta: { filePath },
    });
    setFileSyncContext(docName, { ydoc: doc1, store, docHash, meta: { filePath } }, cleanup);

    // Record a tombstone, then trigger a user-intent mutation so the observer
    // queues a snapshot thunk against the store.
    recordTombstone(docHash, "ann_deleted", 0);
    doc1.transact(() => {
      doc1.getMap(Y_MAP_ANNOTATIONS).set("ann_trigger", { id: "ann_trigger", rev: 1 });
    }, MCP_ORIGIN);

    expect(pendingThunk).not.toBeNull();

    // Simulate the Hocuspocus onLoadDocument swap.
    reattachObservers(docName, doc2);

    // Flush: invoke the still-pending snapshot thunk that was queued against
    // the OLD doc. It must see the tombstone — both on the serialized
    // snapshot (what lands on disk) AND in the in-memory ledger.
    const persisted = pendingThunk!();

    expect(persisted.tombstones.map((t) => t.id)).toEqual(["ann_deleted"]);
    expect(getTombstones(docHash).map((t) => t.id)).toEqual(["ann_deleted"]);

    clearFileSyncContext(docName);
    doc1.destroy();
    doc2.destroy();
  });

  // Inverse contract: the close phase MUST drop the ledger. Without this
  // guard, a refactor that flipped the conditional would pass every other
  // test in the suite — the wipe only shows up as per-process memory growth
  // across many opens, which no unit test otherwise exercises.
  //
  // There is no default phase to flip: the cleanup's `phase` parameter is
  // required (#1695), so a caller that omits it is a compile error rather than
  // a silent `"close"` or `"swap"`.
  it("close-phase cleanup drops the tombstone ledger (#333)", async () => {
    const { recordTombstone, registerAnnotationObserver, getTombstones } = await import(
      "../../src/server/annotations/sync.js"
    );

    const docHash = "close-phase-hash";
    const filePath = "/virtual/close-phase.md";
    const ydoc = new Y.Doc();
    const store = {
      load: async () => ({
        schemaVersion: 1 as const,
        docHash,
        meta: { filePath, lastUpdated: 0 },
        annotations: [],
        tombstones: [],
        replies: [],
      }),
      queueWrite: vi.fn(),
      flush: async () => {},
      cancelPendingWrite: () => {},
      clear: async () => {},
      isReadOnly: () => false,
      isDisabled: () => false,
    };

    const cleanup = registerAnnotationObserver({ ydoc, store, docHash, meta: { filePath } });
    recordTombstone(docHash, "ann_close", 0);
    expect(getTombstones(docHash).map((t) => t.id)).toEqual(["ann_close"]);

    cleanup("close");

    expect(getTombstones(docHash)).toEqual([]);
    ydoc.destroy();
  });
});

// --- attachCtrlObservers (CTRL_ROOM chat observer) ---
// attachCtrlObservers calls getOrCreateDocument(CTRL_ROOM) internally.
// We mock the provider module at the top level (vi.mock is hoisted) and use
// a module-scoped variable that beforeEach can reassign before each test.

let _ctrlTestDoc: Y.Doc = new Y.Doc();
/** The document a quoting chat message is about. */
let _quotedDoc: Y.Doc | undefined;

// NOTE: vi.mock() is hoisted to file scope by Vitest. These mocks affect ALL tests
// in this file. This is currently safe because only attachCtrlObservers() calls
// getOrCreateDocument() -- attachObservers/reattachObservers take a Y.Doc parameter
// directly and are unaffected. If that changes, move CTRL_ROOM tests to a separate file.
vi.mock(import("../../src/server/yjs/provider.js"), () => ({
  getOrCreateDocument: () => _ctrlTestDoc,
  // #1447: registerDirtyObserver publishes its mirror through getDocument, which
  // resolves the LIVE room doc rather than the one it was handed. These tests
  // pass Y.Docs directly and never register them as rooms, so "no live doc" is
  // the truthful answer and the publish no-ops. Only the quoted-text tests set one.
  getDocument: () => _quotedDoc,
  // Read at module load by the window-copy route's body parser (#2837).
  MAX_SYNC_PAYLOAD_BYTES: 64 * 1024 * 1024,
}));

vi.mock(import("../../src/server/documents/registry.js"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/documents/registry.js")>()),
  getOpenDocs: () => new Map(),
}));

// Mock validateRange so we can control whether buffered selection offsets are kept
// or dropped. Default: return { ok: true } so offsets pass through.
//
// SPREADS THE REAL MODULE, and `null` delegates to the real `validateRange`.
// The all-stub version this replaced left every other export undefined, so the
// moment `ctrl-chat.ts` reached for a second one (`describeRangeFailure`) the
// observer threw — and it also meant no spec here could exercise the actual
// bounds logic, only the mock's own return value.
let _validateRangeResult: { ok: boolean } | null = { ok: true };
vi.mock(import("../../src/server/positions.js"), async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/server/positions.js")>();
  return {
    ...actual,
    validateRange: (...args: Parameters<typeof actual.validateRange>) =>
      (_validateRangeResult ?? actual.validateRange(...args)) as ReturnType<
        typeof actual.validateRange
      >,
  };
});

describe("attachCtrlObservers (CTRL_ROOM)", () => {
  beforeEach(() => {
    _ctrlTestDoc = new Y.Doc();
  });

  afterEach(() => {
    _ctrlTestDoc.destroy();
  });

  it("emits chat:message for user-authored chat messages", () => {
    const { events, cleanup } = collectEvents();

    attachCtrlObservers();

    const chatMap = _ctrlTestDoc.getMap(Y_MAP_CHAT);
    chatMap.set("msg_1", {
      id: "msg_1",
      author: "user",
      text: "Hello from the user",
      timestamp: Date.now(),
      documentId: "some-doc",
      read: false,
    });

    const chatEvents = events.filter((e) => e.type === "chat:message");
    expect(chatEvents).toHaveLength(1);
    expect(chatEvents[0].payload.text).toBe("Hello from the user");
    expect(chatEvents[0].payload.messageId).toBe("msg_1");

    cleanup();
  });

  it("ignores MCP-origin chat writes", () => {
    const { events, cleanup } = collectEvents();

    attachCtrlObservers();

    const chatMap = _ctrlTestDoc.getMap(Y_MAP_CHAT);
    _ctrlTestDoc.transact(() => {
      chatMap.set("msg_mcp", {
        id: "msg_mcp",
        author: "claude",
        text: "Claude reply",
        timestamp: Date.now(),
        documentId: "some-doc",
        read: false,
      });
    }, MCP_ORIGIN);

    expect(events.filter((e) => e.type === "chat:message")).toHaveLength(0);

    cleanup();
  });

  it("ignores non-user-authored chat messages", () => {
    const { events, cleanup } = collectEvents();

    attachCtrlObservers();

    const chatMap = _ctrlTestDoc.getMap(Y_MAP_CHAT);
    chatMap.set("msg_claude", {
      id: "msg_claude",
      author: "claude",
      text: "Claude speaking",
      timestamp: Date.now(),
      documentId: "some-doc",
      read: false,
    });

    expect(events.filter((e) => e.type === "chat:message")).toHaveLength(0);

    cleanup();
  });
});

// --- Chat attaches buffered selection (#188 integration) ---

describe("chat attaches buffered selection", () => {
  let selDoc: Y.Doc;

  beforeEach(() => {
    vi.useFakeTimers();
    _ctrlTestDoc = new Y.Doc();
    selDoc = new Y.Doc();
    _validateRangeResult = { ok: true };
    attachObservers("sel-chat-doc", selDoc);
    attachCtrlObservers();
  });

  afterEach(() => {
    detachObservers("sel-chat-doc");
    selDoc.destroy();
    _ctrlTestDoc.destroy();
    vi.useRealTimers();
  });

  it("attaches buffered selection with offsets to chat:message when range is valid", () => {
    const { events, cleanup } = collectEvents();

    // Buffer a selection on the document
    const awareness = selDoc.getMap(Y_MAP_USER_AWARENESS);
    awareness.set("selection", { from: 10, to: 50, selectedText: "selected text" });
    vi.advanceTimersByTime(SELECTION_DWELL_DEFAULT_MS);

    // Verify selection is buffered
    expect(getBufferedSelection("sel-chat-doc")).toBeDefined();

    // Send a chat message referencing the same document
    const chatMap = _ctrlTestDoc.getMap(Y_MAP_CHAT);
    chatMap.set("msg_sel_1", {
      id: "msg_sel_1",
      author: "user",
      text: "What about this passage?",
      timestamp: Date.now(),
      documentId: "sel-chat-doc",
      read: false,
    });

    const chatEvents = events.filter((e) => e.type === "chat:message");
    expect(chatEvents).toHaveLength(1);
    expect(chatEvents[0].payload.selection).toEqual({
      from: 10,
      to: 50,
      selectedText: "selected text",
    });

    cleanup();
  });

  describe("with a quote attached to the message", () => {
    const text = "First paragraph.\nSecond paragraph, the one selected.";
    const quote = "Second paragraph, the one selected.";
    const from = text.indexOf(quote);
    const to = from + quote.length;

    /** Send a message quoting `anchor`, and return the selection its event carries. */
    let sentCount = 0;
    function pushedWith(anchor: unknown, fields: Partial<ChatMessage> = {}) {
      const { events, cleanup } = collectEvents();
      const id = `msg_quote_${++sentCount}`;
      _ctrlTestDoc.getMap(Y_MAP_CHAT).set(id, {
        id,
        author: "user",
        text: "What about this?",
        timestamp: Date.now(),
        documentId: "sel-chat-doc",
        anchor,
        read: false,
        ...fields,
      });
      cleanup();
      const sent = events.filter((e) => e.type === "chat:message");
      expect(sent).toHaveLength(1);
      return sent[0].payload.selection;
    }

    beforeEach(() => {
      _quotedDoc = makeDoc(text);
      // The record the quote has to win over.
      selDoc
        .getMap(Y_MAP_USER_AWARENESS)
        .set("selection", { from: 0, to: 5, selectedText: "First" });
      vi.advanceTimersByTime(SELECTION_DWELL_DEFAULT_MS);
    });
    afterEach(() => {
      _quotedDoc = undefined;
    });

    it("carries the quote, not the buffered selection", () => {
      expect(pushedWith({ from, to, textSnapshot: quote })).toEqual({
        from,
        to,
        selectedText: quote,
      });
    });

    it("keeps the offsets of a quote that was cut", () => {
      const long = "l".repeat(CHAT_QUOTE_CAP + 50);
      _quotedDoc = makeDoc(long);
      const cut = cutQuote(long, CHAT_QUOTE_CAP);
      expect(pushedWith({ from: 0, to: long.length, textSnapshot: cut })).toEqual({
        from: 0,
        to: long.length,
        selectedText: cut,
      });
    });

    it("does not take a quote that only ends in dots for a cut one", () => {
      _quotedDoc = makeDoc("Wait for it");
      expect(pushedWith({ from: 0, to: 7, textSnapshot: "Wait..." })).toEqual({
        selectedText: "Wait...",
      });
      expect(pushedWith({ from: 0, to: 99, textSnapshot: "Wait for it" })).toEqual({
        selectedText: "Wait for it",
      });
    });

    it("cuts a quote longer than the editor would send", () => {
      const long = "l".repeat(CHAT_QUOTE_CAP * 2);
      expect(pushedWith({ from: 0, to: long.length, textSnapshot: long })).toEqual({
        selectedText: cutQuote(long, CHAT_QUOTE_CAP),
      });
    });

    it("drops offsets that no longer name the quoted text", () => {
      expect(pushedWith({ from: from - 3, to: to - 3, textSnapshot: quote })).toEqual({
        selectedText: quote,
      });
      expect(pushedWith({ from: "1", to, textSnapshot: quote })).toEqual({ selectedText: quote });
    });

    it("sends no selection with a message the editor says has no quote", () => {
      expect(pushedWith(undefined, { noQuote: true })).toBeUndefined();
      // Nor does the record wait for the next message.
      expect(pushedWith(undefined)).toBeUndefined();
    });

    it("falls back to the buffered selection for a malformed quote", () => {
      expect(pushedWith({ from, to })).toMatchObject({ selectedText: "First" });
    });
  });

  it("consumes the buffer: second chat message has no selection", () => {
    const { events, cleanup } = collectEvents();

    // Buffer a selection
    const awareness = selDoc.getMap(Y_MAP_USER_AWARENESS);
    awareness.set("selection", { from: 10, to: 50, selectedText: "selected text" });
    vi.advanceTimersByTime(SELECTION_DWELL_DEFAULT_MS);

    const chatMap = _ctrlTestDoc.getMap(Y_MAP_CHAT);

    // First chat consumes the buffer
    chatMap.set("msg_consume_1", {
      id: "msg_consume_1",
      author: "user",
      text: "First message",
      timestamp: Date.now(),
      documentId: "sel-chat-doc",
      read: false,
    });

    // Second chat — buffer is gone
    chatMap.set("msg_consume_2", {
      id: "msg_consume_2",
      author: "user",
      text: "Second message",
      timestamp: Date.now(),
      documentId: "sel-chat-doc",
      read: false,
    });

    const chatEvents = events.filter((e) => e.type === "chat:message");
    expect(chatEvents).toHaveLength(2);
    expect(chatEvents[0].payload.selection).toBeDefined();
    expect(chatEvents[1].payload.selection).toBeUndefined();

    // Buffer is empty
    expect(getBufferedSelection("sel-chat-doc")).toBeUndefined();

    cleanup();
  });

  it("chat message with no buffered selection has no selection field", () => {
    const { events, cleanup } = collectEvents();

    // No selection buffered — send chat directly
    const chatMap = _ctrlTestDoc.getMap(Y_MAP_CHAT);
    chatMap.set("msg_no_sel", {
      id: "msg_no_sel",
      author: "user",
      text: "Just a question",
      timestamp: Date.now(),
      documentId: "sel-chat-doc",
      read: false,
    });

    const chatEvents = events.filter((e) => e.type === "chat:message");
    expect(chatEvents).toHaveLength(1);
    expect(chatEvents[0].payload.selection).toBeUndefined();

    cleanup();
  });

  it("drops the offsets when the document is shortened below the buffered selection", () => {
    // The REAL `validateRange`, not the mock's canned answer: `_validateRangeResult
    // = null` delegates. Without it this whole describe block only ever proves
    // that the observer copies the mock's `ok` flag around.
    //
    // `getOrCreateDocument` is mocked to return `_ctrlTestDoc` for any id, so
    // that doc is what the observer validates against.
    const { events, cleanup } = collectEvents();
    _validateRangeResult = null;

    // A document long enough to hold [10, 50], then shortened under it.
    const fragment = _ctrlTestDoc.getXmlFragment("default");
    _ctrlTestDoc.transact(() => {
      const para = new Y.XmlElement("paragraph");
      fragment.insert(0, [para]);
      const t = new Y.XmlText();
      para.insert(0, [t]);
      t.insert(0, "x".repeat(80));
    });

    const awareness = selDoc.getMap(Y_MAP_USER_AWARENESS);
    awareness.set("selection", { from: 10, to: 50, selectedText: "xxxxxxxxxx" });
    vi.advanceTimersByTime(SELECTION_DWELL_DEFAULT_MS);
    expect(getBufferedSelection("sel-chat-doc")).toBeDefined();

    // Now shorten it well below 50 — the offsets are past the end.
    _ctrlTestDoc.transact(() => {
      const para = fragment.get(0) as Y.XmlElement;
      const t = para.get(0) as Y.XmlText;
      t.delete(5, t.length - 5);
    });

    const chatMap = _ctrlTestDoc.getMap(Y_MAP_CHAT);
    chatMap.set("msg_shortened", {
      id: "msg_shortened",
      author: "user",
      text: "What about this?",
      timestamp: Date.now(),
      documentId: "sel-chat-doc",
      read: false,
    });

    const chatEvents = events.filter((e) => e.type === "chat:message");
    expect(chatEvents).toHaveLength(1);
    expect(chatEvents[0].payload.selection).toEqual({ selectedText: "xxxxxxxxxx" });

    cleanup();
  });

  it("falls back to text-only selection when validateRange fails", () => {
    const { events, cleanup } = collectEvents();
    _validateRangeResult = { ok: false };

    // Buffer a selection
    const awareness = selDoc.getMap(Y_MAP_USER_AWARENESS);
    awareness.set("selection", { from: 10, to: 50, selectedText: "stale text" });
    vi.advanceTimersByTime(SELECTION_DWELL_DEFAULT_MS);

    const chatMap = _ctrlTestDoc.getMap(Y_MAP_CHAT);
    chatMap.set("msg_stale", {
      id: "msg_stale",
      author: "user",
      text: "What about this?",
      timestamp: Date.now(),
      documentId: "sel-chat-doc",
      read: false,
    });

    const chatEvents = events.filter((e) => e.type === "chat:message");
    expect(chatEvents).toHaveLength(1);
    // Should have text but no offsets
    expect(chatEvents[0].payload.selection).toEqual({ selectedText: "stale text" });

    cleanup();
  });
});

// --- WS-A2: pushEvent Solo privacy hold (mode read hits the mocked _ctrlTestDoc) ---

describe("WS-A2 Solo privacy hold (pushEvent)", () => {
  let doc: Y.Doc;

  function setMode(mode: "solo" | "tandem" | undefined) {
    // readModeState() reads CTRL_ROOM via the hoisted provider mock (_ctrlTestDoc).
    const awareness = _ctrlTestDoc.getMap(Y_MAP_USER_AWARENESS);
    if (mode === undefined) awareness.delete(Y_MAP_MODE);
    else awareness.set(Y_MAP_MODE, mode);
  }

  beforeEach(() => {
    _ctrlTestDoc = new Y.Doc();
    doc = new Y.Doc();
    attachObservers("wsa2-doc", doc);
  });

  afterEach(() => {
    detachObservers("wsa2-doc");
    doc.destroy();
    _ctrlTestDoc.destroy();
  });

  function createUserComment(id: string) {
    doc.getMap(Y_MAP_ANNOTATIONS).set(id, {
      id,
      type: "comment",
      author: "user",
      content: "held thought",
      status: "pending",
      textSnapshot: "hello",
      range: { from: 0, to: 5 },
    });
  }

  it("holds a user comment in Solo — no fan-out, no buffer, no dedup tracking", () => {
    setMode("solo");
    const { events, cleanup } = collectEvents();

    createUserComment("ann_solo");

    expect(events).toHaveLength(0);
    expect(replaySince("")).toHaveLength(0); // never buffered
    expect(wasEmittedViaChannel("ann_solo")).toBe(false); // never tracked (release-safe)
    cleanup();
  });

  it("emits + tracks a user comment in Tandem (hold is Solo-only)", () => {
    setMode("tandem");
    const { events, cleanup } = collectEvents();

    createUserComment("ann_tandem");

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("annotation:created");
    expect(wasEmittedViaChannel("ann_tandem")).toBe(true);
    cleanup();
  });

  // The higher-severity half of the fail-closed rule: this hold drops CONTENT
  // (the comment body plus its textSnippet), not just timing. An absent mode key
  // is the post-restart state in which held items are still being withheld from
  // the pull surfaces (mode.ts#hideFromAI honours `heldInSolo` there), so pushing
  // one here would be the leak the whole hold exists to prevent.
  it("holds a user comment when the mode key is absent (indeterminate)", () => {
    setMode(undefined);
    const { events, cleanup } = collectEvents();

    createUserComment("ann_indeterminate");

    expect(events).toHaveLength(0);
    expect(replaySince("")).toHaveLength(0); // never buffered
    expect(wasEmittedViaChannel("ann_indeterminate")).toBe(false);
    cleanup();
  });

  it("holds a user reply in Solo", () => {
    setMode("solo");
    // Parent comment seeded via MCP origin so it emits nothing itself.
    doc.transact(() => {
      doc.getMap(Y_MAP_ANNOTATIONS).set("parent", {
        id: "parent",
        type: "comment",
        author: "user",
        content: "parent",
        status: "pending",
        textSnapshot: "hello",
        range: { from: 0, to: 5 },
      });
    }, MCP_ORIGIN);
    const { events, cleanup } = collectEvents();

    doc.getMap(Y_MAP_ANNOTATION_REPLIES).set("reply_solo", {
      id: "reply_solo",
      annotationId: "parent",
      author: "user",
      text: "my private reply",
      timestamp: Date.now(),
    });

    expect(events).toHaveLength(0);
    expect(wasEmittedViaChannel("reply_solo")).toBe(false);
    cleanup();
  });

  // The server's PRE-BUFFER hold stays narrow: accept/dismiss is still buffered
  // and still reaches in-process subscribers in Solo (the local-model
  // collaborator needs it). What changed in Phase 7 is that EXTERNAL forwarding
  // of it is now gated server-side rather than in the consumer — so this test
  // subscribes as "internal" to assert the narrowness it was written for.
  // External behaviour is covered in "Solo forwarder gate".
  it("does NOT hold accept/dismiss of a Claude annotation in Solo (narrow scope)", () => {
    setMode("solo");
    // Seed a Claude annotation via MCP (no event), then the user accepts it.
    const map = doc.getMap(Y_MAP_ANNOTATIONS);
    doc.transact(() => {
      map.set("claude_ann", {
        id: "claude_ann",
        type: "comment",
        author: "claude",
        content: "suggestion",
        status: "pending",
        textSnapshot: "hello",
        range: { from: 0, to: 5 },
      });
    }, MCP_ORIGIN);
    const { events, cleanup } = collectEvents("internal");

    // User accepts (browser-origin status flip) — must still be buffered and
    // delivered in-process even in Solo. It is withheld from EXTERNAL consumers
    // by the forwarder gate, not dropped here.
    const ann = map.get("claude_ann") as Record<string, unknown>;
    map.set("claude_ann", { ...ann, status: "accepted" });

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("annotation:accepted");
    cleanup();
  });

  // ── #1823 item 7: tracking ran BEFORE the forward decision was bound ──────
  //
  // `isUserPrivacyHeld` deliberately does NOT drop accept/dismiss or a
  // Claude-authored reply, so in Solo they reach the tracking line. With an
  // external consumer attached, the old order tracked them even though the
  // fan-out skips every external subscriber — so `wasEmittedViaChannel`
  // answered true and `tandem_checkInbox` stamped `alreadyPushed: true` on an
  // item nothing outside this process ever received.
  function seedClaudeAnnotation(id: string) {
    doc.transact(() => {
      doc.getMap(Y_MAP_ANNOTATIONS).set(id, {
        id,
        type: "comment",
        author: "claude",
        content: "suggestion",
        status: "pending",
        textSnapshot: "hello",
        range: { from: 0, to: 5 },
      });
    }, MCP_ORIGIN);
  }

  function accept(id: string) {
    const map = doc.getMap(Y_MAP_ANNOTATIONS);
    const ann = map.get(id) as Record<string, unknown>;
    map.set(id, { ...ann, status: "accepted" });
  }

  it("does not stamp a Solo-withheld accept, with an external consumer attached", () => {
    setMode("solo");
    seedClaudeAnnotation("ann_gate_solo");
    const { events, cleanup } = collectEvents("external");

    accept("ann_gate_solo");

    // Nothing left the process...
    expect(events).toHaveLength(0);
    // ...so the delivery hint must not claim otherwise.
    expect(wasEmittedViaChannel("ann_gate_solo")).toBe(false);
    cleanup();
  });

  it("still stamps the same accept in Tandem (kills a fix that never tracks)", () => {
    setMode("tandem");
    seedClaudeAnnotation("ann_gate_tandem");
    const { events, cleanup } = collectEvents("external");

    accept("ann_gate_tandem");

    expect(events).toHaveLength(1);
    expect(wasEmittedViaChannel("ann_gate_tandem")).toBe(true);
    cleanup();
  });

  it("stamps a chat:message even in Solo — chat forwards unconditionally", () => {
    // The carve-out the whole rationale leans on. Every other
    // `wasEmittedViaChannel` assertion in this file uses an annotation or reply
    // id, so a gate written as `readModeState() === "tandem" && …` would pass
    // both cases above and break only here.
    setMode("solo");
    const { events, cleanup } = collectEvents("external");

    _pushEventForTests({
      id: "evt_chat_gate",
      timestamp: Date.now(),
      type: "chat:message",
      payload: { messageId: "msg_gate", text: "hi", replyTo: null, anchor: null },
    });

    expect(events).toHaveLength(1);
    expect(wasEmittedViaChannel("msg_gate")).toBe(true);
    cleanup();
  });
});

// ── WS-A2 Phase 7: server-side Solo gate for EXTERNAL consumers ─────────────
//
// `isUserPrivacyHeld` drops the user's own annotation/reply content before it is
// buffered. This gate covers what that deliberately does not — accept/dismiss,
// Claude-authored replies, and document:* lifecycle. Those carry no content the
// AI can't already pull (Solo doesn't gate document reads) but they carry
// TIMING: they wake an idle session, which is exactly what Solo promises not to
// do. Enforcement used to live only in the consumer, so any process that opened
// /api/events got the full stream in Solo.
describe("Solo forwarder gate (external consumers)", () => {
  function setMode(mode: string | null) {
    const map = getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_USER_AWARENESS);
    if (mode === null) map.delete(Y_MAP_MODE);
    else map.set(Y_MAP_MODE, mode);
  }
  afterEach(() => setMode(null));

  function docEvent(id: string): TandemEvent {
    return {
      id,
      type: "document:opened",
      timestamp: Date.now(),
      documentId: "d1",
      payload: { fileName: "secret-plan.md", format: "md" },
    } as TandemEvent;
  }

  it("withholds document lifecycle from an external consumer in Solo", () => {
    setMode("solo");
    const external: TandemEvent[] = [];
    const cb = (e: TandemEvent) => external.push(e);
    subscribe(cb, "external");
    _pushEventForTests(docEvent("ev-ext-solo"));
    unsubscribe(cb);

    expect(external).toHaveLength(0);
  });

  // The launcher's supervisor subscribes here to wake an idle Claude (#1266).
  // It runs in-process but the CONSUMER is a separate `claude` process, so it
  // must register as "external" or Solo mode leaks straight past this gate into
  // a spawned model. The two tests above show both branches exist; this one
  // pins which branch the supervisor's default actually takes, because that is
  // a one-word decision in another file with no other detector.
  it("withholds from the launcher supervisor's default subscription in Solo", () => {
    setMode("solo");
    const seen: TandemEvent[] = [];
    const off = defaultSubscribeToEvents((e) => seen.push(e));
    _pushEventForTests(docEvent("ev-sup-solo"));
    off();

    expect(seen).toHaveLength(0);
  });

  // Positive control for the test above: same subscription, same event, mode
  // flipped. Without this, "withheld in Solo" would also pass if the default
  // subscription were broken outright and never delivered anything at all.
  it("delivers to the launcher supervisor's default subscription in Tandem", () => {
    setMode("tandem");
    const seen: TandemEvent[] = [];
    const off = defaultSubscribeToEvents((e) => seen.push(e));
    _pushEventForTests(docEvent("ev-sup-tandem"));
    off();

    expect(seen).toHaveLength(1);
  });

  // The in-process collaborator aborts in-flight runs on document:closed /
  // switched. Gating it would silently strand those runs — so the gate is
  // external-only, and this pins that.
  it("still delivers to in-process subscribers in Solo", () => {
    setMode("solo");
    const internal: TandemEvent[] = [];
    const cb = (e: TandemEvent) => internal.push(e);
    subscribe(cb, "internal");
    _pushEventForTests(docEvent("ev-int-solo"));
    unsubscribe(cb);

    expect(internal).toHaveLength(1);
  });

  // The mode key is ABSENT after a restart that lost or corrupted the CTRL_ROOM
  // session, and before the client's first ctrl broadcast lands. `readModeState`
  // calls that "indeterminate", and the pull surfaces already fail CLOSED on it
  // (mode.ts#hideFromAI). The push path must too: "we may have been in Solo and
  // no longer know" is the one state that must not take the deliver-everything
  // branch. Tested against the ABSENT key, not a "solo" value — a `!== "solo"`
  // gate passes every other test in this describe.
  it("withholds from an external consumer when the mode key is absent", () => {
    setMode(null);
    const external: TandemEvent[] = [];
    const cb = (e: TandemEvent) => external.push(e);
    subscribe(cb, "external");
    _pushEventForTests(docEvent("ev-ext-indeterminate"));
    unsubscribe(cb);

    expect(external).toHaveLength(0);
  });

  // …and the fail-closed direction must not cost the collaborator its aborts:
  // in-process delivery is unaffected by mode, indeterminate included.
  it("still delivers to in-process subscribers when the mode key is absent", () => {
    setMode(null);
    const internal: TandemEvent[] = [];
    const cb = (e: TandemEvent) => internal.push(e);
    subscribe(cb, "internal");
    _pushEventForTests(docEvent("ev-int-indeterminate"));
    unsubscribe(cb);

    expect(internal).toHaveLength(1);
  });

  it("delivers to external consumers again in Tandem", () => {
    setMode("tandem");
    const external: TandemEvent[] = [];
    const cb = (e: TandemEvent) => external.push(e);
    subscribe(cb, "external");
    _pushEventForTests(docEvent("ev-ext-tandem"));
    unsubscribe(cb);

    expect(external).toHaveLength(1);
  });

  // The gate reads mode LIVE per delivery, never stamped at push time. The
  // release route flips mode and THEN emits the wake in the same handler, so a
  // stamped value would swallow the one event the release exists to deliver.
  it("forwards the Solo→Tandem release wake to external consumers", () => {
    setMode("tandem"); // the route has already flipped by the time the wake fires
    const external: TandemEvent[] = [];
    const cb = (e: TandemEvent) => external.push(e);
    subscribe(cb, "external");
    emitModeReleaseWake();
    unsubscribe(cb);

    expect(external).toHaveLength(1);
    expect(external[0].type).toBe("annotation:created");
  });

  // replaySince is the HIGHER-risk branch: the unknown-id fallback returns the
  // entire buffer, driven by a client-controlled Last-Event-ID header.
  it("filters the replay path too, including the unknown-id fallback", () => {
    setMode("tandem");
    const cb = () => {};
    subscribe(cb, "external");
    _pushEventForTests(docEvent("ev-replay-1"));
    unsubscribe(cb);

    expect(replaySince("no-such-id").some((e) => e.id === "ev-replay-1")).toBe(true);

    setMode("solo");
    expect(replaySince("no-such-id").some((e) => e.id === "ev-replay-1")).toBe(false);
  });

  it("never gates chat, in either mode", () => {
    setMode("solo");
    const external: TandemEvent[] = [];
    const cb = (e: TandemEvent) => external.push(e);
    subscribe(cb, "external");
    _pushEventForTests({
      id: "ev-chat-solo",
      type: "chat:message",
      timestamp: Date.now(),
      payload: { messageId: "m1", text: "hi", replyTo: null, anchor: null },
    } as TandemEvent);
    unsubscribe(cb);

    expect(external).toHaveLength(1);
  });
});

// --- The delivery-state join's push half (Track B-2) ---

/**
 * `pushEvent` records a wake forward behind THREE conjuncts, and each one is a
 * different way for the join to tell a lie. These run against the real queue
 * rather than a mock because every conjunct is a property of `pushEvent`'s own
 * control flow — a mirror of the gate would agree with itself while the shipped
 * one drifted.
 */
describe("delivery-state forward recording (pushEvent)", () => {
  let doc: Y.Doc;

  beforeEach(() => {
    resetDeliveryStateForTests();
    _ctrlTestDoc = new Y.Doc();
    doc = new Y.Doc();
    attachObservers("delivery-doc", doc);
  });

  afterEach(() => {
    detachObservers("delivery-doc");
    doc.destroy();
    _ctrlTestDoc.destroy();
    resetDeliveryStateForTests();
  });

  function setMode(mode: "solo" | "tandem") {
    _ctrlTestDoc.getMap(Y_MAP_USER_AWARENESS).set(Y_MAP_MODE, mode);
  }

  /**
   * `getDeliveryState` takes `now` and the live external-consumer count as of
   * the production call site (`server.ts`) rather than closing over them.
   *
   * **The count is HARD-CODED to 1 and must stay that way. Do not pass
   * `getSubscriberCount()` here.** Production reads
   * `stranded = outstanding && (pendingAbandoned || externalConsumerCount === 0)`
   * (`src/server/events/delivery-state.ts:322`), and `getSubscriberCount()`
   * returns `externalSubscribers.size` -- the *same* quantity that gates the
   * wiring these tests exist to pin (`queue.ts`: `if (externalSubscribers.size
   * === 0) noteExternalConsumersGone()`). Feeding it in makes the
   * `externalConsumerCount === 0` disjunct a perfect proxy for
   * `pendingAbandoned`, so deleting that `noteExternalConsumersGone()` call
   * breaks nothing -- which is precisely the mutation the two tests below were
   * written to catch, and which an earlier draft of this helper re-armed.
   * Measured: with `getSubscriberCount()`, deleting the production call leaves
   * this file 67/67 green; with the hard-coded 1, it fails
   * `stops claiming a poll is owed...` and `keeps waiting while a SECOND...`.
   *
   * A constant 1 also reproduces what master effectively passed: the call was
   * argument-less, so `externalConsumerCount` was `undefined` and the `=== 0`
   * disjunct was permanently false, leaving `pendingAbandoned` the only route
   * to `consumer-detached`. `Date.now()` is real because master's `undefined`
   * `now` computed `waitingMs` as `NaN` on every call.
   */
  function currentDeliveryState() {
    return getDeliveryState(Date.now(), 1);
  }

  function createUserComment(id: string) {
    doc.getMap(Y_MAP_ANNOTATIONS).set(id, {
      id,
      type: "comment",
      author: "user",
      content: "please look at this",
      status: "pending",
      textSnapshot: "hello",
      range: { from: 0, to: 5 },
    });
  }

  it("records a forward when a wake-worthy event reaches an external consumer", () => {
    setMode("tandem");
    const { cleanup } = collectEvents("external");

    createUserComment("ann_delivery_1");

    expect(currentDeliveryState()).toMatchObject({ state: "awaiting-poll", forwardCount: 1 });
    cleanup();
  });

  it("records NOTHING with no consumer attached — that is the sound negative's case", () => {
    // The conjunct that keeps the join honest about who is at fault. With
    // nothing attached, "no poll followed" means nobody was listening, and
    // reporting it as an outstanding forward would convert a true "nothing is
    // attached" into a false "your message was delivered and sat unread".
    // `subscribers === 0` owns that story.
    setMode("tandem");

    createUserComment("ann_delivery_none");

    expect(currentDeliveryState()).toMatchObject({ state: "idle", forwardCount: 0 });
  });

  it("records nothing for an INTERNAL subscriber", () => {
    // The in-process local-model collaborator receiving an event says nothing
    // about whether it left this machine. Same rule `getSubscriberCount` and
    // `alreadyPushed` already follow.
    setMode("tandem");
    const { cleanup } = collectEvents("internal");

    createUserComment("ann_delivery_internal");

    expect(currentDeliveryState()).toMatchObject({ state: "idle", forwardCount: 0 });
    cleanup();
  });

  it("records nothing for a Solo-held event", () => {
    // A held event reaches no external consumer, so starting a wait clock for
    // it would count the user's own privacy choice as Claude ignoring them —
    // and then nag them about it during the mode they chose to be left alone in.
    setMode("solo");
    const { cleanup } = collectEvents("external");

    createUserComment("ann_delivery_solo");

    expect(currentDeliveryState()).toMatchObject({ state: "idle", forwardCount: 0 });
    cleanup();
  });

  it("records nothing for a Solo status flip, which the early return does NOT cover", () => {
    // The case the Solo test above cannot reach, and the only one that
    // exercises the `forwardExternally` conjunct at all — mutation-discovered:
    // deleting that conjunct broke no test until this one existed.
    //
    // The two Solo holds are different, not redundant. `isUserPrivacyHeld`
    // early-returns on user CONTENT (created/edited/user-reply) so it never
    // reaches the fan-out. A status flip on Claude's own annotation carries no
    // content the AI cannot already pull, so it is deliberately NOT held there
    // — it still has to reach the in-process collaborator. It is withheld from
    // external consumers one layer out, by `shouldForwardExternally`.
    //
    // So this event arrives at the recording line, is wake-worthy by prefix,
    // and has a live external subscriber — and was still handed to nobody.
    // Recording it would start a wait clock in Solo, the one mode whose whole
    // promise is not to tell an idle session the user is doing things.
    setMode("solo");
    const { events, cleanup } = collectEvents("external");

    _pushEventForTests({
      id: "evt_solo_accept",
      type: "annotation:accepted",
      timestamp: Date.now(),
      documentId: "delivery-doc",
      payload: { annotationId: "ann_claude_1", textSnippet: "test" },
    });

    expect(events).toHaveLength(0); // withheld from the external consumer...
    expect(currentDeliveryState()).toMatchObject({ state: "idle", forwardCount: 0 });
    cleanup();
  });

  it("records nothing for document:* lifecycle churn", () => {
    // Fired on every tab click. Counting it would keep the join permanently
    // "awaiting-poll" during ordinary navigation, which is indistinguishable
    // from the real symptom and would bury it.
    setMode("tandem");
    const { cleanup } = collectEvents("external");

    _pushEventForTests({
      id: "evt_doc_switch",
      type: "document:switched",
      timestamp: Date.now(),
      documentId: "delivery-doc",
      payload: { fileName: "delivery-doc.md" },
    });

    expect(currentDeliveryState()).toMatchObject({ state: "idle", forwardCount: 0 });
    cleanup();
  });

  it("records a forward for chat, the other half of the wake set", () => {
    setMode("tandem");
    const { cleanup } = collectEvents("external");

    _pushEventForTests({
      id: "evt_chat_delivery",
      type: "chat:message",
      timestamp: Date.now(),
      payload: { messageId: "msg_1", text: "are you there?" },
    } as TandemEvent);

    expect(currentDeliveryState()).toMatchObject({ state: "awaiting-poll", forwardCount: 1 });
    cleanup();
  });

  it("stops claiming a poll is owed when the last consumer unsubscribes", () => {
    // Mutation-discovered: deleting the `noteExternalConsumersGone()` call from
    // `unsubscribe` broke no test, because the delivery-state unit tests call
    // that function directly and so verify the function, not the WIRING.
    //
    // The bug it guards: the "something was attached" conjunct is evaluated at
    // push time and never again. A shim whose host exits, or a launcher child
    // that crashes, leaves the forward outstanding forever — and /health then
    // reports `push.subscribers: 0` beside `state: "awaiting-poll"` with
    // waitingMs climbing for days. Two fields on one response contradicting
    // each other, the sound negative being the one telling the truth.
    setMode("tandem");
    const { cleanup } = collectEvents("external");

    createUserComment("ann_delivery_detach");
    expect(currentDeliveryState().state).toBe("awaiting-poll");

    cleanup(); // the consumer goes away

    expect(currentDeliveryState().state).toBe("consumer-detached");
  });

  it("keeps waiting while a SECOND consumer is still attached", () => {
    // The hook fires on the transition to zero, not on every unsubscribe —
    // otherwise one of two attached consumers leaving would falsely abandon a
    // forward the other is still perfectly able to act on.
    setMode("tandem");
    const first = collectEvents("external");
    const second = collectEvents("external");

    createUserComment("ann_delivery_two_consumers");
    first.cleanup();

    expect(currentDeliveryState().state).toBe("awaiting-poll");
    second.cleanup();
    expect(currentDeliveryState().state).toBe("consumer-detached");
  });

  it("counts the supervisor's subscription, which never speaks SSE", () => {
    // The case that made this measurement worth building on the handoff leg
    // rather than the consumer-ack leg. The launcher's supervisor wakes its
    // child over stdin and never POSTs `/api/channel-awareness`, so a join
    // keyed on `push.lastEventAt` reads a working default desktop install as
    // "nothing was ever delivered" — forever.
    setMode("tandem");
    const seen: TandemEvent[] = [];
    const unsub = defaultSubscribeToEvents((e) => seen.push(e));

    createUserComment("ann_delivery_supervisor");

    expect(seen).toHaveLength(1);
    expect(currentDeliveryState()).toMatchObject({ state: "awaiting-poll", forwardCount: 1 });
    unsub();
  });
});
