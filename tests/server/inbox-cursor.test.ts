/**
 * The caller-held `tandem_checkInbox` cursor (#2064, #2294).
 *
 * #2064: one reader's poll drained the process-wide ledger, so a second Claude
 * session never saw the items. #2294: the ledger and the chat `read` stamp were
 * committed before the response was delivered, so a lost response lost its
 * items. Under the cursor contract each reader's position lives in the cursor it
 * passes back, items repeat until acknowledged, and chat is stamped read on the
 * acknowledgement.
 *
 * Every row drives the REGISTERED handler over the in-memory MCP harness, so
 * the SDK's structured-output validation is in the loop. The cursor-less
 * contract keeps every other inbox suite green unmodified — that is the
 * compatibility proof; the rows below pin only what is new.
 */

import { readFileSync } from "node:fs";
import type { Client } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type * as Y from "yjs";
import { z } from "zod";
import { showClaudeCodeOffer } from "../../src/client/panels/chat-claude-code-offer.js";
import { chatPickup, isPickupStalled } from "../../src/client/panels/chat-pickup.js";
import { isStoreReadOnly } from "../../src/server/annotations/store.js";
import { appendClaudeChatMessage } from "../../src/server/chat/writes.js";
import { addDoc, removeDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import { resetForTesting as resetEventQueue } from "../../src/server/events/queue.js";
import { resetInbox } from "../../src/server/inbox/state.js";
import { populateYDoc } from "../../src/server/mcp/document.js";
import { getOpenDocs } from "../../src/server/mcp/document-service.js";
import { getDocumentStore, YDocStore } from "../../src/server/mcp/document-store.js";
import {
  CHAT_SCOPE,
  DeliveryRegistry,
  decodeCursor,
  deliveryRegistry,
  encodeCursor,
  MAX_CURSOR_ENTRIES,
  MAX_CURSOR_LENGTH,
  type ReaderCursor,
  type RegistryEntry,
  type ScopeView,
  seenBy,
} from "../../src/server/mcp/inbox-cursor.js";
import { registerAwarenessTools } from "../../src/server/mcp/inbox-tools.js";
import { checkInboxOutputShape } from "../../src/server/mcp/output-schemas.js";
import { noteTransportRegistered } from "../../src/server/ownership/lifecycle.js";
import { setTransportView } from "../../src/server/ownership/seams.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import {
  CTRL_ROOM,
  DELIVERY_STALL_MS,
  Y_MAP_ANNOTATION_REPLIES,
  Y_MAP_ANNOTATIONS,
  Y_MAP_CHAT,
  Y_MAP_MODE,
  Y_MAP_USER_AWARENESS,
} from "../../src/shared/constants.js";
import { withInternal } from "../../src/shared/origins.js";
import type { ChatMessage } from "../../src/shared/types.js";
import { setCtrlMode } from "../helpers/ctrl-mode.js";
import { countInInbox, inboxSources } from "../helpers/inbox-source.js";
import { parseResult, setupMcpServer } from "../helpers/mcp-harness.js";
import {
  ownershipTestDispatch,
  registerTestCallerRecord,
  TEST_OWNER_ID,
} from "../helpers/ownership-caller.js";
import { ownershipImportsOf } from "../helpers/ownership-source.js";

// #2358 scope PR: flag-on, a poll reads only what its record holds or may
// claim, so this suite's one caller is a registered record (see the helper).
registerTestCallerRecord();

vi.mock("../../src/server/annotations/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/server/annotations/store.js")>();
  return { ...actual, isStoreReadOnly: vi.fn(actual.isStoreReadOnly) };
});
vi.mock("../../src/server/mcp/document-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/server/mcp/document-store.js")>();
  return { ...actual, getDocumentStore: vi.fn(actual.getDocumentStore) };
});

const inboxSchema = z.object(checkInboxOutputShape);
type Inbox = z.infer<typeof inboxSchema>;

let client: Client;
let close: (() => Promise<void>) | undefined;

beforeEach(async () => {
  resetInbox();
  resetEventQueue();
  for (const id of [...getOpenDocs().keys()]) removeDoc(id);
  setActiveDocId(null);
  const ctrl = getOrCreateDocument(CTRL_ROOM);
  withInternal(ctrl, () => {
    ctrl.getMap(Y_MAP_USER_AWARENESS).delete(Y_MAP_MODE);
    ctrl.getMap(Y_MAP_CHAT).clear();
  });
  setCtrlMode("tandem");
  ({ client, close } = await setupMcpServer([registerAwarenessTools], {
    dispatch: ownershipTestDispatch,
  }));
});

afterEach(async () => {
  await close?.();
  close = undefined;
});

/** Open a document; ids must be unique per test, since Y.Docs outlive a test. */
function openDoc(id: string, opts: { active?: boolean } = {}) {
  const ydoc = getOrCreateDocument(id);
  populateYDoc(ydoc, "Some document text");
  addDoc(id, { id, filePath: `/tmp/${id}.md`, format: "md", readOnly: false, source: "file" });
  if (opts.active) setActiveDocId(id);
  return ydoc;
}

function userComment(ydoc: Y.Doc, id: string, extra: Record<string, unknown> = {}) {
  withInternal(ydoc, () =>
    ydoc.getMap(Y_MAP_ANNOTATIONS).set(id, {
      id,
      author: "user",
      type: "comment",
      audience: "outbound",
      range: { from: 0, to: 4 },
      content: "please look",
      status: "pending",
      timestamp: 1,
      rev: 1,
      ...extra,
    }),
  );
}

function claudeComment(ydoc: Y.Doc, id: string, extra: Record<string, unknown> = {}) {
  userComment(ydoc, id, { author: "claude", content: "a suggestion", ...extra });
}

function userReply(ydoc: Y.Doc, id: string, annotationId: string) {
  withInternal(ydoc, () =>
    ydoc
      .getMap(Y_MAP_ANNOTATION_REPLIES)
      .set(id, { id, annotationId, author: "user", text: "a reply", timestamp: 2 }),
  );
}

function chatMap() {
  return getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT);
}

function userChat(id: string, timestamp = 3) {
  const ctrl = getOrCreateDocument(CTRL_ROOM);
  withInternal(ctrl, () =>
    chatMap().set(id, { id, author: "user", text: "hello", timestamp, read: false }),
  );
}

async function pollRaw(args: { documentId?: string; cursor?: string } = {}) {
  return client.callTool({ name: "tandem_checkInbox", arguments: args });
}

async function poll(args: { documentId?: string; cursor?: string } = {}): Promise<Inbox> {
  const result = await pollRaw(args);
  expect(parseResult(result).error, JSON.stringify(result)).toBe(false);
  return inboxSchema.parse((result as { structuredContent: unknown }).structuredContent);
}

/** Every item id a poll returned, by bucket, for whole-response comparisons. */
function ids(data: Inbox) {
  return {
    userActions: data.userActions.map((a) => a.id),
    userResponses: data.userResponses.map((a) => `${a.id}:${a.status}`),
    userReplies: data.userReplies.map((r) => r.id),
    chatMessages: data.chatMessages.map((m) => m.id),
  };
}

function allIds(data: Inbox): string[] {
  const all = ids(data);
  return [...all.userActions, ...all.userResponses, ...all.userReplies, ...all.chatMessages];
}

function captureStderr() {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => spy.mockRestore());
}

describe("#2064: one reader's poll never hides an item from another", () => {
  it("a user reply on a Claude annotation reaches both readers, whoever polls first", async () => {
    const doc = openDoc("cur-2064", { active: true });
    claudeComment(doc, "c_parent");
    // Both sessions are already polling before the user replies.
    const a0 = (await poll({ cursor: "start" })).cursor;
    const b0 = (await poll({ cursor: "start" })).cursor;

    userReply(doc, "r_user", "c_parent");
    userComment(doc, "u_comment");
    userChat("msg_1");

    const a1 = await poll({ cursor: a0 });
    expect(ids(a1)).toEqual({
      userActions: ["u_comment"],
      userResponses: [],
      userReplies: ["r_user"],
      chatMessages: ["msg_1"],
    });
    // A acknowledges (its next poll), which stamps the chat read.
    const a2 = await poll({ cursor: a1.cursor });
    expect(allIds(a2)).toEqual([]);
    expect((chatMap().get("msg_1") as ChatMessage).read).toBe(true);

    // B is still owed every one of them.
    const b1 = await poll({ cursor: b0 });
    expect(ids(b1)).toEqual(ids(a1));
  });
});

