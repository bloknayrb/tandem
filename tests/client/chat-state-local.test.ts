// @vitest-environment happy-dom

/**
 * `useChatState`'s part B hooks (#1123 part B, R1.2, R6.2, R6.3): `onSent`
 * from the send handler, `onNoticeRows` for notice rows arriving live (never
 * history, never `onClaudeReplies`), and notice rows counting as unread.
 * `BYO_MODELS_ENABLED` is flipped on by mocking the constant.
 */
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { ChatMessage, LocalRunState } from "../../src/shared/types";

vi.mock(import("../../src/shared/constants.js"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/shared/constants.js")>()),
  BYO_MODELS_ENABLED: true as typeof import("../../src/shared/constants.js").BYO_MODELS_ENABLED,
}));

// The store's read of the server's run id, settable (#2499).
const { default: runId } = await import("./fixtures/run-id.svelte");
vi.mock(import("../../src/client/hooks/useChatAnswerer.svelte"), async (importOriginal) => {
  const real = await importOriginal();
  const { default: id } = await import("./fixtures/run-id.svelte");
  return {
    ...real,
    createChatAnswerer: () =>
      Object.defineProperty(real.createChatAnswerer(), "runGeneration", {
        get: () => id.current,
      }),
  };
});

const { Y_MAP_CHAT, Y_MAP_CHAT_SEEN } = await import("../../src/shared/constants");
const { default: ChatStateHarness } = await import("./fixtures/ChatStateHarness.svelte");

const notice = (
  id: string,
  kind: ChatMessage["chatNotice"],
  timestamp = Date.now(),
): ChatMessage => ({
  id,
  author: "claude",
  text: `notice ${id}`,
  timestamp,
  read: true,
  chatNotice: kind,
});

afterEach(() => {
  cleanup();
  runId.current = null;
});

