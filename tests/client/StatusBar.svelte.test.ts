// @vitest-environment happy-dom

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import StatusBar from "../../src/client/status/StatusBar.svelte";
import { TANDEM_SITE_URL } from "../../src/shared/constants.js";

const baseProps = {
  connected: true,
  connectionStatus: "connected" as const,
  reconnectAttempts: 0,
  disconnectedSince: null,
  claudeStatus: null,
  claudeActive: false,
  aiLiveIndicator: null,
  aiLauncherAttached: false,
  aiLocalChat: null as "local" | "unusable" | null,
  aiLauncherRestarting: false,
  aiLauncherStarting: false,
  aiLauncherStandby: null,
  aiLauncherStandbyRecent: false,
  aiLauncherActionsUnchecked: null as "no-check" | "no-verdict" | null,
  onStartClaude: () => {},
  onRetryClaude: () => {},
  onOpenClaudeSettings: () => {},
  aiSessionCount: null as number | null,
  aiNotice: null,
  onOpenLicenseSettings: () => {},
  aiState: "unconfigured" as const,
  soloMode: false,
};

afterEach(() => cleanup());

describe("StatusBar AI action indicator", () => {
  it("renders the disconnected indicator as a named Connect button when actionable", async () => {
    const onConnectAi = vi.fn();
    const { getByTestId } = render(StatusBar, {
      props: { ...baseProps, aiChip: "connect", onConnectAi },
    });

    const indicator = getByTestId("status-ai-indicator");
    expect(indicator.tagName).toBe("BUTTON");
    expect(indicator.getAttribute("aria-label")).toBe(
      "AI not connected. Connect AI, or open your AI app.",
    );
    expect(indicator.getAttribute("data-ai-action")).toBe("connect");
    await fireEvent.click(indicator);
    expect(onConnectAi).toHaveBeenCalledOnce();
  });

  // #1521: the new action must reach its own handler, never the connect or
  // restart branch a binary ternary would route it to.
  it("the ai-off chip opens license settings and nothing else", async () => {
    const onConnectAi = vi.fn();
    const onRestartClaude = vi.fn();
    const onOpenLicenseSettings = vi.fn();
    const { getByTestId, queryByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        aiState: "stopped",
        aiChip: "ai-off",
        aiNotice: "unlicensed",
        onConnectAi,
        onRestartClaude,
        onOpenLicenseSettings,
      },
    });
    const indicator = getByTestId("status-ai-indicator");
    expect(indicator.getAttribute("data-ai-action")).toBe("ai-off");
    expect(indicator.textContent).toContain("AI off");
    await fireEvent.click(indicator);
    expect(onOpenLicenseSettings).toHaveBeenCalledOnce();
    expect(onConnectAi).not.toHaveBeenCalled();
    expect(onRestartClaude).not.toHaveBeenCalled();
    // Sanity only: `aiLauncherFailure` is at its default here. The suppression
    // itself lives in the hook and is pinned by useAiReadiness's "launcherFailure
    // is suppressed while refused".
    expect(queryByTestId("status-tandem-claude-down")).toBeNull();
  });

  it.each([
    ["account-choice", "onOpenClaudeSettings"],
    ["start-refused", "onRetryClaude"],
  ] as const)("the %s chip calls %s and never Restart", async (aiChip, handler) => {
    const handlers = {
      onOpenClaudeSettings: vi.fn(),
      onRetryClaude: vi.fn(),
      onRestartClaude: vi.fn(),
    };
    const { getByTestId } = render(StatusBar, {
      props: { ...baseProps, ...handlers, aiState: "stopped", aiChip },
    });
    await fireEvent.click(getByTestId("status-ai-indicator"));
    for (const [name, fn] of Object.entries(handlers)) {
      expect(fn, name).toHaveBeenCalledTimes(name === handler ? 1 : 0);
    }
  });

  it("an unverifiable holder is never told 'unlicensed' or shown the purchase URL", () => {
    const { getByTestId } = render(StatusBar, {
      props: { ...baseProps, aiState: "stopped", aiChip: "ai-off", aiNotice: "unverifiable" },
    });
    const indicator = getByTestId("status-ai-indicator");
    for (const text of [
      indicator.getAttribute("title") ?? "",
      indicator.getAttribute("aria-label") ?? "",
    ]) {
      expect(text).not.toMatch(/unlicensed/i);
      expect(text).not.toContain("Activate a license");
      expect(text).not.toContain(TANDEM_SITE_URL);
    }
  });

  it("the unlicensed twin's copy does name the state", () => {
    const { getByTestId } = render(StatusBar, {
      props: { ...baseProps, aiState: "stopped", aiChip: "ai-off", aiNotice: "unlicensed" },
    });
    expect(getByTestId("status-ai-indicator").getAttribute("title")).toContain("unlicensed");
  });

  it("renders Restart with a state-specific accessible name", async () => {
    const onRestartClaude = vi.fn();
    const { getByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        aiState: "stopped",
        aiChip: "restart",
        onRestartClaude,
      },
    });

    const indicator = getByTestId("status-ai-indicator");
    expect(indicator.getAttribute("aria-label")).toBe(
      "Claude Code has stopped. Restart Claude Code.",
    );
    await fireEvent.click(indicator);
    expect(onRestartClaude).toHaveBeenCalledOnce();
  });

  // #1268 defect 1: the "setup" chip (keyed off `lastError === "cli-unusable"`
  // in the hook — see useAiReadiness's `AiChip` doc comment)
  // used to announce "Set up Claude Code" via title/aria-label while the
  // separate onclick ternary had silently lost that branch and fell through
  // to onRestartClaude. Assert the announced label AND the invoked handler
  // agree, with a positive control proving onRestartClaude is reachable at
  // all (so a bug that made onclick always resolve to undefined wouldn't
  // pass by both assertions vacuously succeeding).
  it("renders Setup with a state-specific accessible name whose handler matches", async () => {
    const onConnectAi = vi.fn();
    const onRestartClaude = vi.fn();
    const { getByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        aiState: "stopped",
        aiChip: "setup",
        onConnectAi,
        onRestartClaude,
      },
    });

    const indicator = getByTestId("status-ai-indicator");
    expect(indicator.getAttribute("aria-label")).toBe(
      "Claude Code needs to be installed. Set up Claude Code.",
    );
    expect(indicator.getAttribute("data-ai-action")).toBe("setup");
    await fireEvent.click(indicator);
    expect(onConnectAi).toHaveBeenCalledOnce();
    expect(onRestartClaude).not.toHaveBeenCalled();
  });

  it("keeps a connected, non-actionable status as a labelled image", () => {
    const { getByTestId } = render(StatusBar, {
      props: { ...baseProps, aiLiveIndicator: "connected", aiState: "ready" },
    });

    const indicator = getByTestId("status-ai-indicator");
    expect(indicator.tagName).toBe("DIV");
    expect(indicator.getAttribute("role")).toBe("img");
    expect(indicator.getAttribute("aria-label")).toContain("Something is connected to Tandem");
  });
  // #1287: the Solo qualifier is only meaningful when it renders from the real
  // component. An earlier draft asserted it via `page.setContent()` in an E2E
  // spec -- writing the HTML and then reading it back, which passes with the
  // feature deleted. These render StatusBar itself.
  it("qualifies Claude's activity text in Solo so it doesn't read as disproving the hold", () => {
    const { getByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        soloMode: true,
        aiLiveIndicator: "solo-paused" as const,
        aiState: "ready" as const,
        claudeStatus: "reviewing scratchpad…",
        claudeActive: true,
      },
    });

    const indicator = getByTestId("status-ai-indicator");
    expect(indicator.textContent).toContain("Solo · comments held");
    expect(indicator.textContent).toContain(" · reviewing scratchpad… (not your comments)");
    // The label already says "held"; the qualifier must add the missing fact,
    // not restate it on a status strip whose scarcest resource is width.
    expect(indicator.textContent).not.toContain("comments still held");
  });

  it("leaves the connected copy unqualified -- it makes no forwarding promise", () => {
    const { getByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        aiLiveIndicator: "connected" as const,
        aiState: "ready" as const,
        claudeStatus: "reviewing scratchpad…",
        claudeActive: true,
      },
    });

    const indicator = getByTestId("status-ai-indicator");
    // Positive control: the activity text IS rendering here, so the negative
    // assertion below is about the gate and not about an empty pill.
    expect(indicator.textContent).toContain("reviewing scratchpad…");
    expect(indicator.textContent).not.toContain("not your comments");
    // The separator keeps its leading space: Svelte trims whitespace at the start
    // of an `{#if}` body, which rendered "AI connected· reviewing…".
    expect(indicator.textContent).toContain(" · reviewing scratchpad…");
  });

  it("spaces the activity after the session count too", () => {
    const { getByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        aiLiveIndicator: "connected" as const,
        aiState: "ready" as const,
        aiSessionCount: 2,
        claudeStatus: "reviewing scratchpad…",
        claudeActive: true,
      },
    });

    expect(getByTestId("status-ai-indicator").textContent).toContain(
      "2 sessions · reviewing scratchpad…",
    );
  });
});