describe("#2294: an item repeats until it is acknowledged", () => {
  it("polling again with the same cursor returns the same items; the next cursor does not", async () => {
    const doc = openDoc("cur-2294", { active: true });
    const c0 = (await poll({ cursor: "start" })).cursor;
    userComment(doc, "u_lost");
    userChat("msg_lost");

    const first = await poll({ cursor: c0 });
    expect(allIds(first)).toEqual(["u_lost", "msg_lost"]);
    // The response was lost: the caller still holds c0.
    const retry = await poll({ cursor: c0 });
    expect(ids(retry)).toEqual(ids(first));
    expect(retry.cursor).toBe(first.cursor);

    const acked = await poll({ cursor: retry.cursor });
    expect(allIds(acked)).toEqual([]);
    expect(acked.hasNew).toBe(false);
  });

  it("a response that fails validation hands out no cursor, and the next poll returns the same items", async () => {
    captureStderr();
    const doc = openDoc("cur-invalid", { active: true });
    const c0 = (await poll({ cursor: "start" })).cursor;
    userComment(doc, "u_invalid");
    vi.mocked(isStoreReadOnly).mockReturnValueOnce("no" as unknown as boolean);
    const broken = parseResult(await pollRaw({ cursor: c0 }));
    expect(broken.error).toBe(true);
    expect(allIds(await poll({ cursor: c0 }))).toEqual(["u_invalid"]);
  });
});

describe("chat read moves behind the acknowledgement", () => {
  it("stays unread on the returning poll, is stamped on the acknowledging one, and a repeat writes nothing", async () => {
    openDoc("cur-chat", { active: true });
    userChat("msg_ack");
    const returned = await poll({ cursor: "start" });
    expect(returned.chatMessages.map((m) => m.id)).toEqual(["msg_ack"]);
    expect((chatMap().get("msg_ack") as ChatMessage).read).toBe(false);

    await poll({ cursor: returned.cursor });
    expect((chatMap().get("msg_ack") as ChatMessage).read).toBe(true);

    // `afterTransaction` fires for EVERY transaction, empty ones included, so
    // this pins "opens no transaction", not just "changes nothing".
    const ctrl = getOrCreateDocument(CTRL_ROOM);
    let transactions = 0;
    const count = () => {
      transactions += 1;
    };
    ctrl.on("afterTransaction", count);
    onTestFinished(() => ctrl.off("afterTransaction", count));
    await poll({ cursor: returned.cursor });
    expect(transactions).toBe(0);
  });

  it("a cursor-less poll still stamps chat read on return and hands back `start`", async () => {
    userChat("msg_legacy");
    const data = await poll();
    expect(data.chatMessages.map((m) => m.id)).toEqual(["msg_legacy"]);
    expect(data.cursor).toBe("start");
    expect((chatMap().get("msg_legacy") as ChatMessage).read).toBe(true);
    // An empty string is treated as omitted.
    expect((await poll({ cursor: "" })).cursor).toBe("start");
  });

  it("chat a cursor-less caller drained still reaches a cursor reader whose mark is below it", async () => {
    const before = (await poll({ cursor: "start" })).cursor;
    userChat("msg_drained");
    expect((await poll()).chatMessages.map((m) => m.id)).toEqual(["msg_drained"]);
    expect((await poll({ cursor: before })).chatMessages.map((m) => m.id)).toEqual(["msg_drained"]);
    // …but not a FRESH reader: the cursor-less return counts as acknowledged.
    expect((await poll({ cursor: "start" })).chatMessages).toEqual([]);
  });

  it("a message real Claude answered with replyTo is not repeated; one the local model answered is", async () => {
    const b0 = (await poll({ cursor: "start" })).cursor;
    userChat("msg_answered");
    userChat("msg_local");
    const a = await poll({ cursor: "start" });
    expect(a.chatMessages.map((m) => m.id).sort()).toEqual(["msg_answered", "msg_local"]);
    await client.callTool({
      name: "tandem_reply",
      arguments: { text: "on it", replyTo: "msg_answered" },
    });
    expect(
      appendClaudeChatMessage("local answer", {
        replyTo: "msg_local",
        agentIdentity: { provider: "local-ollama", displayName: "Local" },
      }).ok,
    ).toBe(true);
    expect((await poll({ cursor: b0 })).chatMessages.map((m) => m.id)).toEqual(["msg_local"]);
  });

  it("a local-model chat notice is not an answer: the message is repeated (#1123 R3.2)", async () => {
    const b0 = (await poll({ cursor: "start" })).cursor;
    userChat("msg_noticed");
    const a = await poll({ cursor: "start" });
    expect(a.chatMessages.map((m) => m.id)).toEqual(["msg_noticed"]);
    for (const chatNotice of ["no-document", "no-local-model", "no-reply"] as const) {
      expect(appendClaudeChatMessage("notice", { replyTo: "msg_noticed", chatNotice }).ok).toBe(
        true,
      );
    }
    expect((await poll({ cursor: b0 })).chatMessages.map((m) => m.id)).toEqual(["msg_noticed"]);
  });
});

describe("the editor's pickup row counts a handed-out message as picked up", () => {
  /** What ChatPanel derives from the live chat map. */
  function livePickup(now: number) {
    return chatPickup(
      [...chatMap().values()].map((v) => v as ChatMessage),
      now,
    );
  }

  it("a message a cursor poll returned reads `received` while Claude works past the stall threshold without polling", async () => {
    userChat("msg_working");
    const handed = await poll({ cursor: "start" });
    expect(handed.chatMessages.map((m) => m.id)).toEqual(["msg_working"]);
    const live = chatMap().get("msg_working") as ChatMessage;
    // Re-delivery semantics are unchanged: still unacknowledged, so still unread.
    expect(live.read).toBe(false);
    expect(live.delivered).toBe(true);

    // Claude works for longer than DELIVERY_STALL_MS without polling again.
    const now = live.timestamp + DELIVERY_STALL_MS + 30_000;
    const pickup = livePickup(now);
    expect(pickup).toEqual({ kind: "received" });
    expect(isPickupStalled(pickup)).toBe(false);
    expect(showClaudeCodeOffer(true, chatMap().size, pickup)).toBe(false);

    // A lost response still loses nothing: the same cursor re-delivers it.
    expect((await poll({ cursor: "start" })).chatMessages.map((m) => m.id)).toEqual([
      "msg_working",
    ]);
  });

  it("a message no poll has returned still reads `waiting`, and one whose response failed validation is not stamped", async () => {
    captureStderr();
    userChat("msg_unpolled");
    const at = (chatMap().get("msg_unpolled") as ChatMessage).timestamp;
    expect(livePickup(at + DELIVERY_STALL_MS)).toEqual({
      kind: "waiting",
      waitedMs: DELIVERY_STALL_MS,
    });
    vi.mocked(isStoreReadOnly).mockReturnValueOnce("no" as unknown as boolean);
    expect(parseResult(await pollRaw({ cursor: "start" })).error).toBe(true);
    expect((chatMap().get("msg_unpolled") as ChatMessage).delivered).toBeUndefined();
  });

  it("a repeat hand-out writes nothing", async () => {
    userChat("msg_repeat");
    const first = await poll({ cursor: "start" });
    const ctrl = getOrCreateDocument(CTRL_ROOM);
    let transactions = 0;
    const count = () => {
      transactions += 1;
    };
    ctrl.on("afterTransaction", count);
    onTestFinished(() => ctrl.off("afterTransaction", count));
    expect((await poll({ cursor: "start" })).chatMessages.map((m) => m.id)).toEqual(["msg_repeat"]);
    expect(transactions).toBe(0);
    expect(first.chatMessages.map((m) => m.id)).toEqual(["msg_repeat"]);
  });
});

/**
 * The batch rule. Master's rule (and the flag-off rule) settles a batch's
 * earlier messages through the global received-sweep; with ownership on the
 * posts PR (#2358, R3) replaces the sweep by `settles`, written on the reply
 * row by the server. These cases test the rule each way: flag off they pin
 * master's sweep, and every one still applies flag on, where one caller is
 * every reader (`registerTestCallerRecord`), so `settles` must settle exactly
 * what the sweep did. The tool server is rebuilt after the stub, so its
 * registration reads the same flag as the handlers.
 */
