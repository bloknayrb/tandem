/**
 * The cost of the waiting decision (#2358 PR 3b-2b4c, ADR-054's 3b-2b4c
 * amendment; the two flip-blocker rows "Waiting's cost is unmeasured
 * (3b-2b1b)" and "The waiting decision's cost is unmeasured
 * (3b-2b1b-chat)"). A measurement, not a speed gate: it records the numbers
 * and asserts only call counts and the answers, plus one bound loose enough
 * that a loaded Windows CI runner cannot reach it (`vitest-windows` runs the
 * suite). Set `TANDEM_MEASURE_WAITING=1` to print the numbers to stderr.
 *
 * The world is large and realistic: 50 open documents Tandem's Claude holds,
 * each with 100 user comments and 100 Claude comments carrying one user
 * reply (200 annotations, 100 replies), and 500 user chat rows. Both
 * questions are measured at their worst case, where nothing is waiting so
 * no scan stops early:
 *
 * - every comment and reply was handed to Tandem's Claude and acknowledged
 *   (real cursor-less `tandem_checkInbox` polls), so `documentWaiting` reads
 *   every annotation, every reply list and the registry for each item;
 * - every chat row is unread and on a document a terminal holds, so the chat
 *   side's `owedToFreshReader` clones and schema-parses all 500, and the
 *   waiting decision reads each one's standing before finding none is
 *   Tandem's Claude's.
 *
 * Platform: no files; synthetic paths only.
 */

import type { Client } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { addUserReply } from "../../src/server/annotations/lifecycle.js";
import { broadcastOpenDocs } from "../../src/server/documents/registry.js";
import {
  addDoc,
  removeDoc,
  resetPublished,
  setActiveDocId,
} from "../../src/server/documents/registry-testing.js";
import { ownershipChatSide } from "../../src/server/inbox/chat-settle.js";
import {
  handOverDocumentInbox,
  resetInbox,
  setWaitingWrittenSinceForTests,
} from "../../src/server/inbox/state.js";
import { documentWaiting, oldestDocumentWaiting } from "../../src/server/inbox/waiting.js";
import { registerAnnotationTools } from "../../src/server/mcp/annotations.js";
import { populateYDoc, registerDocumentTools } from "../../src/server/mcp/document.js";
import { getOpenDocs } from "../../src/server/mcp/document-service.js";
import { deliveryRegistry } from "../../src/server/mcp/inbox-cursor.js";
import { registerAwarenessTools } from "../../src/server/mcp/inbox-tools.js";
import { setDocOwner } from "../../src/server/ownership/changes.js";
import { noteTransportRegistered } from "../../src/server/ownership/lifecycle.js";
import { tandemWorkWaiting } from "../../src/server/ownership/published.js";
import { noteRecordPoll } from "../../src/server/ownership/records.js";
import {
  setOldestWaitingProbe,
  setOpenDocumentIdsSource,
  setOwnershipChatPublishSink,
  setOwnershipChatSide,
  setOwnershipInboxHandover,
  setOwnershipPublishSink,
  setOwnershipSeqSource,
  setTandemPresenceSource,
  setTransportView,
  setWaitingProbe,
} from "../../src/server/ownership/seams.js";
import { resetOwnershipForTests } from "../../src/server/ownership/test-seams.js";
import { TANDEM_OWNER_ID, type TransportViewEntry } from "../../src/server/ownership/types.js";
import {
  requestOwnershipChatPublish,
  requestOwnershipPublish,
  runOwnershipTickForTests,
  startOwnershipPublishing,
  stopOwnershipPublishingForTests,
} from "../../src/server/ownership-publish.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { CTRL_ROOM, Y_MAP_ANNOTATIONS, Y_MAP_CHAT } from "../../src/shared/constants.js";
import { withBrowser, withInternal } from "../../src/shared/origins.js";
import { setCtrlMode } from "../helpers/ctrl-mode.js";
import {
  expectDeliveryRoundsLive,
  useKeyedDeliveryRounds,
} from "../helpers/delivery-round-seam.js";
import { parseResult, setupMcpServer } from "../helpers/mcp-harness.js";
import { asTestCaller } from "../helpers/ownership-caller.js";

// The delivery-round seam as index.ts wires it: flag on, polls run keyed rounds.
useKeyedDeliveryRounds();

const A = "claude:waiting-cost-a";
const TANDEM = TANDEM_OWNER_ID;
const DOCUMENTS = 50;
const USER_COMMENTS = 100;
const CLAUDE_COMMENTS = 100;
const CHAT_ROWS = 500;
const RUNS = 20;
/** Far above anything measured (see the ADR); only a hang or a blow-up reaches it. */
const LOOSE_BOUND_MS = 5_000;

