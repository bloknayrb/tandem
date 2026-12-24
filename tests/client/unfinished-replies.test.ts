/**
 * Which of the local model's chat rows are not a finished reply yet (#2499).
 * `BYO_MODELS_ENABLED` is mocked, so the file holds in either state of the
 * shipped literal.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, LocalRunState } from "../../src/shared/types";

const flag = vi.hoisted(() => ({ on: true }));
vi.mock(import("../../src/shared/constants"), async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/shared/constants")>();
  return Object.defineProperty({ ...real }, "BYO_MODELS_ENABLED", {
    get: () => flag.on,
    enumerable: true,
  });
});

const { unfinishedReplies } = await import("../../src/client/notifications/unfinished-replies");
const { LOCAL_RUN_UNJUDGED_MAX_MS } = await import("../../src/client/panels/chat-pickup");

const T = 1_000_000;
const user = (id: string, localRun?: LocalRunState, timestamp = T): ChatMessage => ({
  id,
  author: "user",
  text: id,
  timestamp,
  read: false,
  ...(localRun ? { localRun } : {}),
});
const reply = (extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: "a",
  author: "claude",
  text: "a",
  timestamp: T + 1,
  read: true,
  replyTo: "q",
  agentIdentity: { provider: "local-ollama", displayName: "Qwen" },
  ...extra,
});
const running: LocalRunState = { status: "running", generation: "g" };
const phase = (messages: ChatMessage[], generation: string | null = "g", now = T + 10) =>
  unfinishedReplies(messages, generation, now).get("a") ?? "done";

beforeEach(() => {
  flag.on = true;
});

describe("unfinishedReplies", () => {
  it("running while the run is, done when it ends with or without a stop", () => {
    expect(phase([user("q", running), reply()])).toBe("running");
    expect(phase([user("q", { ...running, status: "replied", replyId: "a" }), reply()])).toBe(
      "done",
    );
    for (const reason of ["timeout", "error", "step-limit", "aborted"] as const) {
      expect(phase([user("q", { ...running, status: "stopped", reason }), reply()]), reason).toBe(
        "done",
      );
    }
  });

  it("silent when Tandem restarted mid-run", () => {
    expect(phase([user("q", running), reply()], "a later server")).toBe("silent");
  });

  it("silent when the user sent a newer message over it", () => {
    const aborted: LocalRunState = { ...running, status: "stopped", reason: "aborted" };
    expect(phase([user("q", aborted), reply(), user("q2", undefined, T + 5)])).toBe("silent");
    expect(phase([user("q0", undefined, T - 5), user("q", aborted), reply()])).toBe("done");
  });

  it("without the server's run id, running is believed only for as long as a run can last", () => {
    const rows = [user("q", running), reply()];
    expect(phase(rows, null, T + LOCAL_RUN_UNJUDGED_MAX_MS)).toBe("running");
    expect(phase(rows, null, T + LOCAL_RUN_UNJUDGED_MAX_MS + 1)).toBe("silent");
  });

  it("only the local model's own rows: never the assistant's, a notice's, or an untagged one", () => {
    const q = user("q", running);
    expect(phase([q, reply({ agentIdentity: undefined })])).toBe("done");
    expect(phase([q, reply({ chatNotice: "no-reply" })])).toBe("done");
    expect(phase([q, reply({ replyTo: undefined })])).toBe("done");
    expect(phase([user("q"), reply()])).toBe("done");
    expect(phase([reply()])).toBe("done");
  });

  it("flag off: everything is done", () => {
    flag.on = false;
    expect(phase([user("q", running), reply()])).toBe("done");
  });
});