/**
 * The chat UI shows status only for the chat's attached session (Bryan,
 * 2026-10-09). Beside "Tandem's Claude", presence activity may be another
 * session's, so only the supervisor's own `busy` renders.
 */
describe("StatusBar — Tandem's Claude activity", () => {
  const foreignActivity = {
    claudeStatus: "reviewing scratchpad…",
    claudeActive: true,
    claudeWorkingTool: "tandem_edit",
  };

  it("suppresses another session's activity while Tandem's Claude runs", () => {
    const { getByTestId, queryByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        ...foreignActivity,
        aiState: "ready" as const,
        aiLiveIndicator: "connected" as const,
        aiLauncherRunning: true,
      },
    });
    const indicator = getByTestId("status-ai-indicator");
    expect(indicator.textContent).toContain("Tandem's Claude");
    expect(indicator.textContent).not.toContain("reviewing scratchpad…");
    expect(queryByTestId("claude-working-indicator")).toBeNull();
    // `claudeActive` would pulse the dot without the `pulse` override.
    const dot = indicator.querySelector(".claude-dot") as HTMLElement;
    expect(dot.getAttribute("style")).toContain("animation: none");
  });

  it("positive control: the same activity renders when the launcher is not running", () => {
    const { getByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        ...foreignActivity,
        aiState: "ready" as const,
        aiLiveIndicator: "connected" as const,
      },
    });
    const indicator = getByTestId("status-ai-indicator");
    expect(indicator.textContent).toContain("reviewing scratchpad…");
    expect(getByTestId("claude-working-indicator").textContent).toContain("is editing");
    const dot = indicator.querySelector(".claude-dot") as HTMLElement;
    expect(dot.getAttribute("style")).toContain("tandem-status-pulse");
  });

  it("re-sources the working pill to the launcher's busy flag", () => {
    const { getByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        ...foreignActivity,
        aiState: "ready" as const,
        aiLiveIndicator: "connected" as const,
        aiLauncherRunning: true,
        aiLauncherBusy: true,
      },
    });
    const pill = getByTestId("claude-working-indicator");
    expect(pill.textContent).toContain("Tandem's Claude is working…");
    expect(pill.getAttribute("role")).toBe("status");
    // The dot pulses from `busy` through the `pulse` override, not from presence.
    const dot = getByTestId("status-ai-indicator").querySelector(".claude-dot") as HTMLElement;
    expect(dot.getAttribute("style")).toContain("tandem-status-pulse");
  });
});