describe("useChatState, flag on", () => {
  it("a notice row arriving live goes to onNoticeRows, never to onClaudeReplies; history to neither", async () => {
    const doc = new Y.Doc();
    doc.getMap(Y_MAP_CHAT).set("old", notice("old", "no-reply", 1));
    const replies: string[] = [];
    const notices: string[] = [];
    const view = render(ChatStateHarness, {
      props: {
        doc,
        synced: true,
        visible: false,
        initialClaudeIds: ["old"],
        onClaudeReplies: (r: ChatMessage[]) => replies.push(...r.map((m) => m.id)),
        onNoticeRows: (n: ChatMessage[]) => notices.push(...n.map((m) => m.id)),
      },
    });
    for (const kind of ["no-document", "no-local-model", "no-reply", "claude-again"] as const) {
      doc.getMap(Y_MAP_CHAT).set(kind, notice(kind, kind));
    }
    doc.getMap(Y_MAP_CHAT).set("reply", { ...notice("reply", undefined), chatNotice: undefined });
    // Rows written in one millisecond sort by id, so compare as a set.
    await waitFor(() =>
      expect([...notices].sort()).toEqual([
        "claude-again",
        "no-document",
        "no-local-model",
        "no-reply",
      ]),
    );
    expect(replies).toEqual(["reply"]);
    // Notice rows count toward the unread count (R6.3).
    await waitFor(() => expect(view.getByTestId("unread").textContent).toBe("5"));
  });

  it("send calls onSent with the row it wrote", async () => {
    const doc = new Y.Doc();
    const sent: ChatMessage[] = [];
    const view = render(ChatStateHarness, {
      props: {
        doc,
        synced: true,
        visible: true,
        sendText: "hello",
        onSent: (m: ChatMessage) => sent.push(m),
      },
    });
    await fireEvent.click(view.getByTestId("send"));
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe("hello");
    expect(doc.getMap(Y_MAP_CHAT).get(sent[0].id)).toEqual(sent[0]);
  });

  describe("a local model's reply counts when it is complete (#2499)", () => {
    const now = Date.now();
    const ask = (localRun: LocalRunState): ChatMessage => ({
      id: "q",
      author: "user",
      text: "Q?",
      timestamp: now,
      read: false,
      localRun,
    });
    const answer = (text: string): ChatMessage => ({
      id: "a",
      author: "claude",
      text,
      timestamp: now + 1,
      read: true,
      replyTo: "q",
      agentIdentity: { provider: "local-ollama", displayName: "Qwen" },
    });

    function setup(visible: boolean, already?: ChatMessage) {
      const doc = new Y.Doc();
      const chat = doc.getMap(Y_MAP_CHAT);
      if (already) chat.set(already.id, already);
      const announced: string[] = [];
      const props = {
        doc,
        synced: true,
        visible,
        initialClaudeIds: already ? [already.id] : [],
        onClaudeReplies: (r: ChatMessage[]) => announced.push(...r.map((m) => m.text)),
      };
      chat.set("q", ask({ status: "running", generation: "g" }));
      const view = render(ChatStateHarness, { props });
      const unread = () => view.getByTestId("unread").textContent;
      const texts = () => view.getByTestId("message-texts").textContent;
      return { doc, chat, announced, view, props, unread, texts };
    }

    it("not announced and not unread while it runs; both, with its whole text, at the end", async () => {
      const t = setup(false);
      t.chat.set("a", answer("The"));
      await waitFor(() => expect(t.texts()).toContain("The"));
      expect(t.announced).toEqual([]);
      expect(t.unread()).toBe("0");
      t.chat.set("a", answer("The answer."));
      t.chat.set("q", ask({ status: "replied", replyId: "a", generation: "g" }));
      await waitFor(() => expect(t.announced).toEqual(["The answer."]));
      expect(t.unread()).toBe("1");
    });

    it("seeing its first words does not mark it seen", async () => {
      const t = setup(true);
      const seen = t.doc.getMap(Y_MAP_CHAT_SEEN);
      t.chat.set("a", answer("The"));
      await waitFor(() => expect(t.texts()).toContain("The"));
      expect(seen.get("a")).toBeUndefined();
      await t.view.rerender({ ...t.props, visible: false });
      t.chat.set("q", ask({ status: "replied", replyId: "a", generation: "g" }));
      await waitFor(() => expect(t.unread()).toBe("1"));
      await t.view.rerender({ ...t.props, visible: true });
      await waitFor(() => expect(seen.get("a")).toBe(true));
    });

    it("a window loaded mid-reply announces it when it is complete", async () => {
      runId.current = "g";
      const t = setup(false, answer("The"));
      await waitFor(() => expect(t.texts()).toContain("The"));
      expect(t.announced).toEqual([]);
      t.chat.set("a", answer("The answer."));
      t.chat.set("q", ask({ status: "replied", replyId: "a", generation: "g" }));
      await waitFor(() => expect(t.announced).toEqual(["The answer."]));
      expect(t.unread()).toBe("1");
    });

    it("judged by the stopped server's run id first: not seen meanwhile, and announced", async () => {
      runId.current = "the server before";
      const t = setup(true, answer("The"));
      await waitFor(() => expect(t.texts()).toContain("The"));
      expect(t.doc.getMap(Y_MAP_CHAT_SEEN).get("a")).toBeUndefined();
      runId.current = "g";
      await tick();
      t.chat.set("q", ask({ status: "replied", replyId: "a", generation: "g" }));
      await waitFor(() => expect(t.announced).toEqual(["The"]));
    });

    it("a reply cut off by a restart is neither announced nor unread", async () => {
      runId.current = "g";
      const t = setup(false);
      t.chat.set("a", answer("The"));
      await waitFor(() => expect(t.texts()).toContain("The"));
      runId.current = "a later server";
      await tick();
      expect(t.announced).toEqual([]);
      expect(t.unread()).toBe("0");
    });

    it("a partial reply the run takes back is never announced", async () => {
      const t = setup(false);
      t.chat.set("a", answer("Partial"));
      await waitFor(() => expect(t.texts()).toContain("Partial"));
      t.chat.delete("a");
      t.chat.set("q", ask({ status: "stopped", reason: "aborted", generation: "g" }));
      await waitFor(() => expect(t.texts()).not.toContain("Partial"));
      expect(t.announced).toEqual([]);
      expect(t.unread()).toBe("0");
    });
  });
});
