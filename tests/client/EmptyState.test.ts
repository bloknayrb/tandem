// @vitest-environment happy-dom

import { render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EmptyState from "../../src/client/components/EmptyState.svelte";
import { AI_CTA, type AiChip } from "../../src/client/status/ai-cta";
import type { AiNotice } from "../../src/client/utils/license-ui.js";
import { DISCONNECT_DEBOUNCE_MS, TANDEM_SITE_URL } from "../../src/shared/constants.js";

function makeProps(overrides: Record<string, unknown> = {}) {
  return {
    connected: true,
    aiChip: null,
    // What readiness guarantees: a refusal exactly when the chip is `ai-off`.
    aiNotice: (overrides.aiChip === "ai-off" ? "unlicensed" : null) as AiNotice | null,
    onOpenFile: vi.fn(),
    onRetry: vi.fn(),
    onOpenSettings: vi.fn(),
    onConnectAi: vi.fn(),
    onRestartClaude: vi.fn(),
    onStartFreshClaude: vi.fn(),
    onStartClaude: vi.fn(),
    onCarryOnClaude: vi.fn(),
    onRetryClaude: vi.fn(),
    startRefusal: null,
    onOpenLicenseSettings: vi.fn(),
    ...overrides,
  };
}

// Bound queries from @testing-library/svelte default to document.body, which
// accumulates across renders without auto-cleanup; scope to the render's
// container instead (mirrors connection-banner.test.ts).
const byTestId = (container: HTMLElement, id: string) =>
  container.querySelector<HTMLElement>(`[data-testid='${id}']`);

describe("EmptyState", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Every non-null chip, derived from the exhaustive `AI_CTA` map rather than a
  // hand-written list (#1521). The hand list this replaces had already missed
  // `sign-in`; keying on the map means a new chip with no branch here is a red
  // test — the `{:else}` guard a Svelte `{#if}` chain cannot express.
  const CHIPS = Object.keys(AI_CTA) as Exclude<AiChip, null>[];

  describe("state A — no document open", () => {
    it.each([
      {
        why: "aiChip null (ready/booting/solo) → state A + product-positioning line, no CTA",
        aiChip: null,
        expectSecondary: true,
        expectedTestId: null,
      },
      {
        why: "aiChip 'connect' → Connect AI CTA, no positioning line",
        aiChip: "connect",
        expectSecondary: false,
        expectedTestId: "empty-state-connect-ai",
      },
      {
        why: "aiChip 'setup' (keyed off lastError === cli-unusable) → Set up Claude Code CTA, no positioning line",
        aiChip: "setup",
        expectSecondary: false,
        expectedTestId: "empty-state-setup-claude",
      },
      {
        why: "aiChip 'restart' → Restart Claude Code CTA, no positioning line",
        aiChip: "restart",
        expectSecondary: false,
        expectedTestId: "empty-state-restart-claude",
      },
      {
        why: "aiChip 'ai-off' (#1521) → Open license settings CTA, no positioning line",
        aiChip: "ai-off",
        expectSecondary: false,
        expectedTestId: "empty-state-open-license-settings",
      },
    ])("$why", ({ aiChip, expectSecondary, expectedTestId }) => {
      const { container } = render(EmptyState, {
        props: makeProps({ connected: true, aiChip }),
      });

      // State A is the default (connected, not yet disconnected).
      expect(byTestId(container, "empty-state-open-file")).toBeTruthy();
      expect(byTestId(container, "empty-state-retry")).toBeNull();
      expect(container.textContent).toContain("Nothing open yet");

      // The product-positioning line shows only when there's no AI CTA to make.
      const hasSecondary =
        container.textContent?.includes("Tandem works alongside Claude") ?? false;
      expect(hasSecondary).toBe(expectSecondary);

      if (expectedTestId) expect(byTestId(container, expectedTestId)).toBeTruthy();
      // Exactly the expected chip's buttons are present — every other chip's
      // must be absent, distinguishing the branches from each other (not just
      // "some CTA rendered").
      for (const chip of CHIPS) {
        const present = container.querySelector(`[data-ai-chip='${chip}']`) !== null;
        expect(present).toBe(chip === aiChip);
      }
    });

    it.each(CHIPS)("every chip has its own branch: %s renders a CTA", (chip) => {
      const { container } = render(EmptyState, {
        props: makeProps({ connected: true, aiChip: chip }),
      });
      expect(container.querySelector(`button[data-ai-chip='${chip}']`)).toBeTruthy();
      expect(container.textContent).not.toContain("Tandem works alongside Claude");
    });

    it("the ai-off CTA opens license settings and nothing else", async () => {
      const props = makeProps({
        connected: true,
        aiChip: "ai-off",
        aiNotice: "unlicensed",
        onOpenLicenseSettings: vi.fn(),
      });
      const { container } = render(EmptyState, { props });
      byTestId(container, "empty-state-open-license-settings")?.click();
      await tick();
      expect(props.onOpenLicenseSettings).toHaveBeenCalledOnce();
      expect(props.onConnectAi).not.toHaveBeenCalled();
      expect(props.onRestartClaude).not.toHaveBeenCalled();
      expect(container.textContent).toContain("unlicensed");
    });

    it("the unverifiable line never says unlicensed, Activate a license, or the purchase URL", () => {
      const { container } = render(EmptyState, {
        props: makeProps({ connected: true, aiChip: "ai-off", aiNotice: "unverifiable" }),
      });
      const text = container.textContent ?? "";
      expect(text).not.toMatch(/unlicensed/i);
      expect(text).not.toContain("Activate a license");
      expect(text).not.toContain(TANDEM_SITE_URL);
    });

    it("Open file… fires onOpenFile", async () => {
      const props = makeProps({ connected: true });
      const { container } = render(EmptyState, { props });

      byTestId(container, "empty-state-open-file")?.click();
      await tick();

      expect(props.onOpenFile).toHaveBeenCalledOnce();
      expect(props.onRetry).not.toHaveBeenCalled();
    });

    it("Connect AI CTA fires onConnectAi", async () => {
      const props = makeProps({ connected: true, aiChip: "connect" });
      const { container } = render(EmptyState, { props });

      byTestId(container, "empty-state-connect-ai")?.click();
      await tick();

      expect(props.onConnectAi).toHaveBeenCalledOnce();
      expect(props.onRestartClaude).not.toHaveBeenCalled();
    });

    it("aiChip 'connect' carries an honest data-ai-chip attribute", () => {
      const { container } = render(EmptyState, {
        props: makeProps({ connected: true, aiChip: "connect" }),
      });
      expect(byTestId(container, "empty-state-connect-ai")?.getAttribute("data-ai-chip")).toBe(
        "connect",
      );
    });

    // #1268 defect 2a: the install CTA was keyed on `lastError ===
    // "binary-not-found"`, which never fires for an uninstalled Claude CLI
    // (that surfaces as an ordinary reaper exit code). #1268 re-keyed it to
    // `circuit-open`, which fires for *any* crash loop; the supervisor now
    // probes at trip time and reports `cli-unusable` when the CLI really is
    // the problem — see the `AiChip` doc comment in useAiReadiness. Either
    // way the hook folds it into `aiChip === "setup"`, and EmptyState must
    // render the install CTA off that value alone.
    it("Set up Claude Code CTA (aiChip 'setup') fires onConnectAi, not onRestartClaude", async () => {
      const props = makeProps({ connected: true, aiChip: "setup" });
      const { container } = render(EmptyState, { props });

      const btn = byTestId(container, "empty-state-setup-claude");
      expect(btn?.textContent?.trim()).toBe("Set up Claude Code");
      expect(btn?.getAttribute("data-ai-chip")).toBe("setup");

      btn?.click();
      await tick();

      expect(props.onConnectAi).toHaveBeenCalledOnce();
      expect(props.onRestartClaude).not.toHaveBeenCalled();
      expect(props.onStartFreshClaude).not.toHaveBeenCalled();
    });

    // The `setup` branch used to offer exactly one CTA. That is a dead end
    // whenever the trip-time probe is wrong — it looks for a `claude` on PATH,
    // so an install under another name reads as absent — and it is the same
    // objection #1268 raised about the restart branch's single action.
    it("the setup branch offers a restart escape that fires onRestartClaude", async () => {
      const props = makeProps({ connected: true, aiChip: "setup" });
      const { container } = render(EmptyState, { props });

      // Positive control from the same render: the primary is present too, so
      // a passing assertion below can't be "the branch didn't render at all".
      expect(byTestId(container, "empty-state-setup-claude")).toBeTruthy();

      const escape = byTestId(container, "empty-state-setup-restart-anyway");
      expect(escape).toBeTruthy();
      escape?.click();
      await tick();
      expect(props.onRestartClaude).toHaveBeenCalledTimes(1);
      expect(props.onConnectAi).not.toHaveBeenCalled();
    });

    it("the restart branch does NOT render the setup branch's escape", () => {
      // Absence assertion, paired with a positive control: the restart branch
      // renders its own primary, so this pins branch-exclusivity rather than
      // an empty container.
      const { container } = render(EmptyState, {
        props: makeProps({ connected: true, aiChip: "restart" }),
      });
      expect(byTestId(container, "empty-state-restart-claude")).toBeTruthy();
      expect(byTestId(container, "empty-state-setup-restart-anyway")).toBeNull();
    });

    // #1780: a Claude Code that is not signed in gets its own branch. Its one
    // action re-checks through a restart — never the wizard, never Start Fresh.
    it("the sign-in branch offers Check again, which fires onRestartClaude", async () => {
      const props = makeProps({ connected: true, aiChip: "sign-in" });
      const { container } = render(EmptyState, { props });

      expect(container.textContent).toContain(
        "isn't signed in, or the API key it uses isn't valid",
      );
      const recheck = byTestId(container, "empty-state-sign-in-recheck");
      expect(recheck).toBeTruthy();
      expect(recheck?.getAttribute("data-ai-chip")).toBe("sign-in");
      recheck?.click();
      await tick();
      expect(props.onRestartClaude).toHaveBeenCalledOnce();
      expect(props.onConnectAi).not.toHaveBeenCalled();
      expect(byTestId(container, "empty-state-restart-claude")).toBeNull();
      expect(byTestId(container, "empty-state-start-fresh")).toBeNull();
    });

    // #2727: both answers, each only its own, and what carrying on does is said first.
    it("the account question offers its two answers and says where the conversation goes", async () => {
      const props = makeProps({ connected: true, aiChip: "account-choice" });
      const { container } = render(EmptyState, { props });
      expect(container.textContent).toContain("sends the earlier conversation to the account");
      byTestId(container, "empty-state-carry-on")?.click();
      await tick();
      expect(props.onCarryOnClaude).toHaveBeenCalledOnce();
      expect(props.onStartFreshClaude).not.toHaveBeenCalled();
      byTestId(container, "empty-state-account-start-fresh")?.click();
      await tick();
      expect(props.onStartFreshClaude).toHaveBeenCalledOnce();
      expect(props.onCarryOnClaude).toHaveBeenCalledOnce();
      expect(props.onRestartClaude).not.toHaveBeenCalled();
    });

    // #2339: the conversation is not what is wrong, so dropping it is not offered.
    it("a refused start says what to do and offers only Try again", async () => {
      const props = makeProps({ connected: true, aiChip: "start-refused", startRefusal: "update" });
      const { container } = render(EmptyState, { props });
      expect(container.textContent).toContain("too old");
      expect(container.querySelectorAll("[data-ai-chip]")).toHaveLength(1);
      byTestId(container, "empty-state-retry-claude")?.click();
      await tick();
      expect(props.onRetryClaude).toHaveBeenCalledOnce();
      expect(props.onRestartClaude).not.toHaveBeenCalled();
    });

    describe("aiChip 'restart' — primary Restart + secondary Start Fresh", () => {
      function renderRestart(overrides: Record<string, unknown> = {}) {
        const props = makeProps({ connected: true, aiChip: "restart", ...overrides });
        const result = render(EmptyState, { props });
        return { ...result, props };
      }

      it("both actions render with distinct testids and an honest data-ai-chip", () => {
        const { container } = renderRestart();

        const primary = byTestId(container, "empty-state-restart-claude");
        const secondary = byTestId(container, "empty-state-start-fresh");
        expect(primary).toBeTruthy();
        expect(secondary).toBeTruthy();
        expect(primary).not.toBe(secondary);
        expect(primary?.getAttribute("data-ai-chip")).toBe("restart");
        expect(secondary?.getAttribute("data-ai-chip")).toBe("restart");
      });

      // #1268 defect 2b: this button used to be labelled "Try Again" while
      // invoking the session-destroying start-fresh flow. The primary CTA
      // must now be non-destructive — positive control: it still does the
      // (safe) thing its label promises.
      it("primary Restart Claude Code CTA calls onRestartClaude, never onStartFreshClaude", async () => {
        const { container, props } = renderRestart();

        const btn = byTestId(container, "empty-state-restart-claude");
        expect(btn?.textContent?.trim()).toBe("Restart Claude Code");

        btn?.click();
        await tick();

        expect(props.onRestartClaude).toHaveBeenCalledOnce();
        expect(props.onStartFreshClaude).not.toHaveBeenCalled();
      });

      it("secondary Start Fresh CTA calls onStartFreshClaude, never onRestartClaude", async () => {
        const { container, props } = renderRestart();

        const btn = byTestId(container, "empty-state-start-fresh");
        expect(btn?.textContent?.trim()).toBe("Start a fresh conversation");

        btn?.click();
        await tick();

        expect(props.onStartFreshClaude).toHaveBeenCalledOnce();
        expect(props.onRestartClaude).not.toHaveBeenCalled();
      });

      // #1268 defect 2b: "cancelling that confirm leaves the user with no
      // exit from the empty state." The destructive confirm lives inside the
      // wired `onStartFreshClaude` handler (out of this component's scope —
      // a cancel there is a no-op prop call, same as any click), so the
      // structural guarantee EmptyState owns is that the primary, safe
      // Restart button is never removed or disabled as a side effect of the
      // secondary action being present or clicked. Positive control: the
      // primary button still fires its own handler afterwards.
      it("the primary Restart button stays a working exit after the secondary CTA is clicked", async () => {
        const { container, props } = renderRestart();

        byTestId(container, "empty-state-start-fresh")?.click();
        await tick();
        expect(props.onStartFreshClaude).toHaveBeenCalledOnce();

        const primary = byTestId(container, "empty-state-restart-claude");
        expect(primary).toBeTruthy();
        primary?.click();
        await tick();
        expect(props.onRestartClaude).toHaveBeenCalledOnce();
      });
    });
  });

  describe("state C — server unavailable (after disconnect debounce)", () => {
    async function renderDisconnected() {
      const props = makeProps({ connected: false });
      const result = render(EmptyState, { props });
      // The debounce delays state C so a brief blip doesn't flash it.
      await vi.advanceTimersByTimeAsync(DISCONNECT_DEBOUNCE_MS);
      await tick();
      return { ...result, props };
    }

    it("renders state C with both actions after the debounce", async () => {
      const { container } = await renderDisconnected();

      expect(byTestId(container, "empty-state-retry")).toBeTruthy();
      expect(byTestId(container, "empty-state-open-settings")).toBeTruthy();
      expect(byTestId(container, "empty-state-open-file")).toBeNull();
      expect(container.textContent).toContain("Server unavailable");
    });

    it("Retry fires onRetry; Open settings fires onOpenSettings", async () => {
      const { container, props } = await renderDisconnected();

      byTestId(container, "empty-state-retry")?.click();
      byTestId(container, "empty-state-open-settings")?.click();
      await tick();

      expect(props.onRetry).toHaveBeenCalledOnce();
      expect(props.onOpenSettings).toHaveBeenCalledOnce();
      expect(props.onOpenFile).not.toHaveBeenCalled();
    });

    it("does not flash state C before the debounce elapses", () => {
      const { container } = render(EmptyState, { props: makeProps({ connected: false }) });

      // Before the debounce window, state A still shows (no retry button yet).
      expect(byTestId(container, "empty-state-retry")).toBeNull();
      expect(byTestId(container, "empty-state-open-file")).toBeTruthy();
    });

    it("reconnect clears state C and returns to state A", async () => {
      const { container, rerender } = render(EmptyState, {
        props: makeProps({ connected: false }),
      });
      await vi.advanceTimersByTimeAsync(DISCONNECT_DEBOUNCE_MS);
      await tick();
      expect(byTestId(container, "empty-state-retry")).toBeTruthy();

      // Server returns: the $effect's connected branch must reset showDisconnected.
      // This is the only path that dismisses "Server unavailable" — guard against a
      // future "tidy" dropping the reset and stranding the user on state C.
      await rerender(makeProps({ connected: true }));
      await tick();
      expect(byTestId(container, "empty-state-retry")).toBeNull();
      expect(byTestId(container, "empty-state-open-file")).toBeTruthy();
    });

    it("reconnect within the debounce window cancels the pending flip to state C", async () => {
      const { container, rerender } = render(EmptyState, {
        props: makeProps({ connected: false }),
      });
      // Reconnect before the deadline; the effect cleanup must clearTimeout the
      // pending flip so the stale timer never fires state C after recovery.
      await vi.advanceTimersByTimeAsync(DISCONNECT_DEBOUNCE_MS / 2);
      await rerender(makeProps({ connected: true }));
      await vi.advanceTimersByTimeAsync(DISCONNECT_DEBOUNCE_MS);
      await tick();

      expect(byTestId(container, "empty-state-retry")).toBeNull();
      expect(byTestId(container, "empty-state-open-file")).toBeTruthy();
    });
  });

  it("decorative illustrations are aria-hidden", () => {
    const { container } = render(EmptyState, { props: makeProps() });
    const illus = container.querySelector(".empty-illus");
    expect(illus?.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("EmptyState — the start chip (#2195)", () => {
  it("offers Start, wired to onStartClaude and to nothing else", () => {
    const props = makeProps({ aiChip: "start" });
    const { container } = render(EmptyState, { props });
    const btn = container.querySelector<HTMLElement>("[data-testid='empty-state-start-claude']");
    expect(btn).not.toBeNull();
    expect(btn?.getAttribute("data-ai-chip")).toBe("start");
    btn?.click();
    expect(props.onStartClaude).toHaveBeenCalledOnce();
    expect(props.onRestartClaude).not.toHaveBeenCalled();
    expect(props.onConnectAi).not.toHaveBeenCalled();
    // Not a failure: no restart wording, no fresh-conversation secondary.
    expect(container.querySelector("[data-testid='empty-state-restart-claude']")).toBeNull();
    expect(container.querySelector("[data-testid='empty-state-start-fresh']")).toBeNull();
    expect(container.textContent).toContain("Tandem's Claude isn't running.");
  });
});