/** #2167: App passes activity already attributed to the document's holder, with its name. */
describe("StatusBar — attributed activity (#2167)", () => {
  const named = {
    claudeStatus: "reviewing",
    claudeStatusBy: "terminal owner-k7qx",
    claudeActive: true,
    claudeWorkingTool: "tandem_edit",
    claudeWorkingBy: "terminal owner-k7qx",
    aiState: "ready" as const,
    aiLiveIndicator: "connected" as const,
  };

  it("names the holder in the status suffix and the working pill", () => {
    const { getByTestId } = render(StatusBar, { props: { ...baseProps, ...named } });
    expect(getByTestId("status-ai-indicator").textContent).toContain(
      " · terminal owner-k7qx: reviewing",
    );
    expect(getByTestId("claude-working-indicator").textContent).toContain(
      "terminal owner-k7qx is editing…",
    );
  });

  it("beside an idle Tandem's Claude, another holder's activity still shows, named", () => {
    const { getByTestId } = render(StatusBar, {
      props: { ...baseProps, ...named, aiLauncherRunning: true, aiLauncherAttached: true },
    });
    expect(getByTestId("status-ai-indicator").textContent).toContain(
      "terminal owner-k7qx: reviewing",
    );
    expect(getByTestId("claude-working-indicator").textContent).toContain(
      "terminal owner-k7qx is editing…",
    );
  });
});