function batchCases(): void {
  it("another session is not handed an earlier message the answering session acknowledged", async () => {
    const b0 = (await poll({ cursor: "start" })).cursor;
    userChat("msg_b1", 10);
    userChat("msg_b2", 11);
    const a = await poll({ cursor: "start" });
    expect(a.chatMessages.map((m) => m.id)).toEqual(["msg_b1", "msg_b2"]);
    await client.callTool({
      name: "tandem_reply",
      arguments: { text: "both done", replyTo: "msg_b2" },
    });
    // A acknowledges, then stops polling. B is not handed msg_b1 to answer again.
    expect((await poll({ cursor: a.cursor })).chatMessages).toEqual([]);
    expect((await poll({ cursor: b0 })).chatMessages).toEqual([]);
  });

  it("an earlier message nobody acknowledged is re-delivered — a duplicate, not a loss", async () => {
    const b0 = (await poll({ cursor: "start" })).cursor;
    userChat("msg_k1", 12);
    userChat("msg_k2", 13);
    expect((await poll({ cursor: "start" })).chatMessages.map((m) => m.id)).toEqual([
      "msg_k1",
      "msg_k2",
    ]);
    await client.callTool({
      name: "tandem_reply",
      arguments: { text: "re k2", replyTo: "msg_k2" },
    });
    // A never polls again.
    expect((await poll({ cursor: b0 })).chatMessages.map((m) => m.id)).toEqual(["msg_k1"]);
    expect((chatMap().get("msg_k1") as ChatMessage).read).toBe(false);
  });

  it("a response lost in transit loses nothing to a batch reply from a session that saw only the latest", async () => {
    // B is caught up; the user sends two messages.
    const b0 = (await poll({ cursor: "start" })).cursor;
    userChat("msg_l1", 14);
    userChat("msg_l2", 15);
    // B's poll validates (both stamped `delivered`) but the response is lost.
    expect((await poll({ cursor: b0 })).chatMessages.map((m) => m.id)).toEqual([
      "msg_l1",
      "msg_l2",
    ]);
    expect((chatMap().get("msg_l1") as ChatMessage).delivered).toBe(true);
    // A got only msg_l2, by push, and answers it.
    await client.callTool({
      name: "tandem_reply",
      arguments: { text: "re l2", replyTo: "msg_l2" },
    });
    // No model ever had msg_l1: B's retry, a cursor-less caller and a fresh one all get it.
    expect((await poll({ cursor: b0 })).chatMessages.map((m) => m.id)).toEqual(["msg_l1"]);
    expect((await poll({ cursor: "start" })).chatMessages.map((m) => m.id)).toEqual(["msg_l1"]);
    expect((chatMap().get("msg_l1") as ChatMessage).read).toBe(false);
    expect((await poll()).chatMessages.map((m) => m.id)).toEqual(["msg_l1"]);
  });

  it("a cursor-less return, whose response may be lost, answers nothing for a batch reply", async () => {
    // B's mark is below both messages.
    const b0 = (await poll({ cursor: "start" })).cursor;
    userChat("msg_n1", 18);
    userChat("msg_n2", 19);
    // A cursor-less caller is returned both (acked, stamped read); its response is lost.
    expect((await poll()).chatMessages.map((m) => m.id)).toEqual(["msg_n1", "msg_n2"]);
    // A saw only msg_n2, by push, and answers it.
    await client.callTool({
      name: "tandem_reply",
      arguments: { text: "re n2", replyTo: "msg_n2" },
    });
    expect((await poll({ cursor: b0 })).chatMessages.map((m) => m.id)).toEqual(["msg_n1"]);
  });

  it("nor does a fresh reader's acknowledgement of a message its mark passed without handing it over", async () => {
    const b0 = (await poll({ cursor: "start" })).cursor;
    userChat("msg_o1", 21);
    userChat("msg_o2", 22);
    expect((await poll()).chatMessages.map((m) => m.id)).toEqual(["msg_o1", "msg_o2"]); // lost
    // A fresh session is not handed them (they read as acknowledged), then acknowledges.
    const c = await poll({ cursor: "start" });
    expect(c.chatMessages).toEqual([]);
    await poll({ cursor: c.cursor });
    await client.callTool({
      name: "tandem_reply",
      arguments: { text: "re o2", replyTo: "msg_o2" },
    });
    expect((await poll({ cursor: b0 })).chatMessages.map((m) => m.id)).toEqual(["msg_o1"]);
  });

  it("the same across a restart: a `delivered` stamp from before it answers nothing", async () => {
    userChat("msg_m1", 16);
    userChat("msg_m2", 17);
    expect((await poll({ cursor: "start" })).chatMessages.map((m) => m.id)).toEqual([
      "msg_m1",
      "msg_m2",
    ]);
    // Restart without the restore sweep: the stamps survive, the registry does not.
    resetInbox();
    expect((chatMap().get("msg_m1") as ChatMessage).delivered).toBe(true);
    // A fresh session's response is lost, and A answers msg_m2 from a push.
    expect((await poll({ cursor: "start" })).chatMessages.map((m) => m.id)).toEqual([
      "msg_m1",
      "msg_m2",
    ]);
    await client.callTool({
      name: "tandem_reply",
      arguments: { text: "re m2", replyTo: "msg_m2" },
    });
    expect((await poll({ cursor: "start" })).chatMessages.map((m) => m.id)).toEqual(["msg_m1"]);
  });

  it("never answers a message no reader had been handed", async () => {
    const b0 = (await poll({ cursor: "start" })).cursor;
    userChat("msg_c2", 20);
    expect((await poll({ cursor: "start" })).chatMessages.map((m) => m.id)).toEqual(["msg_c2"]);
    // Sent after that hand-out with an OLDER timestamp (another browser's
    // clock), and returned to nobody before the reply.
    userChat("msg_c0", 5);
    await client.callTool({ name: "tandem_reply", arguments: { text: "done", replyTo: "msg_c2" } });
    expect((await poll({ cursor: b0 })).chatMessages.map((m) => m.id)).toEqual(["msg_c0"]);
    expect((chatMap().get("msg_c0") as ChatMessage).read).toBe(false);
  });

  it("never answers a message whose only hand-out failed validation", async () => {
    captureStderr();
    const b0 = (await poll({ cursor: "start" })).cursor;
    userChat("msg_g1", 60);
    userChat("msg_g2", 61);
    // The poll assigns both a seq, then fails its output check: nobody has them.
    vi.mocked(isStoreReadOnly).mockReturnValueOnce("no" as unknown as boolean);
    expect(parseResult(await pollRaw({ cursor: "start" })).error).toBe(true);
    // msg_g2 is answered from a push alone.
    await client.callTool({ name: "tandem_reply", arguments: { text: "done", replyTo: "msg_g2" } });
    expect((await poll({ cursor: b0 })).chatMessages.map((m) => m.id)).toEqual(["msg_g1"]);
  });

  it("never answers a message handed out after the target, though older", async () => {
    const b0 = (await poll({ cursor: "start" })).cursor;
    userChat("msg_e2", 40);
    const a = await poll({ cursor: "start" });
    expect(a.chatMessages.map((m) => m.id)).toEqual(["msg_e2"]);
    userChat("msg_e1", 35);
    const a2 = await poll({ cursor: a.cursor });
    expect(a2.chatMessages.map((m) => m.id)).toEqual(["msg_e1"]);
    // A acknowledges both, so only the hand-out order keeps msg_e1 out.
    await poll({ cursor: a2.cursor });
    await client.callTool({ name: "tandem_reply", arguments: { text: "done", replyTo: "msg_e2" } });
    expect((await poll({ cursor: b0 })).chatMessages.map((m) => m.id)).toEqual(["msg_e1"]);
  });

  it("never answers a message newer than the target, even in the same hand-out", async () => {
    const b0 = (await poll({ cursor: "start" })).cursor;
    userChat("msg_f1", 50);
    userChat("msg_f2", 51);
    const a = await poll({ cursor: "start" });
    expect(a.chatMessages.map((m) => m.id)).toEqual(["msg_f1", "msg_f2"]);
    await poll({ cursor: a.cursor }); // A acknowledges both.
    await client.callTool({
      name: "tandem_reply",
      arguments: { text: "first", replyTo: "msg_f1" },
    });
    expect((await poll({ cursor: b0 })).chatMessages.map((m) => m.id)).toEqual(["msg_f2"]);
  });

  it("never answers a message stamped newer than the target, though handed out before it", async () => {
    const b0 = (await poll({ cursor: "start" })).cursor;
    userChat("msg_h_new", 80);
    const a = await poll({ cursor: "start" });
    expect(a.chatMessages.map((m) => m.id)).toEqual(["msg_h_new"]);
    // A second browser whose clock runs behind.
    userChat("msg_h_old", 70);
    expect((await poll({ cursor: a.cursor })).chatMessages.map((m) => m.id)).toEqual(["msg_h_old"]);
    await client.callTool({
      name: "tandem_reply",
      arguments: { text: "done", replyTo: "msg_h_old" },
    });
    expect((await poll({ cursor: b0 })).chatMessages.map((m) => m.id)).toEqual(["msg_h_new"]);
  });

  it("a reply naming a message no poll returned answers only that message", async () => {
    const b0 = (await poll({ cursor: "start" })).cursor;
    userChat("msg_d1", 30);
    const a = await poll({ cursor: "start" });
    expect(a.chatMessages.map((m) => m.id)).toEqual(["msg_d1"]);
    // Pushed (never polled), and answered from the push alone.
    userChat("msg_d2", 31);
    await client.callTool({
      name: "tandem_reply",
      arguments: { text: "answered from the push", replyTo: "msg_d2" },
    });
    expect((await poll({ cursor: b0 })).chatMessages.map((m) => m.id)).toEqual(["msg_d1"]);
  });
}

