// @vitest-environment happy-dom

/**
 * The send-time "addressed AI" handler (`hooks/useAddressedAiNotice.svelte.ts`),
 * run against stand-in state and real `tandem:addressed-ai` events. The decision
 * itself (`addressedAiNotice`, `noticeAction`) is real and has its own table in
 * `addressed-ai-notice.test.ts`; this file is about the handler around it: what
 * it reads when, what it waits for, and what it pushes.
 *
 * What this cannot see is whether `App.svelte` hands it the right state; that is
 * pinned as text in `app-action-mount-contract.test.ts`.
 */
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const answerer = vi.hoisted(() => ({
  takeSendRead: vi.fn<() => object | null>(() => null),
  settleSendLocalPeriod: vi.fn<(h: object) => Promise<boolean>>(async () => false),
}));
vi.mock("../../src/client/hooks/useChatAnswerer.svelte", () => answerer);

import {
  type AddressedAiNoticeDeps,
  createAddressedAiNotice,
} from "../../src/client/hooks/useAddressedAiNotice.svelte";
import type { AiChip } from "../../src/client/status/ai-cta";

type Probe = { answered: boolean; sessionLive: boolean };

function setup() {
  const s = $state({
    solo: false,
    chip: "connect" as AiChip,
    pushDelivery: "none" as "none" | "attached" | "unknown",
    serverUnreachable: false,
    localPeriod: false,
    resumePending: false,
    acpActive: false,
    recipient: "Claude",
  });
  let resolveProbe: ((p: Probe) => void) | null = null;
  const probeSession = vi.fn(
    () =>
      new Promise<Probe>((resolve) => {
        resolveProbe = resolve;
      }),
  );
  const refreshLauncherStatus = vi.fn();
  const push = vi.fn();
  const ctaClicks: string[] = [];
  const aiCtaHandler = vi.fn((action: string) => () => {
    ctaClicks.push(action);
  });
  const deps: AddressedAiNoticeDeps = {
    isSolo: () => s.solo,
    aiReadiness: {
      get chip() {
        return s.chip;
      },
      get pushDelivery() {
        return s.pushDelivery;
      },
      get serverUnreachable() {
        return s.serverUnreachable;
      },
      probeSession,
      refreshLauncherStatus,
    },
    localPeriodNow: () => s.localPeriod,
    chatResumePending: () => s.resumePending,
    acp: {
      get active() {
        return s.acpActive;
      },
      get recipient() {
        return s.recipient;
      },
    },
    notifications: { push },
    aiCtaHandler: aiCtaHandler as unknown as AddressedAiNoticeDeps["aiCtaHandler"],
  };
  const destroy = $effect.root(() => {
    createAddressedAiNotice(deps);
  });
  flushSync();
  return {
    s,
    push,
    probeSession,
    refreshLauncherStatus,
    aiCtaHandler,
    ctaClicks,
    destroy,
    answerProbe: async (p: Probe) => {
      resolveProbe?.(p);
      await settle();
    },
  };
}

/** Let the handler's promise chain run (no timers are advanced). */
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

function send(detail?: { via?: string }): void {
  window.dispatchEvent(
    detail === undefined
      ? new CustomEvent("tandem:addressed-ai")
      : new CustomEvent("tandem:addressed-ai", { detail }),
  );
}

let h: ReturnType<typeof setup>;

beforeEach(() => {
  vi.useFakeTimers();
  answerer.takeSendRead.mockReset().mockReturnValue(null);
  answerer.settleSendLocalPeriod.mockReset().mockResolvedValue(false);
  h = setup();
});

afterEach(() => {
  h.destroy();
  vi.useRealTimers();
});

describe("before the probe", () => {
  it("Solo returns at once: no probe, no timer, no read taken, nothing pushed", async () => {
    h.s.solo = true;
    send({ via: "chat" });
    await settle();
    expect(h.probeSession).not.toHaveBeenCalled();
    expect(answerer.takeSendRead).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(h.push).not.toHaveBeenCalled();
  });

  it("a send re-reads the launcher once, 750 ms later, and a burst costs one re-read", async () => {
    send({ via: "chat" });
    vi.advanceTimersByTime(400);
    send({ via: "comment" });
    send();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(749);
    expect(h.refreshLauncherStatus).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.refreshLauncherStatus).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the fast path (no chip, push attached) skips the probe and the read, but still re-reads the launcher", async () => {
    h.s.chip = null;
    h.s.pushDelivery = "attached";
    send({ via: "chat" });
    send({ via: "comment" });
    await settle();
    expect(h.probeSession).not.toHaveBeenCalled();
    expect(answerer.takeSendRead).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
  });

  it.each([
    ["a chip is showing", { chip: "start" as AiChip, pushDelivery: "attached" as const }],
    ["push is unknown", { chip: null, pushDelivery: "unknown" as const }],
    ["push is none", { chip: null, pushDelivery: "none" as const }],
  ])("no fast path when %s", async (_name, state) => {
    Object.assign(h.s, state);
    send({ via: "chat" });
    await settle();
    expect(h.probeSession).toHaveBeenCalledTimes(1);
  });

  it("a comment in the local period probes even beside a notified session; a chat does not", async () => {
    h.s.chip = null;
    h.s.pushDelivery = "attached";
    h.s.localPeriod = true;
    send({ via: "chat" });
    await settle();
    expect(h.probeSession).not.toHaveBeenCalled();
    send({ via: "comment" });
    await settle();
    expect(h.probeSession).toHaveBeenCalledTimes(1);
    await h.answerProbe({ answered: true, sessionLive: true });
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.push.mock.calls[0][0].message).toContain("Chat is set to your local model");
  });

  it("only a chat takes the send's read, once, and before the probe", async () => {
    const order: string[] = [];
    answerer.takeSendRead.mockImplementation(() => {
      order.push("take");
      return null;
    });
    h.probeSession.mockImplementationOnce(() => {
      order.push("probe");
      return new Promise<Probe>(() => {});
    });
    send();
    await settle();
    expect(order).toEqual(["take", "probe"]);
    send({ via: "comment" });
    await settle();
    expect(answerer.takeSendRead).toHaveBeenCalledTimes(1);
  });
});