describe("StatusBar — Tandem's Claude isn't running", () => {
  const attached = {
    aiState: "ready" as const,
    aiLiveIndicator: "connected" as const,
  };

  it("renders nothing when there is no failure", () => {
    const { queryByTestId } = render(StatusBar, { props: { ...baseProps, ...attached } });
    expect(queryByTestId("status-tandem-claude-down")).toBeNull();
  });

  it("restart: says the user's own Claude is unaffected and calls restart", async () => {
    const onRestartClaude = vi.fn();
    const onConnectAi = vi.fn();
    const { getByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        ...attached,
        aiLauncherFailure: "restart" as const,
        onRestartClaude,
        onConnectAi,
      },
    });
    const btn = getByTestId("status-tandem-claude-down");
    expect(btn.textContent).toContain("Tandem's Claude isn't running");
    expect(btn.getAttribute("aria-label")).toContain(
      "any Claude you started yourself is unaffected",
    );
    await fireEvent.click(btn);
    expect(onRestartClaude).toHaveBeenCalledOnce();
    expect(onConnectAi).not.toHaveBeenCalled();
  });

  it("setup: opens the wizard, not a restart (the #1268 handler pairing)", async () => {
    const onRestartClaude = vi.fn();
    const onConnectAi = vi.fn();
    const { getByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        ...attached,
        aiLauncherFailure: "setup" as const,
        onRestartClaude,
        onConnectAi,
      },
    });
    const btn = getByTestId("status-tandem-claude-down");
    expect(btn.textContent).toContain("Tandem's Claude can't start");
    await fireEvent.click(btn);
    expect(onConnectAi).toHaveBeenCalledOnce();
    expect(onRestartClaude).not.toHaveBeenCalled();
  });

  it("sign-in: names the sign-in and checks again via restart", async () => {
    const onRestartClaude = vi.fn();
    const { getByTestId } = render(StatusBar, {
      props: { ...baseProps, ...attached, aiLauncherFailure: "sign-in" as const, onRestartClaude },
    });
    const btn = getByTestId("status-tandem-claude-down");
    expect(btn.textContent).toContain("Tandem's Claude: sign in");
    await fireEvent.click(btn);
    expect(onRestartClaude).toHaveBeenCalledOnce();
  });

  it("dismiss calls the caller's handler", async () => {
    const onDismissLauncherFailure = vi.fn();
    const { getByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        ...attached,
        aiLauncherFailure: "restart" as const,
        onDismissLauncherFailure,
      },
    });
    await fireEvent.click(getByTestId("status-tandem-claude-down-dismiss"));
    expect(onDismissLauncherFailure).toHaveBeenCalledOnce();
  });

  it("sits beside the attached pill rather than replacing it", () => {
    const { getByTestId } = render(StatusBar, {
      props: { ...baseProps, ...attached, aiLauncherFailure: "restart" as const },
    });
    expect(getByTestId("status-tandem-claude-down")).toBeTruthy();
    expect(getByTestId("status-ai-indicator").textContent).toContain("AI attached");
  });

  it("a dismissal hides the button and leaves the pill as it was", () => {
    const { getByTestId, queryByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        ...attached,
        aiLauncherFailure: "restart" as const,
        aiLauncherFailureDismissed: true,
      },
    });
    expect(queryByTestId("status-tandem-claude-down")).toBeNull();
    expect(getByTestId("status-ai-indicator").textContent).toContain("AI attached");
  });
});