for (const [flag, label] of [
  ["", "flag off: master's received-sweep"],
  ["1", "flag on: `settles` written by the server"],
] as const) {
  describe(`a reply to the latest message of a batch answers the rest of it (${label})`, () => {
    beforeEach(async () => {
      if (flag === "") vi.stubEnv("TANDEM_OWNERSHIP", "");
      else {
        vi.stubEnv("TANDEM_OWNERSHIP", "1");
        // `registerTestCallerRecord`'s own beforeEach ran under the ambient
        // flag; flag on, the caller needs its record now.
        setTransportView(() => [{ ownerId: TEST_OWNER_ID, openStreams: 0 }]);
        noteTransportRegistered(TEST_OWNER_ID, { recordKind: "claude" });
      }
      await close?.();
      ({ client, close } = await setupMcpServer([registerAwarenessTools], {
        dispatch: ownershipTestDispatch,
      }));
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });
    batchCases();
  });
}

describe("per-reader ledger semantics", () => {
  it("`edited` is per reader", async () => {
    const doc = openDoc("cur-edited", { active: true });
    const b0 = (await poll({ cursor: "start" })).cursor;
    userComment(doc, "u_edit");
    const a1 = await poll({ cursor: "start" });
    expect(a1.userActions[0]?.edited).toBeUndefined();
    userComment(doc, "u_edit", { content: "changed", editedAt: 50 });
    const a2 = await poll({ cursor: a1.cursor });
    expect(a2.userActions.map((a) => [a.id, a.edited])).toEqual([["u_edit", true]]);
    // B never saw the first version, so for B it is simply new.
    const b1 = await poll({ cursor: b0 });
    expect(b1.userActions.map((a) => [a.id, a.edited])).toEqual([["u_edit", undefined]]);
  });

  it("accept → poll → undo → dismiss → poll reports the dismissal (#1770)", async () => {
    const doc = openDoc("cur-1770", { active: true });
    claudeComment(doc, "c_undo");
    let c = (await poll({ cursor: "start" })).cursor;
    claudeComment(doc, "c_undo", { status: "accepted" });
    const accepted = await poll({ cursor: c });
    expect(ids(accepted).userResponses).toEqual(["c_undo:accepted"]);
    c = accepted.cursor;
    claudeComment(doc, "c_undo", { status: "pending" });
    c = (await poll({ cursor: c })).cursor;
    claudeComment(doc, "c_undo", { status: "dismissed" });
    expect(ids(await poll({ cursor: c })).userResponses).toEqual(["c_undo:dismissed"]);
  });

  it("text deleted → poll → Ctrl+Z → dismiss by hand → poll reports the hand dismissal", async () => {
    const doc = openDoc("cur-text-deleted", { active: true });
    claudeComment(doc, "c_td");
    let c = (await poll({ cursor: "start" })).cursor;
    claudeComment(doc, "c_td", { status: "dismissed", dismissReason: "text-deleted" });
    const auto = await poll({ cursor: c });
    expect(auto.userResponses.map((a) => [a.id, a.dismissReason])).toEqual([
      ["c_td", "text-deleted"],
    ]);
    c = auto.cursor;
    // The restore writes no event and no editedAt.
    claudeComment(doc, "c_td", { status: "pending" });
    c = (await poll({ cursor: c })).cursor;
    claudeComment(doc, "c_td", { status: "dismissed" });
    const byHand = await poll({ cursor: c });
    expect(byHand.userResponses.map((a) => [a.id, a.dismissReason])).toEqual([["c_td", undefined]]);
  });
});

describe("an item another reader was handed is not lost when this reader's mark passes it while it does not qualify", () => {
  // Readers A and B both poll before the item exists; B is handed it first,
  // then it stops qualifying, A's mark passes it, and it qualifies again at the
  // SAME version. A must still be handed it. B is handed it again: the registry
  // cannot tell B from A without per-reader state, so this resolves toward a
  // duplicate, never a loss.
  async function twoReaders(docId: string) {
    const doc = openDoc(docId, { active: true });
    const a0 = (await poll({ cursor: "start" })).cursor;
    const b0 = (await poll({ cursor: "start" })).cursor;
    return { doc, a0, b0 };
  }

  it("a user comment dismissed and then undone", async () => {
    const { doc, a0, b0 } = await twoReaders("cur-pass-undo");
    userComment(doc, "u_c");
    const b1 = await poll({ cursor: b0 });
    expect(ids(b1).userActions).toEqual(["u_c"]);
    userComment(doc, "u_c", { status: "dismissed" });
    const a1 = await poll({ cursor: a0 });
    expect(ids(a1).userActions).toEqual([]);
    userComment(doc, "u_c", { status: "pending" });
    expect(ids(await poll({ cursor: a1.cursor })).userActions).toEqual(["u_c"]);
    expect(ids(await poll({ cursor: b1.cursor })).userActions).toEqual(["u_c"]);
  });

  it("a Claude annotation accepted, undone, and accepted again (#1770 across readers)", async () => {
    const { doc, a0, b0 } = await twoReaders("cur-pass-reaccept");
    claudeComment(doc, "c_x");
    claudeComment(doc, "c_x", { status: "accepted" });
    const b1 = await poll({ cursor: b0 });
    expect(ids(b1).userResponses).toEqual(["c_x:accepted"]);
    claudeComment(doc, "c_x", { status: "pending" });
    const a1 = await poll({ cursor: a0 });
    expect(ids(a1).userResponses).toEqual([]);
    claudeComment(doc, "c_x", { status: "accepted" });
    expect(ids(await poll({ cursor: a1.cursor })).userResponses).toEqual(["c_x:accepted"]);
  });

  it("a record deleted and restored verbatim", async () => {
    const { doc, a0, b0 } = await twoReaders("cur-pass-restore");
    userComment(doc, "u_r");
    expect(ids(await poll({ cursor: b0 })).userActions).toEqual(["u_r"]);
    withInternal(doc, () => doc.getMap(Y_MAP_ANNOTATIONS).delete("u_r"));
    const a1 = await poll({ cursor: a0 });
    expect(ids(a1).userActions).toEqual([]);
    userComment(doc, "u_r");
    expect(ids(await poll({ cursor: a1.cursor })).userActions).toEqual(["u_r"]);
  });

  it("a user reply deleted and restored verbatim", async () => {
    const { doc, a0, b0 } = await twoReaders("cur-pass-reply");
    claudeComment(doc, "c_parent");
    userReply(doc, "r_back", "c_parent");
    expect(ids(await poll({ cursor: b0 })).userReplies).toEqual(["r_back"]);
    withInternal(doc, () => doc.getMap(Y_MAP_ANNOTATION_REPLIES).delete("r_back"));
    const a1 = await poll({ cursor: a0 });
    expect(ids(a1).userReplies).toEqual([]);
    userReply(doc, "r_back", "c_parent");
    expect(ids(await poll({ cursor: a1.cursor })).userReplies).toEqual(["r_back"]);
  });

  it("the same, when the item was drained by a cursor-less poll", async () => {
    const doc = openDoc("cur-pass-legacy", { active: true });
    const a0 = (await poll({ cursor: "start" })).cursor;
    userComment(doc, "u_l");
    expect(ids(await poll()).userActions).toEqual(["u_l"]);
    userComment(doc, "u_l", { status: "dismissed" });
    const a1 = await poll({ cursor: a0 });
    expect(ids(a1).userActions).toEqual([]);
    userComment(doc, "u_l", { status: "pending" });
    expect(ids(await poll({ cursor: a1.cursor })).userActions).toEqual(["u_l"]);
    // The cursor-less reader keeps its own ledger: it had the comment already.
    expect(ids(await poll()).userActions).toEqual([]);
  });

  it("a reader that already holds a newer version does not re-owe an older one to others", async () => {
    const { doc, a0, b0 } = await twoReaders("cur-pass-regress");
    userComment(doc, "u_v", { editedAt: 5 });
    const a1 = await poll({ cursor: a0 });
    expect(ids(a1).userActions).toEqual(["u_v"]);
    // `editedAt` goes backwards (clock skew, a forged write): B is handed it.
    userComment(doc, "u_v", { editedAt: 3 });
    const b1 = await poll({ cursor: b0 });
    expect(ids(b1).userActions).toEqual(["u_v"]);
    // A's own ledger dedups it, and its pass retires B's version. B's mark
    // also covers the newer version (a lower seq), so B is not handed it again.
    await poll({ cursor: a1.cursor });
    expect(ids(await poll({ cursor: b1.cursor })).userActions).toEqual([]);
  });

  it("a single reader that was handed the item sees no change from the legacy contract", async () => {
    const doc = openDoc("cur-pass-single", { active: true });
    userComment(doc, "u_s");
    const a1 = await poll({ cursor: "start" });
    expect(ids(a1).userActions).toEqual(["u_s"]);
    userComment(doc, "u_s", { status: "dismissed" });
    const a2 = await poll({ cursor: a1.cursor });
    userComment(doc, "u_s", { status: "pending" });
    expect(ids(await poll({ cursor: a2.cursor })).userActions).toEqual([]);
  });
});

