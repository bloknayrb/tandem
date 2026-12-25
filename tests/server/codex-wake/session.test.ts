import { describe, expect, it } from "vitest";

import {
  isUserCodex,
  readCodexCall,
  recordCodexThread,
  wakeableCodexes,
} from "../../../src/server/codex-wake/session.js";
import { TANDEM_ACP_HANDLE_HEADER } from "../../../src/shared/acp/contract.js";
import { OWNER_HANDLE_HEADER } from "../../../src/shared/owner-handle.js";

const T1 = "019b46a1-7c55-7d40-9f0e-3a4b5c6d7e8f";
const T2 = "019b46a2-1111-7222-8333-444455556666";

const call = (meta: unknown, name = "tandem_status", args: unknown = {}) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args, _meta: meta },
});

describe("isUserCodex", () => {
  it("is Codex's own name, exactly", () => {
    expect(isUserCodex({}, "codex-mcp-client")).toBe(true);
    for (const name of [undefined, "", "codex", "codex-mcp-client-2", "claude-code"]) {
      expect(isUserCodex({}, name)).toBe(false);
    }
  });

  it("is not a Codex that presents any Tandem handle, valid or not", () => {
    for (const header of [
      OWNER_HANDLE_HEADER.toLowerCase(),
      // The Codex that Tandem runs itself has its own wake.
      TANDEM_ACP_HANDLE_HEADER.toLowerCase(),
      "x-tandem-agent-handle",
    ]) {
      expect(isUserCodex({ [header]: "anything" }, "codex-mcp-client"), header).toBe(false);
    }
    expect(isUserCodex({ "x-tandem-client-id": "c" }, "codex-mcp-client")).toBe(true);
  });
});

describe("readCodexCall", () => {
  it("reads the thread and whether it polls", () => {
    expect(readCodexCall(call({ threadId: T1, sessionId: T1 }))).toEqual({
      threadId: T1,
    });
    expect(readCodexCall(call({ threadId: T1 }, "tandem_checkInbox"))).toEqual({
      poll: {},
      threadId: T1,
    });
    expect(readCodexCall(call({}, "tandem_checkInbox", { documentId: "d" }))).toEqual({
      poll: { documentId: "d" },
    });
    expect(readCodexCall(call({}, "tandem_checkInbox", { documentId: "" }))).toEqual({ poll: {} });
    expect(readCodexCall(call({ threadId: T1.toUpperCase() }))?.threadId).toBe(T1);
  });

  it.each(["", "--last", `${T1} --all`, `${T1}\n`, `-${T1}`, "my-session-name", 42, null, [T1]])(
    "takes nothing but a whole thread id (%j)",
    (threadId) => {
      expect(readCodexCall(call({ threadId }))).toEqual({});
    },
  );

  it("ignores a helper agent's thread", () => {
    expect(readCodexCall(call({ threadId: T2, sessionId: T1 }))).toEqual({});
  });

  it("reads a batch, and is null when there is no tool call", () => {
    const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
    expect(readCodexCall([list, call({ threadId: T1 }, "tandem_checkInbox")])).toEqual({
      poll: {},
      threadId: T1,
    });
    for (const body of [list, [list], [], undefined, null, "x", [null, 3]]) {
      expect(readCodexCall(body)).toBeNull();
    }
  });
});

describe("the threads Tandem can wake", () => {
  const entry = (sessionId: string, extra = {}) => ({
    sessionId,
    openStreams: 1,
    lastSeenAt: 0,
    ownerId: `owner-${sessionId}`,
    userCodex: true,
    codexThreadId: undefined as string | undefined,
    ...extra,
  });

  it("the latest thread of a session wins", () => {
    const a = entry("a");
    recordCodexThread([a], a, T1);
    recordCodexThread([a], a, T2);
    expect(a.codexThreadId).toBe(T2);
  });

  it("a thread another connected session has is refused; a gone session's is not", () => {
    const a = entry("a", { codexThreadId: T1 });
    const b = entry("b");
    recordCodexThread([a, b], b, T1);
    expect(b.codexThreadId).toBeUndefined();
    a.openStreams = 0;
    recordCodexThread([a, b], b, T1);
    expect(b.codexThreadId).toBe(T1);
  });

  it("needs a user's Codex, a thread, an owner and an open stream; newest first", () => {
    const old = entry("old", { codexThreadId: T1, lastSeenAt: 1 });
    const recent = entry("recent", { codexThreadId: T2, lastSeenAt: 2 });
    expect(
      wakeableCodexes([
        old,
        entry("no-thread"),
        entry("not-codex", { codexThreadId: T1, userCodex: false }),
        entry("closed", { codexThreadId: T1, openStreams: 0 }),
        entry("no-owner", { codexThreadId: T1, ownerId: undefined }),
        recent,
      ]).map((c) => c.ownerId),
    ).toEqual(["owner-recent", "owner-old"]);
  });
});