let client: Client;
let close: (() => Promise<void>) | undefined;
let view: TransportViewEntry[];
let callingAs = TANDEM;
let clock = 1_000;
let probeCalls = 0;
const docIds: string[] = [];

const ctrl = () => getOrCreateDocument(CTRL_ROOM);
const chatMap = () => ctrl().getMap(Y_MAP_CHAT);

function mkDoc(id: string): Y.Doc {
  const ydoc = getOrCreateDocument(id);
  if (ydoc.getXmlFragment("default").length === 0) {
    populateYDoc(ydoc, "Hello world, this is a test document for the waiting cost.");
  }
  addDoc(id, { id, filePath: `/tmp/${id}.md`, format: "md", readOnly: false, source: "file" });
  return ydoc;
}

function comment(ydoc: Y.Doc, id: string, author: "user" | "claude"): void {
  withBrowser(ydoc, () =>
    ydoc.getMap(Y_MAP_ANNOTATIONS).set(id, {
      id,
      author,
      type: "comment",
      audience: "outbound",
      range: { from: 0, to: 5 },
      content: `text of ${id}`,
      status: "pending",
      timestamp: clock++,
      rev: 1,
    }),
  );
}

async function pollAs(owner: string, args: Record<string, unknown>): Promise<void> {
  callingAs = owner;
  expectDeliveryRoundsLive();
  const result = await client.callTool({ name: "tandem_checkInbox", arguments: args });
  expect(parseResult(result).error, JSON.stringify(result).slice(0, 500)).toBe(false);
}

function timed<T>(fn: () => T): { value: T; ms: number } {
  const t0 = performance.now();
  const value = fn();
  return { value, ms: performance.now() - t0 };
}

function stats(samples: number[]): { median: number; max: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)] ?? 0, max: sorted.at(-1) ?? 0 };
}

const fmt = (n: number) => n.toFixed(2);

function record(line: string): void {
  if (process.env.TANDEM_MEASURE_WAITING === "1") process.stderr.write(`[waiting-cost] ${line}\n`);
}

beforeEach(async () => {
  vi.stubEnv("TANDEM_OWNERSHIP", "1");
  setWaitingWrittenSinceForTests(undefined);
  resetInbox();
  resetOwnershipForTests();
  for (const id of [...getOpenDocs().keys()]) removeDoc(id);
  withInternal(ctrl(), () => {
    for (const k of [...chatMap().keys()]) chatMap().delete(k);
  });
  probeCalls = 0;
  docIds.length = 0;
  view = [{ ownerId: A, openStreams: 1 }];
  setTransportView(() => view);
  noteTransportRegistered(A, { recordKind: "claude" });
  // The lines of `src/server/index.ts`, the probe counted.
  setOwnershipSeqSource(() => deliveryRegistry.counter);
  setOwnershipInboxHandover(handOverDocumentInbox);
  setOwnershipChatSide(ownershipChatSide);
  setWaitingProbe((documentId) => {
    probeCalls += 1;
    return documentWaiting(documentId);
  });
  setOpenDocumentIdsSource(() => getOpenDocs().keys());
  setTandemPresenceSource(() => true);
  setCtrlMode("tandem");
  ({ client, close } = await setupMcpServer(
    [registerAwarenessTools, registerDocumentTools, registerAnnotationTools],
    { dispatch: (fn) => asTestCaller(fn, { ownerId: callingAs }) },
  ));
  await client.listTools();

  // The terminal's document, which every chat row names.
  const theirs = "cost-theirs";
  mkDoc(theirs);
  setActiveDocId(theirs);
  setDocOwner(theirs, { ownerId: A, kind: "opened" }, "take", A);
  for (let d = 0; d < DOCUMENTS; d++) {
    const id = `cost-doc-${d}`;
    const ydoc = mkDoc(id);
    for (let i = 0; i < USER_COMMENTS; i++) comment(ydoc, `${id}-u${i}`, "user");
    for (let i = 0; i < CLAUDE_COMMENTS; i++) {
      const parent = `${id}-c${i}`;
      comment(ydoc, parent, "claude");
      const reply = addUserReply(ydoc, parent, `a reply on ${parent}`, () => {});
      expect(reply.kind).toBe("ok");
    }
    setDocOwner(id, { ownerId: TANDEM, kind: "default" }, "presence");
    docIds.push(id);
    expect(documentWaiting(id), "before the poll, its work is waiting").toBe(true);
    // Handed and acknowledged: a cursor-less poll acknowledges what it returns.
    await pollAs(TANDEM, { documentId: id });
  }
  withInternal(ctrl(), () => {
    for (let i = 0; i < CHAT_ROWS; i++) {
      const k = `cost-chat-${i}`;
      chatMap().set(k, {
        id: k,
        author: "user",
        text: `chat row ${i}`,
        timestamp: clock++,
        read: false,
        documentId: theirs,
      });
    }
  });
}, 120_000);