describe("documents a poll does not read keep their position", () => {
  it("a named poll does not advance another document's mark", async () => {
    const one = openDoc("cur-named-1", { active: true });
    const two = openDoc("cur-named-2");
    const a0 = (await poll({ cursor: "start" })).cursor;
    userComment(one, "u_one");
    userComment(two, "u_two");
    // Another reader is handed both first, so both are registered.
    await poll({ cursor: "start" });

    const named = await poll({ cursor: a0, documentId: "cur-named-2" });
    expect(named.userActions.map((a) => a.id)).toEqual(["u_two"]);
    const rest = await poll({ cursor: named.cursor });
    expect(rest.userActions.map((a) => a.id)).toEqual(["u_one"]);
  });

  it("a document whose pass threw keeps its mark, and its items come back", async () => {
    captureStderr();
    const broken = openDoc("cur-throw-broken");
    openDoc("cur-throw-ok", { active: true });
    const a0 = (await poll({ cursor: "start" })).cursor;
    userComment(broken, "u_broken");
    await poll({ cursor: "start" }); // registers u_broken

    const real = vi.mocked(getDocumentStore).getMockImplementation();
    vi.mocked(getDocumentStore).mockImplementation((id?: string) => {
      if (id === "cur-throw-broken") throw new Error("store resolution failed");
      return real ? real(id) : null;
    });
    const threw = await poll({ cursor: a0 });
    if (real) vi.mocked(getDocumentStore).mockImplementation(real);
    expect(threw.summary).toContain("Could not read document cur-throw-broken");

    expect((await poll({ cursor: threw.cursor })).userActions.map((a) => a.id)).toEqual([
      "u_broken",
    ]);
  });
});

describe("the Solo hold survives a mark that passes a held item", () => {
  async function shownToB(docId: string) {
    const doc = openDoc(docId, { active: true });
    openDoc(`${docId}-other`);
    const a0 = (await poll({ cursor: "start" })).cursor;
    userComment(doc, "u_held");
    expect((await poll({ cursor: "start" })).userActions.map((a) => a.id)).toEqual(["u_held"]);
    setCtrlMode("solo");
    const solo = await poll({ cursor: a0 });
    expect(solo.userActions).toEqual([]);
    // The summary never counts or names what Solo withholds.
    expect(solo.summary).toBe("No new actions.");
    return solo.cursor;
  }

  it("released on the next default poll", async () => {
    const held = await shownToB("cur-solo-plain");
    setCtrlMode("tandem");
    expect((await poll({ cursor: held })).userActions.map((a) => a.id)).toEqual(["u_held"]);
  });

  it("across a named poll of another document", async () => {
    const held = await shownToB("cur-solo-named");
    const named = await poll({ cursor: held, documentId: "cur-solo-named-other" });
    setCtrlMode("tandem");
    expect((await poll({ cursor: named.cursor })).userActions.map((a) => a.id)).toEqual(["u_held"]);
  });

  it("across a default poll on which the held document threw", async () => {
    captureStderr();
    const held = await shownToB("cur-solo-throw");
    const real = vi.mocked(getDocumentStore).getMockImplementation();
    vi.mocked(getDocumentStore).mockImplementation((id?: string) => {
      if (id === "cur-solo-throw") throw new Error("store resolution failed");
      return real ? real(id) : null;
    });
    const threw = await poll({ cursor: held });
    if (real) vi.mocked(getDocumentStore).mockImplementation(real);
    setCtrlMode("tandem");
    expect((await poll({ cursor: threw.cursor })).userActions.map((a) => a.id)).toEqual(["u_held"]);
  });
});

describe("a fresh reader's floor", () => {
  it("is not handed what another reader acknowledged, but is handed what was only returned", async () => {
    const doc = openDoc("cur-floor", { active: true });
    claudeComment(doc, "c_floor");
    const a0 = (await poll({ cursor: "start" })).cursor;
    userReply(doc, "r_acked", "c_floor");
    userReply(doc, "r_returned", "c_floor");

    const a1 = await poll({ cursor: a0 });
    expect(a1.userReplies.map((r) => r.id).sort()).toEqual(["r_acked", "r_returned"]);
    // Returned to A but not yet acknowledged: a new session gets both.
    expect((await poll({ cursor: "start" })).userReplies.map((r) => r.id).sort()).toEqual([
      "r_acked",
      "r_returned",
    ]);
    // A acknowledges. A new session is not handed the history again.
    await poll({ cursor: a1.cursor });
    expect((await poll({ cursor: "start" })).userReplies).toEqual([]);
    // Something genuinely new still reaches it.
    userReply(doc, "r_new", "c_floor");
    expect((await poll({ cursor: "start" })).userReplies.map((r) => r.id)).toEqual(["r_new"]);
  });
});

