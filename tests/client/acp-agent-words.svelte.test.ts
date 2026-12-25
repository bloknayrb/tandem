// @vitest-environment happy-dom

/**
 * Tandem runs one agent at a time (ADR-060). While that is OpenCode, every
 * label that names it says so, and Start and Turn off act on it, never on a
 * Claude that is not running.
 */

import { render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startTandemClaude, turnOffTandemClaude } from "../../src/client/actions/builtin.svelte";
import { getActionsMap } from "../../src/client/actions/registry.svelte";
import OnboardingTutorial from "../../src/client/components/OnboardingTutorial.svelte";
import { createAgentLabel } from "../../src/client/hooks/useAgentLabel.svelte";
import { buildAnnotationMenuContext } from "../../src/client/panels/annotation-context-menu";
import {
  type AcpStatusBadgeView,
  agentIndicatorView,
} from "../../src/client/status/acp-status-view";
import { noticeAction } from "../../src/client/status/addressed-ai-notice";
import {
  isTandemAgentKind,
  otherAgent,
  recipientInProse,
  setConnectedRecipientSource,
  setOtherAgentSource,
  tandemAgentName,
} from "../../src/client/status/tandem-agent.svelte";
import { buildTabMenuContext } from "../../src/client/tabs/tab-context-menu";
import { chatReplyRefusal } from "../../src/server/sessions/ownership-refusal";
import { setTandemAgentName } from "../../src/server/sessions/tandem-agent-name";
import type { AcpAgentKind } from "../../src/shared/acp/contract";
import type { ClientAttribution } from "../../src/shared/client-attribution";
import {
  batchSendTo,
  cardAuthor,
  cardSendTo,
  cardWorking,
  chatByline,
  replyByline,
} from "../helpers/agent-label-surfaces";

const BUSY: AcpStatusBadgeView = {
  label: "OpenCode working",
  tone: "busy",
  detail: "OpenCode is working.",
  pendingPermissions: 0,
};
type Indicator = Parameters<typeof agentIndicatorView>[1];

const INPUT: Indicator = {
  state: "ready",
  liveIndicator: null,
  soloMode: false,
  pushDelivery: "unknown",
  launcherRunning: true,
  launcherCwd: null,
  launcherBusy: false,
  launcherAttached: false,
  launcherRestarting: false,
  launcherStarting: false,
  launcherStandby: null,
  launcherStandbyRecent: false,
  docSyncConnected: true,
  sessionCount: null,
  aiNotice: null,
};

const label = (id: string) => getActionsMap().get(id)?.label;

let undo: () => void = () => {};
function choose(kind: AcpAgentKind = "opencode") {
  const agent = { kind, view: BUSY, start: vi.fn(), turnOff: vi.fn() };
  undo = setOtherAgentSource(() => agent);
  return agent;
}

afterEach(() => {
  undo();
  setTandemAgentName("Tandem's Claude");
  vi.unstubAllGlobals();
});