/** Bryan, 2026-10-11: "i do want the colors to be honest. the status pill
 * should indicate how many sessions are connected as well". */
describe("StatusBar — honest colour and session count", () => {
  const launcher = {
    aiState: "ready" as const,
    aiLiveIndicator: "connected" as const,
    aiLauncherRunning: true,
  };

  it("keeps the dot neutral beside Tandem's Claude when the connection isn't matched to it", () => {
    const { getByTestId } = render(StatusBar, { props: { ...baseProps, ...launcher } });
    const dot = getByTestId("status-ai-indicator").querySelector(".claude-dot") as HTMLElement;
    expect(dot.classList.contains("pending-ring")).toBe(true);
  });

  it("turns it green only when the server matched the connection to Tandem's Claude", () => {
    const { getByTestId } = render(StatusBar, {
      props: { ...baseProps, ...launcher, aiLauncherAttached: true },
    });
    const dot = getByTestId("status-ai-indicator").querySelector(".claude-dot") as HTMLElement;
    expect(dot.classList.contains("pending-ring")).toBe(false);
  });

  it("shows the session count beside the label and in the tooltip", () => {
    const { getByTestId } = render(StatusBar, {
      props: { ...baseProps, ...launcher, aiSessionCount: 2 },
    });
    expect(getByTestId("status-ai-session-count").textContent).toBe(" · 2 sessions");
    const pill = getByTestId("status-ai-indicator");
    expect(pill.textContent).toContain("Tandem's Claude · 2 sessions");
    expect(pill.getAttribute("title")).toContain("2 sessions are connected to Tandem");
    expect(pill.getAttribute("aria-label")).toContain("2 sessions are connected to Tandem");
  });

  it("shows no count when it is unknown", () => {
    const { queryByTestId } = render(StatusBar, { props: { ...baseProps, ...launcher } });
    expect(queryByTestId("status-ai-session-count")).toBeNull();
  });
});

describe("StatusBar — a leftover session", () => {
  it("shows 'AI attached' hollow, without a count, when no session is live", () => {
    const { getByTestId, queryByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        aiState: "ready" as const,
        aiLiveIndicator: "connected" as const,
        aiSessionCount: 0,
      },
    });
    const pill = getByTestId("status-ai-indicator");
    expect(pill.getAttribute("data-ai-state")).toBe("connected-stale");
    expect(pill.textContent).toContain("AI attached");
    const dot = pill.querySelector(".claude-dot") as HTMLElement;
    expect(dot.classList.contains("pending-ring")).toBe(true);
    expect(queryByTestId("status-ai-session-count")).toBeNull();
  });
});