describe("after the probe", () => {
  it("no agent: one warning toast, keyed by the send's kind, with the chip's CTA through the dispatcher", async () => {
    vi.setSystemTime(new Date(1_700_000_000_000));
    send({ via: "comment" });
    await h.answerProbe({ answered: true, sessionLive: false });
    expect(h.push).toHaveBeenCalledTimes(1);
    const [notification, action] = h.push.mock.calls[0];
    expect(notification).toMatchObject({
      id: "ai-not-ready-comment-1700000000000",
      type: "launcher",
      severity: "warning",
      dedupKey: "ai-not-ready-comment",
      timestamp: 1_700_000_000_000,
    });
    expect(notification.message.startsWith("Comment saved")).toBe(true);
    expect(action.label.length).toBeGreaterThan(0);
    expect(h.aiCtaHandler).toHaveBeenCalledWith("connect");
    action.onClick();
    expect(h.ctaClicks).toEqual(["connect"]);
  });

  it("an event with no detail is a chat: 'Message', keyed 'chat'", async () => {
    send();
    await h.answerProbe({ answered: true, sessionLive: false });
    const [notification] = h.push.mock.calls[0];
    expect(notification.message.startsWith("Message saved")).toBe(true);
    expect(notification.dedupKey).toBe("ai-not-ready-chat");
  });

  it("a toast with no CTA passes no action", async () => {
    h.s.serverUnreachable = true;
    send({ via: "chat" });
    await h.answerProbe({ answered: false, sessionLive: false });
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.push.mock.calls[0][1]).toBeUndefined();
    expect(h.aiCtaHandler).not.toHaveBeenCalled();
  });

  it("the recipient named in the toast is read after the probe", async () => {
    h.s.chip = "ai-off";
    send({ via: "chat" });
    h.s.recipient = "your agent";
    await h.answerProbe({ answered: true, sessionLive: true });
    expect(h.push.mock.calls[0][0].message).toContain("Your agent won't see it");
  });

  it("push attached and a live session: nothing is said", async () => {
    h.s.chip = null;
    h.s.pushDelivery = "unknown";
    send({ via: "chat" });
    h.s.pushDelivery = "attached";
    await h.answerProbe({ answered: true, sessionLive: true });
    expect(h.push).not.toHaveBeenCalled();
  });

  it.each([
    ["Solo", (s: ReturnType<typeof setup>["s"]) => (s.solo = true)],
    [
      "a chat that is starting Claude",
      (s: ReturnType<typeof setup>["s"]) => (s.resumePending = true),
    ],
    ["an agent answering chat", (s: ReturnType<typeof setup>["s"]) => (s.acpActive = true)],
    ["the local period", (s: ReturnType<typeof setup>["s"]) => (s.localPeriod = true)],
    ["the chip clearing", (s: ReturnType<typeof setup>["s"]) => (s.chip = null)],
  ])(
    "every input is re-read after the probe: %s arriving during it silences a chat's notice",
    async (_name, flip) => {
      send({ via: "chat" });
      await settle();
      flip(h.s);
      await h.answerProbe({ answered: true, sessionLive: false });
      expect(h.push).not.toHaveBeenCalled();
    },
  );

  it("the server going quiet during the probe turns the notice into the offline one", async () => {
    send({ via: "chat" });
    await settle();
    h.s.serverUnreachable = true;
    await h.answerProbe({ answered: false, sessionLive: false });
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.push.mock.calls[0][0].dedupKey).toBe("ai-offline-chat");
    expect(h.push.mock.calls[0][1]).toBeUndefined();
  });

  it("a chat that is starting Claude does not silence a comment", async () => {
    h.s.resumePending = true;
    send({ via: "comment" });
    await h.answerProbe({ answered: true, sessionLive: false });
    expect(h.push).toHaveBeenCalledTimes(1);
  });
});

