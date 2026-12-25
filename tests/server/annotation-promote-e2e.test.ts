/**
 * AR5 import→promote→visible integration test. Exercises the chain in-process:
 *
 *   an imported private note (`seedImportedNotes`, written with withInternal)
 *     → privacy assertions (private notes, no channel emit)
 *     → promoteNotesToComments (real promote helper, withBrowser)
 *     → visibility assertions (channel emit + outbound comment shape)
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type * as Y from "yjs";

import { promoteNotesToComments } from "../../src/client/panels/annotation-actions.js";
import {
  attachObservers,
  detachObservers,
  resetForTesting,
} from "../../src/server/events/queue.js";
import type { Annotation } from "../../src/shared/types.js";
import { setCtrlMode } from "../helpers/ctrl-mode.js";
import { collectEvents } from "../helpers/event-collector.js";
import { seedImportedNotes } from "../helpers/imported-notes.js";
import { getAnnotationsMap, makeMarkdownDoc } from "../helpers/ydoc-factory.js";

// Plain body anchors (never a heading line, never crossing a `\n`).
const ANCHORS = ["simplify the onboarding flow", "dashboard needs a refresh"] as const;
const MARKDOWN =
  "## Project Overview\n\n" +
  "We should simplify the onboarding flow for new users.\n\n" +
  "The dashboard needs a refresh before launch.\n";

// Import-phase selector: freshly-seeded entries are author:"import" and carry
// no `promotedFrom`. Only called before the promote step (the after-state is read
// from the map directly), so author alone is the correct, sufficient filter.
function getImports(doc: Y.Doc): Annotation[] {
  return (Array.from(getAnnotationsMap(doc).values()) as Annotation[]).filter(
    (a) => a.author === "import",
  );
}

describe("AR5 import → promote → Claude-visible (integration)", () => {
  let doc: Y.Doc;

  beforeEach(() => {
    doc = makeMarkdownDoc(MARKDOWN);
    attachObservers("e2e-doc", doc);
    // The WS-A2 push hold fails CLOSED on an absent mode key ("indeterminate"),
    // so the promotion would emit nothing. Stand in for the connected client
    // that broadcasts Tandem.
    setCtrlMode("tandem");
  });

  afterEach(() => {
    detachObservers("e2e-doc");
    doc.destroy();
    resetForTesting();
  });

  it("private imported notes promote to Claude-visible comments", () => {
    const { events, cleanup } = collectEvents();

    // --- Import phase ---
    seedImportedNotes(doc, ANCHORS);
    const imports = getImports(doc);
    expect(imports).toHaveLength(ANCHORS.length);

    // Import path is withInternal → channel-skipped: nothing surfaced to Claude.
    expect(events).toHaveLength(0);

    // --- Promote phase ---
    const ids = imports.map((a) => a.id);
    const promoted = promoteNotesToComments(doc, ids);
    expect(promoted).toBe(ids.length);

    // Channel visibility (gate keys on author/type + note predecessor).
    const created = events.filter((e) => e.type === "annotation:created");
    expect(created).toHaveLength(ids.length);
    expect(created.every((e) => e.payload.annotationType === "comment")).toBe(true);

    // Stored shape only — this block reads the Y.Map directly and calls no MCP
    // handler. It said "AND MCP-read surface (audience/type≠note)" until Unit
    // 8g, which is wrong twice over: nothing here invokes a read surface, and
    // `audience` is not a field either one consults. `tandem_getAnnotations`
    // gates on `type !== "note"` plus `hideFromAI`, and `checkInbox`'s
    // user-actions bucket on `author === "user" && type === "comment"` — see
    // `annotations/projection.ts:20-27`, which names all four read sites and
    // tracks the audience gap as #1619. The pull surface is driven for real in
    // `annotation-promote-pull-surface.test.ts`; `audience` stays asserted here
    // because it IS what the channel narrow reads.
    const after = Array.from(getAnnotationsMap(doc).values()) as Annotation[];
    for (const ann of after) {
      expect(ann.type).toBe("comment");
      expect(ann.author).toBe("user");
      expect(ann.audience).toBe("outbound");
      expect(ann.promotedFrom).toBe("note");
    }

    cleanup();
  });
});