describe("cursors this server cannot vouch for read as fresh", () => {
  async function staleSummary(cursor: string) {
    openDoc(`cur-bad-${allocated++}`, { active: true });
    userChat(`msg_bad_${allocated}`);
    const data = await poll({ cursor });
    expect(data.chatMessages.map((m) => m.id)).toEqual([`msg_bad_${allocated}`]);
    return data.summary;
  }
  let allocated = 0;
  const NOTE = "The cursor was not recognised";

  it("`start` carries no note", async () => {
    expect(await staleSummary("start")).not.toContain(NOTE);
  });

  it.each([
    ["malformed", "not a cursor!"],
    ["not JSON", Buffer.from("{oops", "utf8").toString("base64url")],
    ["oversize", "A".repeat(MAX_CURSOR_LENGTH + 1)],
    [
      "__proto__ document key",
      Buffer.from(JSON.stringify({ v: 1, e: "x", m: 0, c: [0], d: { __proto__: [1] } })).toString(
        "base64url",
      ),
    ],
  ])("%s", async (_label, cursor) => {
    expect(await staleSummary(cursor)).toContain(NOTE);
  });

  it("a foreign epoch, and a reset (restart)", async () => {
    const minted = (await poll({ cursor: "start" })).cursor;
    resetInbox();
    expect(await staleSummary(minted)).toContain(NOTE);
  });

  it("CTRL_ROOM as a document key", async () => {
    const wire = { v: 1, e: deliveryRegistry.epoch, m: 0, c: [0], d: [[CTRL_ROOM, 0]] };
    expect(await staleSummary(Buffer.from(JSON.stringify(wire)).toString("base64url"))).toContain(
      NOTE,
    );
  });
});

describe("the quiet-document skip, per reader", () => {
  function countReads() {
    const reads = new Map<string, number>();
    const real = YDocStore.prototype.listAnnotations;
    const spy = vi.spyOn(YDocStore.prototype, "listAnnotations").mockImplementation(function (
      this: YDocStore,
    ) {
      reads.set(this.documentId, (reads.get(this.documentId) ?? 0) + 1);
      return real.call(this);
    });
    onTestFinished(() => spy.mockRestore());
    return (id: string) => reads.get(id) ?? 0;
  }

  it("skips a quiet background document only for a reader at or above the recorded mark", async () => {
    openDoc("cur-quiet-fg", { active: true });
    const bg = openDoc("cur-quiet-bg");
    const low = (await poll({ cursor: "start" })).cursor;
    userComment(bg, "u_quiet");
    const a1 = await poll({ cursor: "start" });
    expect(a1.userActions.map((a) => a.id)).toEqual(["u_quiet"]);
    // A's acknowledging pass is a quiet fixed point for A, and is recorded.
    const a2 = await poll({ cursor: a1.cursor });
    const reads = countReads();
    await poll({ cursor: a2.cursor });
    expect(reads("cur-quiet-bg")).toBe(0);

    // A reader whose mark predates the item is not skipped, and gets it.
    const b = await poll({ cursor: low });
    expect(reads("cur-quiet-bg")).toBe(1);
    expect(b.userActions.map((a) => a.id)).toEqual(["u_quiet"]);
  });

  // Re-review of #2064: the mode lives in CTRL_ROOM, so Solo → Tandem → Solo
  // leaves a background document's change counter alone, and comparing the
  // recorded mode with the current one cannot see the Tandem interval. In it,
  // another caller is handed X, registering a seq in the document. A cursor
  // skip in the second Solo interval moved A's mark past that seq unhanded and
  // unheld, so A read X as delivered and never got it.
  describe.each([
    ["no other caller polls in the Tandem interval (control)", null],
    ["a cursor-less caller is handed it", "cursor-less"],
    ["a reader naming the document is handed it", "named"],
    ["a reader is handed it while the document is active", "active"],
  ] as const)("across Solo → Tandem → Solo: %s", (_label, between) => {
    it("the item reaches a reader that was quiet-skipped in the second Solo interval", async () => {
      const suffix = between ?? "control";
      const fg = `cur-aba-fg-${suffix}`;
      const bgId = `cur-aba-bg-${suffix}`;
      openDoc(fg, { active: true });
      const bg = openDoc(bgId);
      const a = (await poll({ cursor: "start" })).cursor;
      const r = (await poll({ cursor: "start" })).cursor;

      // 1. Tandem: the user comments on the background document; nobody polls.
      userComment(bg, "u_aba");
      // 2. Solo: R polls twice — the second pass is a quiet fixed point, and is
      //    recorded at R's mark.
      setCtrlMode("solo");
      const r1 = await poll({ cursor: r });
      expect(r1.userActions).toEqual([]);
      expect((await poll({ cursor: r1.cursor })).userActions).toEqual([]);
      // 3. Tandem: another caller is handed X, which leaves the document's
      //    change counter where it was.
      setCtrlMode("tandem");
      if (between === "cursor-less") {
        expect((await poll()).userActions.map((x) => x.id)).toEqual(["u_aba"]);
      } else if (between === "named") {
        const named = await poll({ cursor: "start", documentId: bgId });
        expect(named.userActions.map((x) => x.id)).toEqual(["u_aba"]);
      } else if (between === "active") {
        setActiveDocId(bgId);
        expect((await poll({ cursor: "start" })).userActions.map((x) => x.id)).toEqual(["u_aba"]);
        setActiveDocId(fg);
      }
      // 4. Solo again: A (mark at or above R's, nothing held) polls.
      setCtrlMode("solo");
      const reads = countReads();
      const a1 = await poll({ cursor: a });
      expect(a1.userActions).toEqual([]);
      const bgReadsInSolo = reads(bgId);
      // 5. Tandem: A is handed X.
      setCtrlMode("tandem");
      expect((await poll({ cursor: a1.cursor })).userActions.map((x) => x.id)).toEqual(["u_aba"]);
      // And the fix is not "never skip": with nothing registered meanwhile the
      // skip still fires; once something was, the document is read, so the seq
      // is held for A.
      expect(bgReadsInSolo).toBe(between === null ? 0 : 1);
    });
  });
});

// ── The codec, directly ─────────────────────────────────────────────────────