describe("the send's own read (#2433 M1)", () => {
  const READ = { handle: 1 };

  function deferSettle(): (local: boolean) => Promise<void> {
    let resolve: (v: boolean) => void = () => {};
    answerer.settleSendLocalPeriod.mockImplementationOnce(
      () =>
        new Promise<boolean>((r) => {
          resolve = r;
        }),
    );
    return async (local) => {
      resolve(local);
      await settle();
    };
  }

  it("a 'no agent' chat notice waits for the read, and the local period it reports silences it", async () => {
    answerer.takeSendRead.mockReturnValue(READ);
    const finish = deferSettle();
    send({ via: "chat" });
    await h.answerProbe({ answered: true, sessionLive: false });
    expect(answerer.settleSendLocalPeriod).toHaveBeenCalledWith(READ);
    expect(h.push).not.toHaveBeenCalled();
    await finish(true);
    expect(h.push).not.toHaveBeenCalled();
    expect(h.probeSession).toHaveBeenCalledTimes(1);
  });

  it("the read reporting no local period lets the notice through, on the probe's first answer", async () => {
    answerer.takeSendRead.mockReturnValue(READ);
    const finish = deferSettle();
    send({ via: "chat" });
    await h.answerProbe({ answered: true, sessionLive: false });
    // The editor's own flag is NOT what the second decision reads.
    h.s.localPeriod = true;
    await finish(false);
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.probeSession).toHaveBeenCalledTimes(1);
  });

  it("'no push' waits for the read too", async () => {
    h.s.chip = null;
    answerer.takeSendRead.mockReturnValue(READ);
    const finish = deferSettle();
    send({ via: "chat" });
    await h.answerProbe({ answered: true, sessionLive: true });
    expect(answerer.settleSendLocalPeriod).toHaveBeenCalledTimes(1);
    await finish(false);
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.push.mock.calls[0][0].dedupKey).toMatch(/-chat$/);
  });

  it.each([
    ["Solo", (s: ReturnType<typeof setup>["s"]) => (s.solo = true)],
    [
      "a chat that is starting Claude",
      (s: ReturnType<typeof setup>["s"]) => (s.resumePending = true),
    ],
    ["an agent answering chat", (s: ReturnType<typeof setup>["s"]) => (s.acpActive = true)],
    ["the server going quiet changes the toast", null],
  ])("the other inputs are re-read after the read settles: %s", async (_name, flip) => {
    answerer.takeSendRead.mockReturnValue(READ);
    const finish = deferSettle();
    send({ via: "chat" });
    await h.answerProbe({ answered: true, sessionLive: false });
    if (flip === null) {
      h.s.serverUnreachable = true;
      await finish(false);
      expect(h.push.mock.calls[0][0].dedupKey).toBe("ai-offline-chat");
      return;
    }
    flip(h.s);
    await finish(false);
    expect(h.push).not.toHaveBeenCalled();
  });

  it("no wait when no read was taken, for a comment, or for a notice the read cannot change", async () => {
    send({ via: "chat" });
    await h.answerProbe({ answered: true, sessionLive: false });
    expect(h.push).toHaveBeenCalledTimes(1);

    answerer.takeSendRead.mockReturnValue(READ);
    send({ via: "comment" });
    await h.answerProbe({ answered: true, sessionLive: false });
    expect(h.push).toHaveBeenCalledTimes(2);

    h.s.serverUnreachable = true;
    send({ via: "chat" });
    await h.answerProbe({ answered: false, sessionLive: false });
    expect(h.push).toHaveBeenCalledTimes(3);
    expect(answerer.settleSendLocalPeriod).not.toHaveBeenCalled();
  });
});

describe("lifetime", () => {
  it("a rejection is logged and pushes nothing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    h.probeSession.mockImplementationOnce(() => Promise.reject(new Error("boom")));
    send({ via: "chat" });
    await settle();
    expect(error).toHaveBeenCalledWith("[Tandem] addressed-ai notice failed:", expect.any(Error));
    expect(h.push).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("state changes do not re-create the listener or drop the pending launcher re-read", async () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    send({ via: "chat" });
    expect(vi.getTimerCount()).toBe(1);
    h.s.solo = true;
    h.s.chip = null;
    h.s.pushDelivery = "attached";
    h.s.localPeriod = true;
    h.s.resumePending = true;
    h.s.acpActive = true;
    flushSync();
    expect(add).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    add.mockRestore();
    remove.mockRestore();
  });

  it("teardown removes the listener and clears the pending re-read", async () => {
    send({ via: "chat" });
    expect(vi.getTimerCount()).toBe(1);
    h.destroy();
    expect(vi.getTimerCount()).toBe(0);
    send({ via: "chat" });
    await settle();
    expect(h.probeSession).toHaveBeenCalledTimes(1);
  });
});