describe("StatusBar — Tandem's Claude in standby (#2195)", () => {
  it("the standby pill is the Start button, named by its own label, and calls onStartClaude", async () => {
    const onStartClaude = vi.fn();
    const onRestartClaude = vi.fn();
    const onConnectAi = vi.fn();
    const { getByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        aiState: "stopped",
        aiChip: "start",
        aiLauncherStandby: "off",
        onStartClaude,
        onRestartClaude,
        onConnectAi,
      },
    });
    const indicator = getByTestId("status-ai-indicator");
    expect(indicator.tagName).toBe("BUTTON");
    expect(indicator.getAttribute("data-ai-state")).toBe("standby");
    expect(indicator.getAttribute("data-ai-action")).toBe("start");
    expect(indicator.textContent).toContain("Tandem's Claude is off");
    // The visible label is inside the accessible name (WCAG 2.5.3).
    expect(indicator.getAttribute("aria-label")).toBe(
      "Tandem's Claude is off. Start Tandem's Claude.",
    );
    await fireEvent.click(indicator);
    expect(onStartClaude).toHaveBeenCalledOnce();
    // The #1268 pairing: a start CTA must never reach the wizard or a restart.
    expect(onConnectAi).not.toHaveBeenCalled();
    expect(onRestartClaude).not.toHaveBeenCalled();
  });

  it("each standby has its own label", () => {
    const labels: Record<string, string> = {
      off: "Tandem's Claude is off",
      "awaiting-start": "Tandem's Claude hasn't started",
      idle: "Tandem's Claude stopped (idle)",
    };
    for (const [standby, label] of Object.entries(labels)) {
      const { getByTestId, unmount } = render(StatusBar, {
        props: {
          ...baseProps,
          aiState: "stopped",
          aiChip: "start",
          aiLauncherStandby: standby as "off" | "awaiting-start" | "idle",
        },
      });
      expect(getByTestId("status-ai-indicator").textContent).toContain(label);
      unmount();
    }
  });

  it("a start in progress reads 'Starting Claude…', not 'Restarting'", () => {
    const { getByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        aiState: "stopped",
        aiLauncherRestarting: true,
        aiLauncherStarting: true,
      },
    });
    expect(getByTestId("status-ai-indicator").textContent).toContain("Starting Claude…");
  });
});

describe("StatusBar — Reconnected flash (#2258)", () => {
  const down = { ...baseProps, connected: false, connectionStatus: "connecting" as const };
  const up = { ...baseProps, connected: true, connectionStatus: "connected" as const };

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("the page's first connect is not a reconnect", async () => {
    const { container, rerender } = render(StatusBar, { props: down });
    await rerender(up);
    expect(container.textContent).toContain("Synced");
    expect(container.textContent).not.toContain("Reconnected");
  });

  it("a connect after a drop flashes, then settles to Synced", async () => {
    const { container, rerender } = render(StatusBar, { props: down });
    await rerender(up);
    await rerender(down);
    await rerender(up);
    expect(container.textContent).toContain("Reconnected");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(container.textContent).not.toContain("Reconnected");
    expect(container.textContent).toContain("Synced");
  });

  it("a drop inside the flash window shows the drop, not a stuck Reconnected", async () => {
    const { container, rerender } = render(StatusBar, { props: up });
    await rerender(down);
    await rerender(up);
    expect(container.textContent).toContain("Reconnected");
    await rerender(down);
    expect(container.textContent).toContain("Reconnecting…");
    expect(container.textContent).not.toContain("Reconnected");
  });

  it("before the first connect, the pill says Connecting…, not Reconnecting… (#2277)", async () => {
    const { container, rerender } = render(StatusBar, { props: down });
    expect(container.textContent).toContain("Connecting…");
    expect(container.textContent).not.toContain("Reconnecting");
    // Positive control: after a connect and a drop it is a reconnect.
    await rerender(up);
    await rerender(down);
    expect(container.textContent).toContain("Reconnecting…");
  });

  it("mounting already connected does not flash", () => {
    const { container } = render(StatusBar, { props: up });
    expect(container.textContent).not.toContain("Reconnected");
  });
});