afterEach(async () => {
  await close?.();
  close = undefined;
  stopOwnershipPublishingForTests();
  resetPublished();
  setWaitingProbe(() => false);
  for (const id of [...getOpenDocs().keys()]) removeDoc(id);
  withInternal(ctrl(), () => {
    for (const k of [...chatMap().keys()]) chatMap().delete(k);
  });
  resetOwnershipForTests();
  resetInbox();
  setWaitingWrittenSinceForTests(undefined);
  vi.unstubAllEnvs();
});

describe("the waiting decision's cost (3b-2b4c's measurement)", () => {
  it(`records documentWaiting, owedToFreshReader and tandemWorkWaiting over ${DOCUMENTS} documents × ${USER_COMMENTS + CLAUDE_COMMENTS} annotations and ${CHAT_ROWS} chat rows`, () => {
    // documentWaiting, one document at a time (step 5's probe).
    const perDocument: number[] = [];
    for (let run = 0; run < 3; run++) {
      for (const id of docIds) {
        const { value, ms } = timed(() => documentWaiting(id));
        expect(value, id).toBe(false);
        perDocument.push(ms);
      }
    }
    // The chat side's scan (step 5's chat half, and each forward admit's scan).
    const owed: number[] = [];
    for (let run = 0; run < RUNS; run++) {
      const { value, ms } = timed(() => ownershipChatSide.owedToFreshReader());
      expect(value).toHaveLength(CHAT_ROWS);
      owed.push(ms);
    }
    // The whole decision (the supervisor's start-or-wake pass), another
    // session connected: every held document probed, the chat half read.
    const decision: number[] = [];
    probeCalls = 0;
    for (let run = 0; run < RUNS; run++) {
      const { value, ms } = timed(() => tandemWorkWaiting());
      expect(value).toBe(false);
      decision.push(ms);
    }
    expect(probeCalls, "one probe per held document per decision").toBe(DOCUMENTS * RUNS);

    // The chat half alone: the same scan step 5 makes when its probe answers
    // false (`tandemChatWaiting`, there filtered to the document), and the
    // scan each message forward's admit makes. Measured as the decision with
    // no held document: the documents go unowned (their handover re-owes
    // them, which does not matter here) and, the terminal connected, no
    // unheld document is probed.
    for (const id of docIds) setDocOwner(id, null, "presence");
    const chatHalf: number[] = [];
    probeCalls = 0;
    for (let run = 0; run < RUNS; run++) {
      const { value, ms } = timed(() => tandemWorkWaiting());
      expect(value).toBe(false);
      chatHalf.push(ms);
    }
    expect(probeCalls, "no document is probed").toBe(0);

    const doc = stats(perDocument);
    const half = stats(chatHalf);
    const chat = stats(owed);
    const whole = stats(decision);
    record(
      `documentWaiting per document: median ${fmt(doc.median)} ms, max ${fmt(doc.max)} ms (${perDocument.length} samples)`,
    );
    record(
      `owedToFreshReader over ${CHAT_ROWS} rows: median ${fmt(chat.median)} ms, max ${fmt(chat.max)} ms`,
    );
    record(
      `tandemWorkWaiting (${DOCUMENTS} held documents, ${CHAT_ROWS} rows): median ${fmt(whole.median)} ms, max ${fmt(whole.max)} ms`,
    );
    record(
      `the chat half alone (${CHAT_ROWS} rows, standing read for each): median ${fmt(half.median)} ms, max ${fmt(half.max)} ms`,
    );
    expect(whole.max).toBeLessThan(LOOSE_BOUND_MS);
    expect(half.max).toBeLessThan(LOOSE_BOUND_MS);
  }, 120_000);
});