describe("the cursor codec", () => {
  function registryWith(scopes: string[], perScope: number): DeliveryRegistry {
    const registry = new DeliveryRegistry();
    for (const scope of scopes) {
      for (let i = 0; i < perScope; i++) registry.assign("a", scope, `${scope}:ann${i}`, 0);
    }
    return registry;
  }

  function owedSeqs(view: ScopeView, entries: readonly RegistryEntry[]): number[] {
    return entries.filter((e) => !seenBy(view, e)).map((e) => e.seq);
  }

  it("`unseenIn` answers exactly what `seenBy` does over the whole scope, retired entries excluded", () => {
    const registry = registryWith(["doc-a", "doc-b"], 6);
    const a = registry.entriesIn("doc-a");
    registry.markAcked(a[0] as RegistryEntry);
    registry.markAcked(a[2] as RegistryEntry);
    registry.retire(a[3] as RegistryEntry);
    const views: ScopeView[] = [
      { mark: null, held: new Set() },
      { mark: 0, held: new Set() },
      { mark: 3, held: new Set([1, 2]) },
      { mark: 5, held: new Set([4, 9]) }, // 4 retired, 9 is doc-b's
      { mark: 12, held: new Set() },
    ];
    for (const view of views) {
      const expected = owedSeqs(view, registry.entriesIn("doc-a")).sort((x, y) => x - y);
      const actual = registry
        .unseenIn("doc-a", view)
        .map((e) => e.seq)
        .sort((x, y) => x - y);
      expect(actual, JSON.stringify({ ...view, held: [...view.held] })).toEqual(expected);
    }
    expect(registry.isLive("doc-a", 4)).toBe(false);
    expect(registry.isLive("doc-a", 9)).toBe(false);
    expect(registry.isLive("doc-b", 9)).toBe(true);
  });

  it("round-trips a cursor", () => {
    const registry = registryWith(["doc-a", "doc-b"], 3);
    const cursor: ReaderCursor = {
      m: 6,
      docs: new Map([["doc-a", { mark: 2, held: new Set([1]) }]]),
      chat: { mark: 4, held: new Set() },
    };
    const decoded = decodeCursor(encodeCursor(cursor, registry), registry);
    expect(decoded.recognised).toBe(true);
    expect(decoded.cursor.m).toBe(6);
    expect(decoded.cursor.docs.get("doc-a")).toEqual({ mark: 2, held: new Set([1]) });
    expect(decoded.cursor.chat.mark).toBe(4);
    expect(decoded.cursor.handOut).toBeUndefined();
    const withToken = decodeCursor(encodeCursor({ ...cursor, handOut: 7 }, registry), registry);
    expect(withToken.cursor.handOut).toBe(7);
  });

  it("a chat hand-out token confirms receipt once, and an identical hand-out reuses it", () => {
    const registry = new DeliveryRegistry();
    const e1 = registry.assign("c", CHAT_SCOPE, "m1", 0);
    const e2 = registry.assign("c", CHAT_SCOPE, "m2", 0);
    expect(registry.recordHandOut([])).toBeUndefined();
    const token = registry.recordHandOut([e1.seq, e2.seq]);
    expect(registry.recordHandOut([e1.seq, e2.seq])).toBe(token);
    expect(e1.received).toBe(false);
    registry.confirmHandOut(token as number);
    expect([e1.received, e2.received]).toEqual([true, true]);
    // Spent: the same list now mints a new token.
    expect(registry.recordHandOut([e1.seq, e2.seq])).not.toBe(token);
  });

  it("a guessed neighbouring token confirms nothing (tokens are random, not sequential)", () => {
    const registry = new DeliveryRegistry();
    const mine = registry.assign("c", CHAT_SCOPE, "mine", 0);
    const theirs = registry.assign("c", CHAT_SCOPE, "theirs", 0);
    const myToken = registry.recordHandOut([mine.seq]) as number;
    const theirToken = registry.recordHandOut([theirs.seq]) as number;
    expect(Math.abs(theirToken - myToken)).not.toBe(1);
    // An edited cursor trying the values around its own token proves nothing.
    for (const guess of [myToken - 1, myToken + 1, myToken + 2]) {
      if (guess !== theirToken) registry.confirmHandOut(guess);
    }
    expect(theirs.received).toBe(false);
    registry.confirmHandOut(theirToken);
    expect(theirs.received).toBe(true);
  });

  it("folds a maximal cursor to fit, losing nothing that was owed", () => {
    // 300 documents with 23-character ids, each holding 300 seqs: far past
    // both the size budget and the entry caps.
    const scopes = Array.from({ length: 300 }, (_, i) => `doc-${String(i).padStart(19, "0")}`);
    const registry = registryWith(scopes, 310);
    const docs = new Map<string, ScopeView>();
    for (const scope of scopes) {
      const entries = registry.entriesIn(scope);
      const held = new Set(entries.slice(0, 300).map((e) => e.seq));
      docs.set(scope, { mark: entries[305]?.seq ?? 0, held });
    }
    const cursor: ReaderCursor = { m: registry.counter, docs, chat: { mark: 0, held: new Set() } };
    const encoded = encodeCursor(cursor, registry);
    expect(encoded.length).toBeLessThanOrEqual(MAX_CURSOR_LENGTH);
    const decoded = decodeCursor(encoded, registry);
    expect(decoded.recognised).toBe(true);
    expect(decoded.cursor.docs.size).toBeLessThanOrEqual(MAX_CURSOR_ENTRIES);
    for (const scope of scopes) {
      const entries = registry.entriesIn(scope);
      const before = owedSeqs(docs.get(scope) as ScopeView, entries);
      const view = decoded.cursor.docs.get(scope) ?? { mark: decoded.cursor.m, held: new Set() };
      const after = new Set(owedSeqs(view, entries));
      for (const seq of before) expect(after.has(seq), `${scope} lost seq ${seq}`).toBe(true);
    }
  });

  it("caps one held list by lowering the mark, never by dropping a held seq", () => {
    const registry = registryWith(["doc-cap"], 400);
    const entries = registry.entriesIn("doc-cap");
    const held = new Set(entries.slice(0, 300).map((e) => e.seq));
    const cursor: ReaderCursor = {
      m: registry.counter,
      docs: new Map([["doc-cap", { mark: registry.counter, held }]]),
      chat: { mark: 0, held: new Set() },
    };
    const decoded = decodeCursor(encodeCursor(cursor, registry), registry);
    const view = decoded.cursor.docs.get("doc-cap") ?? { mark: decoded.cursor.m, held: new Set() };
    expect(view.held.size).toBeLessThanOrEqual(MAX_CURSOR_ENTRIES);
    for (const seq of held) {
      const entry = entries.find((e) => e.seq === seq) as RegistryEntry;
      expect(seenBy(view, entry)).toBe(false);
    }
  });
});

describe("retireWhere: a whole document scope in one pass (the ownership handover's primitive)", () => {
  function registryWith(scope: string, n: number): DeliveryRegistry {
    const registry = new DeliveryRegistry();
    for (let i = 0; i < n; i++) registry.assign("a", scope, `${scope}:ann${i}`, 0);
    return registry;
  }

  it("drops the selected entries from every index and keeps the rest live, in seq order", () => {
    const registry = registryWith("doc", 6);
    registry.assign("r", "doc", "doc:reply", 0);
    registry.assign("a", "other", "other:ann", 0);
    const before = [...registry.entriesIn("doc")];
    registry.markAcked(before[1] as RegistryEntry);

    const dropped = registry.retireWhere("doc", (e) => e.kind === "r" || e.seq % 2 === 0);

    expect(dropped).toBe(4);
    expect(registry.entriesIn("doc").map((e) => e.seq)).toEqual([1, 3, 5]);
    for (const entry of before.filter((e) => e.kind === "a")) {
      const kept = entry.seq % 2 === 1;
      expect(registry.isLive("doc", entry.seq)).toBe(kept);
      expect(registry.lookup("a", entry.base, 0) === entry).toBe(kept);
      expect(registry.versionsOf("a", entry.base)).toEqual(kept ? [entry] : []);
    }
    expect(registry.lookup("r", "doc:reply", 0)).toBeUndefined();
    expect(registry.isLive("doc", 7)).toBe(false);
    // A dropped, unacknowledged entry is no longer owed to a fresh reader...
    const fresh: ScopeView = { mark: null, held: new Set() };
    expect(
      registry
        .unseenIn("doc", fresh)
        .map((e) => e.seq)
        .sort((x, y) => x - y),
    ).toEqual([1, 3, 5]);
    // ...and a held seq naming one names nothing.
    expect(registry.unseenIn("doc", { mark: 7, held: new Set([2, 3]) }).map((e) => e.seq)).toEqual([
      3,
    ]);
    expect(registry.maxSeq("doc")).toBe(5);
    // Another scope is untouched.
    expect(registry.entriesIn("other")).toHaveLength(1);
    // The same version gets a new seq above the counter when it is returned again.
    const counter = registry.counter;
    expect(registry.assign("a", "doc", "doc:ann1", 0).seq).toBe(counter + 1);
  });

  it("a scope left with no entry stops being listed", () => {
    const registry = registryWith("doc", 3);
    expect(registry.documentScopes()).toEqual(["doc"]);
    expect(registry.retireWhere("doc", () => true)).toBe(3);
    expect(registry.documentScopes()).toEqual([]);
    expect(registry.entriesIn("doc")).toEqual([]);
    expect(registry.maxSeq("doc")).toBe(0);
    expect(registry.retireWhere("doc", () => true)).toBe(0);
  });

  it("a predicate that throws has changed nothing", () => {
    const registry = registryWith("doc", 4);
    const before = registry.entriesIn("doc").map((e) => e.seq);
    let calls = 0;
    expect(() =>
      registry.retireWhere("doc", () => {
        calls++;
        if (calls === 3) throw new Error("no");
        return true;
      }),
    ).toThrow("no");
    expect(registry.entriesIn("doc").map((e) => e.seq)).toEqual(before);
    for (const seq of before) expect(registry.isLive("doc", seq)).toBe(true);
    expect(registry.lookup("a", "doc:ann0", 0)).toBeDefined();
  });

  it("visits each entry of the scope once, and never touches chat", () => {
    const registry = registryWith("doc", 300);
    let visits = 0;
    registry.retireWhere("doc", () => {
      visits++;
      return true;
    });
    expect(visits).toBe(300);

    const chat = registry.assign("c", CHAT_SCOPE, "m1", 0);
    const token = registry.recordHandOut([chat.seq]);
    expect(registry.retireWhere(CHAT_SCOPE, () => true)).toBe(0);
    expect(registry.lookup("c", "m1", 0)).toBe(chat);
    registry.confirmHandOut(token as number);
    expect(chat.received).toBe(true);
  });
});

/**
 * The members of ownership's door (`inboxOwnership`) each inbox file names.
 * `types.ts` names `begin` in a type position only (`PollScope`); the claim
 * itself (`begin(`) and the reply gate are called from the tool file alone.
 */