describe("StatusBar in the local period (#1123 part B, R7)", () => {
  const S =
    "Chat is set to your local model. Tandem does not send Claude the chat messages you send while it is, then or later.";

  it("the label, the info tone's colours, and the session suffix where today's view shows one", () => {
    const { getByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        aiState: "ready",
        aiLiveIndicator: "connected",
        aiSessionCount: 2,
        aiLocalChat: "local",
      },
    });
    const indicator = getByTestId("status-ai-indicator");
    expect(indicator.getAttribute("data-ai-state")).toBe("local-connected");
    expect(indicator.textContent).toContain("Chat: your local model");
    expect(getByTestId("status-ai-session-count").textContent).toBe(" · 2 sessions");
    const dot = indicator.querySelector<HTMLElement>(".claude-dot");
    expect(dot?.getAttribute("style")).toContain("var(--tandem-info)");
    expect(dot?.getAttribute("style")).not.toContain("var(--tandem-success)");
    const label = indicator.querySelector<HTMLElement>(".status-label-fade");
    expect(label?.getAttribute("style")).toContain("var(--tandem-info-fg-strong)");
  });

  it("Claude's own status suffix reads 'Claude: …' in a local view, plain out of it", () => {
    const local = render(StatusBar, {
      props: {
        ...baseProps,
        aiState: "ready",
        aiLiveIndicator: "connected",
        claudeStatus: "reviewing",
        aiLocalChat: "local",
      },
    });
    expect(local.getByTestId("status-ai-indicator").textContent).toContain(" · Claude: reviewing");
    cleanup();
    const today = render(StatusBar, {
      props: {
        ...baseProps,
        aiState: "ready",
        aiLiveIndicator: "connected",
        claudeStatus: "reviewing",
      },
    });
    expect(today.getByTestId("status-ai-indicator").textContent).toContain(" · reviewing");
    expect(today.getByTestId("status-ai-indicator").textContent).not.toContain("Claude: ");
  });

  it("'can't answer' uses not-connected's colours", () => {
    const { getByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        aiState: "ready",
        aiLiveIndicator: "connected",
        aiLocalChat: "unusable",
      },
    });
    const indicator = getByTestId("status-ai-indicator");
    expect(indicator.textContent).toContain("Your local model can't answer");
    expect(indicator.querySelector(".claude-dot")?.getAttribute("style")).toContain(
      "var(--tandem-fg-subtle)",
    );
  });

  it("a chip's title and accessible name begin with the label and S, then the CTA's text; the action is today's", async () => {
    const onStartClaude = vi.fn();
    const { getByTestId } = render(StatusBar, {
      props: {
        ...baseProps,
        aiState: "stopped",
        aiChip: "start",
        aiLauncherStandby: "off",
        aiLocalChat: "local",
        onStartClaude,
      },
    });
    const indicator = getByTestId("status-ai-indicator");
    expect(indicator.getAttribute("title")).toBe(
      `Chat: your local model. ${S} Tandem's Claude isn't running. Click to start it.`,
    );
    expect(indicator.getAttribute("aria-label")).toBe(
      `Chat: your local model. ${S} Start Tandem's Claude.`,
    );
    await fireEvent.click(indicator);
    expect(onStartClaude).toHaveBeenCalledOnce();
  });

  it("with the read known local, a failed launcher poll keeps the local label (review round 1, item 10)", async () => {
    // App derives `aiLocalChat` from the store's read alone when it is known
    // (`localChatSettingFor`, pinned in chat-answerer-store.svelte.test.ts);
    // a failed poll clears only the launcher's fresh view. Before: running.
    const view = render(StatusBar, {
      props: { ...baseProps, aiState: "ready", aiLauncherRunning: true, aiLocalChat: "local" },
    });
    expect(view.getByTestId("status-ai-indicator").textContent).toContain("Chat: your local model");
    // After the failed poll: the launcher no longer reads running.
    await view.rerender({
      ...baseProps,
      aiState: "stopped",
      aiLauncherRunning: false,
      aiLocalChat: "local",
    });
    const indicator = view.getByTestId("status-ai-indicator");
    expect(indicator.textContent).toContain("Chat: your local model");
    expect(indicator.getAttribute("data-ai-state")).toBe("local-not-connected");
  });

  it("out of the local period the same chip reads as today", () => {
    const { getByTestId } = render(StatusBar, {
      props: { ...baseProps, aiState: "stopped", aiChip: "start", aiLauncherStandby: "off" },
    });
    expect(getByTestId("status-ai-indicator").getAttribute("title")).toBe(
      "Tandem's Claude is off. Tandem's Claude isn't running. Click to start it.",
    );
  });
});