describe("the check-in republish's cost (#2358 PR 5a-3; Bryan, 2026-11-24: 'Republish on check-in', then 'Recompute own docs (Recommended)')", () => {
  it(`records a check-in's republish for a session holding 1 document and for one holding ${DOCUMENTS}, over ${DOCUMENTS + 1} published documents`, async () => {
    // The same check-in with no published state wired, for comparison.
    const baseline: number[] = [];
    for (let run = 0; run < 5; run++) {
      const t0 = performance.now();
      await pollAs(TANDEM, {});
      await Promise.resolve();
      baseline.push(performance.now() - t0);
    }
    // The lines of `src/server/index.ts` for the published state, the scan counted.
    let scans = 0;
    setOldestWaitingProbe((documentId) => {
      scans += 1;
      return oldestDocumentWaiting(documentId);
    });
    let asked = 0;
    setOwnershipPublishSink((documentIds) => {
      asked += 1;
      requestOwnershipPublish(documentIds);
    });
    startOwnershipPublishing();
    broadcastOpenDocs();
    await Promise.resolve();

    /** One check-in's republish, as the microtask runs it after `noteRecordPoll`. */
    async function checkIn(owner: string): Promise<number> {
      const t0 = performance.now();
      noteRecordPoll(owner);
      await Promise.resolve();
      return performance.now() - t0;
    }
    // The terminal holds one document; Tandem's Claude holds the other fifty.
    const one: number[] = [];
    const all: number[] = [];
    for (let run = 0; run < RUNS; run++) {
      scans = 0;
      one.push(await checkIn(A));
      expect(scans, "the terminal's check-in scans its one document").toBe(1);
      scans = 0;
      all.push(await checkIn(TANDEM));
      expect(scans, "Tandem's Claude's check-in scans its fifty").toBe(DOCUMENTS);
    }
    // The full republish (step 4, the tick), for reference.
    const full: number[] = [];
    for (let run = 0; run < 5; run++) full.push(timed(() => runOwnershipTickForTests()).ms);
    // And a whole check-in through the real tool (`response.ts` calls
    // `noteRecordPoll` for every tandem_checkInbox): each asks one.
    const polls: number[] = [];
    asked = 0;
    for (let run = 0; run < 5; run++) {
      const t0 = performance.now();
      await pollAs(A, {});
      await Promise.resolve();
      polls.push(performance.now() - t0);
    }
    expect(asked, "one republish asked per real check-in").toBe(5);
    const before = stats(baseline);
    const oneDoc = stats(one);
    const allDocs = stats(all);
    const whole = stats(full);
    const poll = stats(polls);
    record(
      `a holder's cursor-less tandem_checkInbox without the published state: median ${fmt(before.median)} ms, max ${fmt(before.max)} ms`,
    );
    record(
      `check-in republish, holding 1 document: median ${fmt(oneDoc.median)} ms, max ${fmt(oneDoc.max)} ms`,
    );
    record(
      `check-in republish, holding ${DOCUMENTS} documents: median ${fmt(allDocs.median)} ms, max ${fmt(allDocs.max)} ms`,
    );
    record(
      `full republish (${DOCUMENTS + 1} published documents): median ${fmt(whole.median)} ms, max ${fmt(whole.max)} ms`,
    );
    record(
      `the terminal's tandem_checkInbox with its check-in republish: median ${fmt(poll.median)} ms, max ${fmt(poll.max)} ms`,
    );
    expect(allDocs.max).toBeLessThan(LOOSE_BOUND_MS);
  }, 120_000);
});

describe("the chat republish's cost (#2358 PR 5d)", () => {
  it(`records the chat republish a new user message asks, over ${CHAT_ROWS} chat rows and ${DOCUMENTS + 1} published documents`, async () => {
    // The lines of `src/server/index.ts` for the published state, the scan counted.
    let scans = 0;
    setOldestWaitingProbe((documentId) => {
      scans += 1;
      return oldestDocumentWaiting(documentId);
    });
    setOwnershipPublishSink(requestOwnershipPublish);
    setOwnershipChatPublishSink(requestOwnershipChatPublish);
    startOwnershipPublishing();
    broadcastOpenDocs();
    await Promise.resolve();
    await Promise.resolve();

    // Each new doc-less user message asks one chat republish (the chat map's
    // watch): every unanswered row's facts read once, and no document entry
    // rebuilt, since no document's chat waiting changed.
    const samples: number[] = [];
    for (let run = 0; run < RUNS; run++) {
      scans = 0;
      const t0 = performance.now();
      withInternal(ctrl(), () =>
        chatMap().set(`cost-new-${run}`, {
          id: `cost-new-${run}`,
          author: "user",
          text: `a new message ${run}`,
          timestamp: clock++,
          read: false,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      samples.push(performance.now() - t0);
      expect(scans, "a doc-less message rebuilds no document entry").toBe(0);
    }
    const chat = stats(samples);
    record(
      `chat republish (${CHAT_ROWS + RUNS} unanswered rows): median ${fmt(chat.median)} ms, max ${fmt(chat.max)} ms`,
    );
    expect(chat.max).toBeLessThan(LOOSE_BOUND_MS);
  }, 120_000);
});