const INBOX_OWNERSHIP_MEMBERS = {
  "src/server/inbox/chat.ts": ["chatRule"],
  "src/server/inbox/types.ts": ["begin"],
  "src/server/inbox/waiting.ts": ["threadHandledFilter"],
  "src/server/mcp/inbox-tools.ts": [
    "begin",
    "greetingTransportBound",
    "replyGate",
    "responseField",
  ],
};

describe("no per-client state", () => {
  it("the cursor module and the inbox handler never import transport or session identity", () => {
    // "The inbox handler" is every file the split of `mcp/awareness.ts` made
    // (tech-debt D1 step 2), read from disk so a new one joins this scan.
    const inbox = inboxSources();
    expect([...inbox.keys()]).toContain("src/server/mcp/inbox-tools.ts");
    for (const file of ["src/server/mcp/inbox-cursor.ts", ...inbox.keys()]) {
      const source = readFileSync(file, "utf8");
      expect(source, file).not.toMatch(/from "[^"]*transport-registry/);
      if (file.endsWith("inbox-cursor.ts")) {
        expect(source, file).not.toMatch(/from "[^"]*sessions\/context/);
        expect(source, file).not.toMatch(/getCurrentSessionId|Mcp-Session-Id"/);
      }
    }
    // Since #2358, the inbox reads no request context at all: tandem_reply
    // takes its session id from the caller `withErrorBoundary` passes it.
    //
    // Amended by #2358's scope PR (ownership design §6.8 as its brief amends
    // it). The inbox handler now takes that caller, but only to hand it, unread,
    // to the ownership side's one door (`inboxOwnership.begin`): it never names
    // an owner id, never reads the flag, and imports exactly that one name from
    // the ownership module. The cursor module imports nothing from it, and two
    // records with the same scope get byte-identical cursors
    // (`ownership-inbox-scope.test.ts`, R2.1), so the cursor is still not
    // per-client state.
    //
    // The transport-registry check above is TEXTUAL and DIRECT only: it holds
    // for these two files' own imports, but the inbox now imports
    // `ownership/gates.ts`, whose directory imports two names from
    // `mcp/transport-registry.ts`, so it no longer holds transitively.
    for (const [file, source] of inbox) {
      expect(source, file).not.toMatch(/from "[^"]*sessions\/context/);
    }
    const awareness = readFileSync("src/server/mcp/inbox-tools.ts", "utf8");
    const start = awareness.indexOf('"tandem_checkInbox",');
    const end = awareness.indexOf('"tandem_reply",');
    // Both markers present, in order: a missing one would slice "" and pass.
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const handler = awareness.slice(start, end);
    expect(handler).not.toMatch(/getCurrentSessionId|getMcpContext/);
    // The wrapped handler takes the caller as its second parameter, and the
    // caller's one use is the argument of `inboxOwnership.begin`.
    expect(handler).toMatch(
      /withErrorBoundary\("tandem_checkInbox", async \(\{[^)]*\}, caller\) =>/,
    );
    // Code only (comments stripped); prose in the description says "caller" too.
    const code = handler.replace(/\/\/.*$/gm, "");
    expect(code.match(/[(,]\s*caller\b/g)).toHaveLength(2);
    expect(code.match(/\bcaller\./g)).toBeNull();
    expect(handler).toMatch(/inboxOwnership\.begin\(caller,/);
    // The names from the ownership module, value or type: the one door, and
    // since #2358 PR 5a-3's review the shared log rate-limiter (`logLimited`,
    // for `oldestDocumentWaiting`'s failure line), which names no caller.
    // Since the splits, per file and exact: which inbox files import from the
    // ownership directory, from which of its files, and which names. A file
    // missing here imports nothing from it; `types.ts` takes the door as a
    // type only (for `PollScope`).
    const fromOwnership: Record<string, string[]> = {};
    for (const [file, source] of inbox) {
      const found = [
        ...source.matchAll(/import (type )?\{([^}]*)\} from "\.\.\/ownership\/([\w-]+)\.js";/g),
      ].map((m) => `${m[3]}: ${m[1] ?? ""}${m[2]?.replace(/\s+/g, " ").trim()}`);
      if (found.length > 0) fromOwnership[file] = found;
      expect(source, file).not.toMatch(/\bownerId\b/);
      expect(source, file).not.toMatch(/ownership-flag|ownershipEnabled|owned-op/);
      // One mention per import statement and none elsewhere: no namespace
      // import, no re-export, no dynamic import.
      expect(source.match(/\/ownership\/[\w-]+\.js/g) ?? [], file).toHaveLength(found.length);
      // The same answer from the resolved import graph, which a specifier's
      // spelling cannot hide from: the files reached are the ones named above,
      // and never the switch.
      expect(ownershipImportsOf(file), file).toEqual(
        [...new Set(found.map((entry) => `src/server/ownership/${entry.split(":")[0]}.ts`))].sort(),
      );
    }
    expect(fromOwnership).toEqual({
      "src/server/inbox/chat.ts": ["gates: inboxOwnership"],
      "src/server/inbox/types.ts": ["gates: type inboxOwnership"],
      "src/server/inbox/waiting.ts": ["gates: inboxOwnership", "seams: logLimited"],
      "src/server/mcp/inbox-tools.ts": ["gates: inboxOwnership"],
    });
    // Which member of the door each file calls. Without this the split would
    // turn "only the inbox handler reaches the claim" into a four-file
    // permission.
    const members = (file: string) =>
      [
        ...new Set(
          [
            ...(inbox.get(file) ?? "")
              .replace(/\/\/.*$|^\s*\*.*$/gm, "")
              .matchAll(/inboxOwnership\.(\w+)/g),
          ].map((m) => m[1]),
        ),
      ].sort();
    expect(Object.fromEntries(Object.keys(fromOwnership).map((f) => [f, members(f)]))).toEqual(
      INBOX_OWNERSHIP_MEMBERS,
    );
    // In `types.ts` the one mention is `typeof inboxOwnership.begin`, never a call.
    expect(inbox.get("src/server/inbox/types.ts")).not.toMatch(/inboxOwnership\.\w+\(/);
    // The exclusion texts come from the refusal copy (review round 1: the
    // inbox texts carry the refusals' take guard), whose module imports only
    // types from the ownership module (#2423 review, R1.4: it names the
    // change-notice cap from its own constant). The inbox tools take those three
    // builders and the change notices' loss sentence (the change-notice PR)
    // from it, and nothing else.
    const fromCopy = [
      ...awareness.matchAll(/import \{([^}]*)\} from "\.\.\/sessions\/ownership-refusal\.js";/g),
    ];
    expect(fromCopy.map((m) => m[1]?.replace(/\s+/g, " ").trim())).toEqual([
      "inboxExcludedAllNote, inboxExcludedNamedNote, inboxExcludedSomeNote, inboxLostNote,",
    ]);
    expect(awareness.match(/sessions\/ownership-/g)).toHaveLength(1);
    expect(countInInbox(/sessions\/ownership-/), "the refusal copy, all inbox files").toBe(1);
    const cursorModule = readFileSync("src/server/mcp/inbox-cursor.ts", "utf8");
    expect(cursorModule).not.toMatch(/owned-op/);
    expect(ownershipImportsOf("src/server/mcp/inbox-cursor.ts")).toEqual([]);
    // R1.4: the refusal copy's one import from the ownership module is types only.
    const copy = readFileSync("src/server/sessions/ownership-refusal.ts", "utf8");
    const fromOwnershipInCopy = [
      ...copy.matchAll(/^import (type )?\{[^}]*\} from "\.\.\/ownership\/types\.js";$/gm),
    ];
    expect(fromOwnershipInCopy.map((m) => m[1])).toEqual(["type "]);
    expect(ownershipImportsOf("src/server/sessions/ownership-refusal.ts")).toEqual([
      "src/server/ownership/types.ts",
    ]);
    // Every other import form names the module too (a namespace or default
    // import, a re-export, a dynamic import): exactly one mention, the type import.
    // A backtick specifier counts too (the posts PR, R0.7): `import(\`./ownership.js\`)`.
    // An interpolated template specifier too (`./ownership${ext}`), review round 1, item 13.
    expect(copy.match(/["'`][^"'`\n]*\/ownership\/[^"'`\n]*["'`]/g)).toHaveLength(1);
  });
});