describe("the agent Tandem runs, by name", () => {
  it("is Tandem's Claude until another is chosen, and again after", () => {
    expect(tandemAgentName()).toBe("Tandem's Claude");
    choose();
    expect(tandemAgentName()).toBe("OpenCode");
    undo();
    expect(otherAgent()).toBeNull();
    expect(tandemAgentName()).toBe("Tandem's Claude");
  });

  it("an old window's clean-up leaves a newer choice alone", () => {
    choose();
    const stale = undo;
    choose();
    stale();
    expect(tandemAgentName()).toBe("OpenCode");
  });

  it("is the same record under either name, and no other session is", () => {
    expect(isTandemAgentKind("OpenCode")).toBe(true);
    expect(isTandemAgentKind("Tandem's Claude")).toBe(true);
    expect(isTandemAgentKind("terminal")).toBe(false);
    expect(isTandemAgentKind(null)).toBe(false);
  });

  it("names the palette's Start and Turn off, which act on that agent only", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect(label("launcher-start")).toBe("Start Tandem's Claude");
    const agent = choose();
    expect(label("launcher-start")).toBe("Start OpenCode");
    startTandemClaude();
    expect(agent.start).toHaveBeenCalledOnce();
    turnOffTandemClaude();
    expect(agent.turnOff).toHaveBeenCalledOnce();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("is what the server's refusals call it", () => {
    const words = (why: "not-present" | "unbound-child") =>
      chatReplyRefusal({ reason: why, holder: null, why }).message;
    expect(words("not-present")).toContain("Tandem's Claude");
    setTandemAgentName("OpenCode");
    for (const text of [words("not-present"), words("unbound-child")]) {
      expect(text).toContain("OpenCode");
      expect(text).not.toContain("Tandem's Claude");
    }
  });
});

describe("where a comment goes, by name (ADR-060 D1)", () => {
  const NOTE = { author: "user", type: "note", status: "pending" } as const;

  it("says OpenCode on every send control while Tandem runs it, and Claude again after", () => {
    const label = createAgentLabel();
    const menu = () => buildAnnotationMenuContext(NOTE, false, false).sendTo;
    expect([label.recipient, cardSendTo(), menu()]).toEqual(["Claude", "Send to Claude", "claude"]);
    choose();
    expect([label.recipient, cardSendTo(), menu()]).toEqual([
      "OpenCode",
      "Send to OpenCode",
      "opencode",
    ]);
    expect(batchSendTo()).toEqual({ request: "Send 2 to OpenCode", commit: "Send to OpenCode" });
    undo();
    expect([label.recipient, cardSendTo(), menu()]).toEqual(["Claude", "Send to Claude", "claude"]);
  });

  it("names Codex on the same controls while Tandem runs that", () => {
    choose("codex");
    expect(createAgentLabel().recipient).toBe("Codex");
    expect(cardSendTo()).toBe("Send to Codex");
    expect(buildAnnotationMenuContext(NOTE, false, false).sendTo).toBe("codex");
    expect(buildTabMenuContext([], "a").tandemAgent).toBe("codex");
  });

  it("names the connected AI while Tandem runs no other agent (#2455)", () => {
    let kind = $state<ClientAttribution>("claude");
    const undoConnected = setConnectedRecipientSource(() => kind);
    try {
      const recipient = createAgentLabel();
      const menu = () => buildAnnotationMenuContext(NOTE, false, false).sendTo;
      expect([cardSendTo(), menu(), recipientInProse()]).toEqual([
        "Send to Claude",
        "claude",
        "Claude",
      ]);
      kind = "codex";
      expect([recipient.recipient, cardSendTo(), menu()]).toEqual([
        "Codex",
        "Send to Codex",
        "codex",
      ]);
      expect(cardWorking().title).toBe("Your AI is working on this annotation");
      expect(cardAuthor(), "a byline names the writer, not who is connected").toBe("Claude");
      kind = "other";
      expect([cardSendTo(), recipientInProse()]).toEqual(["Send to Assistant", "your assistant"]);
      const off = noticeAction({ kind: "ai-off" }, "Comment", recipientInProse());
      expect(off.message).toContain("Your assistant won't see it");
      choose();
      expect(cardSendTo(), "the agent Tandem runs comes first").toBe("Send to OpenCode");
    } finally {
      undoConnected();
    }
    undo();
    expect(cardSendTo()).toBe("Send to Claude");
  });

  it("names OpenCode in the tab menu's Release and in the Getting started list", () => {
    const releases = () => buildTabMenuContext([], "a").tandemAgent;
    expect(releases()).toBe("claude");
    choose();
    expect(releases()).toBe("opencode");
    const { container, unmount } = render(OnboardingTutorial, {
      props: {
        reviewed: false,
        asked: false,
        edited: false,
        allDone: false,
        onDismiss: vi.fn(),
      },
    });
    const ask = container.querySelector("[data-testid='tutorial-item-ask']")?.textContent;
    expect(ask).toContain("Ask OpenCode something");
    expect(ask).toContain("send it to OpenCode");
    unmount();
  });

  it("does not rename what Claude already wrote", async () => {
    choose();
    expect(createAgentLabel().family).toBe("Claude");
    expect(cardAuthor()).toBe("Claude");
    expect(await chatByline()).toBe("Claude");
    expect(await replyByline()).toBe("Claude");
  });

  it("does not guess who is at work on a card while OpenCode is chosen", () => {
    choose();
    expect(cardWorking()).toEqual({
      ariaLabel: "Your AI is working on this annotation",
      title: "Your AI is working on this annotation",
    });
  });

  it("is named in the notices a sent comment gets", () => {
    for (const notice of [
      { kind: "local-comment" },
      { kind: "no-agent", chip: "start", localComment: true },
      { kind: "ai-off" },
    ] as const) {
      const { message } = noticeAction(notice, "Comment", "OpenCode");
      expect(message).toContain("OpenCode");
      expect(message).not.toContain("Claude");
    }
  });
});

describe("the status pill while OpenCode is chosen", () => {
  it("shows OpenCode's own state, not the stopped Claude's", () => {
    const pill = agentIndicatorView(BUSY, INPUT);
    expect(pill).toMatchObject({
      label: "OpenCode working",
      dataState: "other-agent",
      pulse: true,
    });
    expect(agentIndicatorView(null, INPUT)?.dataState).not.toBe("other-agent");
  });

  it("gives way to Solo, a local model answering chat, and a licence notice", () => {
    const gives: Partial<Indicator>[] = [
      { soloMode: true },
      { localChat: "local" },
      { aiNotice: "unlicensed" },
    ];
    for (const over of gives) {
      expect(agentIndicatorView(BUSY, { ...INPUT, ...over })?.dataState).not.toBe("other-agent");
    }
  });
});
