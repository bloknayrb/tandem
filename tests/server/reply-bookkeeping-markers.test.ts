/**
 * #2625: a reply or chat row's `inProgress` / `superseded` marker stored as a
 * non-boolean reads SET, so a malformed acknowledgement never counts as a
 * final answer. Rows are never sanitized (a session restore writes them
 * unvalidated), so these pure readers see the raw value. The inventory that
 * keeps every reader on the predicates is
 * `tests/scripts/reply-field-predicates.test.ts`.
 */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  isFinalClaudeThreadReply,
  threadHoldsFinalClaudeReply,
} from "../../src/server/annotations/thread-handled.js";
import {
  isCountedClaudeRow,
  isLiveClaudeAck,
  settledChatIds,
} from "../../src/server/mcp/chat-handled.js";

const MALFORMED = ["true", 1, null] as const;

describe("chat rows (#2625)", () => {
  const reply = { author: "claude" as const, replyTo: "msg_user", timestamp: 1 };

  function chatWith(row: Record<string, unknown>): Y.Map<unknown> {
    const doc = new Y.Doc();
    const map = doc.getMap<unknown>("chat");
    map.set("msg_user", { author: "user", text: "hi", timestamp: 0 });
    map.set("msg_claude", row);
    return map;
  }

  it("a clean final reply settles its message", () => {
    expect(settledChatIds(chatWith(reply)).has("msg_user")).toBe(true);
    expect(isCountedClaudeRow(reply)).toBe(true);
  });

  it.each(MALFORMED)("a reply with inProgress %j settles nothing", (marker) => {
    const row = { ...reply, inProgress: marker };
    expect(settledChatIds(chatWith(row)).has("msg_user")).toBe(false);
    expect(isCountedClaudeRow(row as never)).toBe(false);
    expect(isLiveClaudeAck(row as never)).toBe(true);
  });

  it.each(MALFORMED)("a reply with superseded %j settles nothing", (marker) => {
    const row = { ...reply, superseded: marker };
    expect(settledChatIds(chatWith(row)).has("msg_user")).toBe(false);
    expect(isCountedClaudeRow(row as never)).toBe(false);
    expect(isLiveClaudeAck({ ...row, inProgress: true } as never)).toBe(false);
  });
});

describe("thread replies (#2625)", () => {
  const final = {
    id: "rep_1",
    annotationId: "ann_1",
    author: "claude",
    text: "Done.",
    timestamp: 1,
    answers: ["c:0"],
  };

  it("a clean final reply is final and marks the thread answered", () => {
    expect(isFinalClaudeThreadReply(final)).toBe(true);
    expect(threadHoldsFinalClaudeReply([final], "ann_1")).toBe(true);
  });

  // The thread then does not mark a user follow-up `threadAnswered`, so a
  // stopped Claude is not started for it: the cheap direction.
  it.each(MALFORMED)("a reply with inProgress %j is not final", (marker) => {
    const row = { ...final, inProgress: marker };
    expect(isFinalClaudeThreadReply(row)).toBe(false);
    expect(threadHoldsFinalClaudeReply([row], "ann_1")).toBe(false);
  });
});
