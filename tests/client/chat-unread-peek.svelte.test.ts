// @vitest-environment happy-dom

/**
 * The unread badge of the collapsed right rail (`layout/ChatUnreadPeek.svelte`,
 * out of App.svelte in tech-debt step D3.11): its number, its "9+" cap, its
 * two accessible names and its click. The last describe pins App's side from
 * source: when it shows, and what it is handed.
 */
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import ChatUnreadPeek from "../../src/client/layout/ChatUnreadPeek.svelte";
import { readAppSource } from "../helpers/app-source";

afterEach(cleanup);

function badge(props: {
  unreadCount: number;
  pendingPermissionCount: number;
  agentName?: string | null;
  onFocus?: () => void;
}): HTMLButtonElement {
  const { container } = render(ChatUnreadPeek, {
    props: { agentName: "OpenCode", onFocus: () => {}, ...props },
  });
  const button = container.querySelector("button.chat-unread-peek");
  expect(button).not.toBeNull();
  return button as HTMLButtonElement;
}

describe("the collapsed right rail's unread badge", () => {
  it.each([
    [1, 0, "1"],
    [9, 0, "9"],
    [10, 0, "9+"],
    [0, 3, "3"],
    [4, 5, "9"],
    [5, 5, "9+"],
  ])("%i unread and %i permission requests read %s", (unread, pending, text) => {
    expect(
      badge({ unreadCount: unread, pendingPermissionCount: pending }).textContent?.trim(),
    ).toBe(text);
  });

  it("names unread chat messages, singular and plural", () => {
    const one = badge({ unreadCount: 1, pendingPermissionCount: 0 });
    expect(one.getAttribute("aria-label")).toBe("1 unread chat message");
    expect(one.hasAttribute("data-acp-permission")).toBe(false);
    cleanup();
    expect(badge({ unreadCount: 12, pendingPermissionCount: 0 }).getAttribute("aria-label")).toBe(
      "12 unread chat messages",
    );
  });

  it("a waiting permission request names the badge instead, and marks it", () => {
    const one = badge({ unreadCount: 7, pendingPermissionCount: 1 });
    expect(one.getAttribute("aria-label")).toBe("1 pending OpenCode permission request");
    expect(one.getAttribute("data-acp-permission")).toBe("true");
    cleanup();
    expect(
      badge({ unreadCount: 0, pendingPermissionCount: 2, agentName: "Codex" }).getAttribute(
        "aria-label",
      ),
    ).toBe("2 pending Codex permission requests");
  });

  it("follows its inputs when they change", async () => {
    const { container, rerender } = render(ChatUnreadPeek, {
      props: {
        unreadCount: 2,
        pendingPermissionCount: 0,
        agentName: "OpenCode",
        onFocus: () => {},
      },
    });
    const button = container.querySelector("button.chat-unread-peek");
    expect(button?.textContent?.trim()).toBe("2");
    await rerender({ unreadCount: 2, pendingPermissionCount: 9 });
    expect(button?.textContent?.trim()).toBe("9+");
    expect(button?.getAttribute("aria-label")).toBe("9 pending OpenCode permission requests");
  });

  it("is a button titled Focus Chat whose click focuses Chat", async () => {
    const onFocus = vi.fn();
    const button = badge({ unreadCount: 2, pendingPermissionCount: 0, onFocus });
    expect(button.getAttribute("type")).toBe("button");
    expect(button.getAttribute("title")).toBe("Focus Chat");
    await fireEvent.click(button);
    expect(onFocus).toHaveBeenCalledTimes(1);
  });
});

describe("App shows the badge only over a collapsed rail with something waiting", () => {
  const APP = readAppSource();

  it("mounts it once, inside that condition, with its four inputs", () => {
    expect(APP.match(/<ChatUnreadPeek\b/g)).toHaveLength(1);
    const from = APP.indexOf(
      "{#if !effectiveRightVisible && chatState.unreadCount + acp.pendingPermissionCount > 0}",
    );
    expect(from).toBeGreaterThan(-1);
    const to = APP.indexOf("{/if}", from);
    expect(APP.slice(from, to + 5).replace(/\s+/g, " ")).toBe(
      [
        "{#if !effectiveRightVisible && chatState.unreadCount + acp.pendingPermissionCount > 0}",
        "<ChatUnreadPeek",
        "unreadCount={chatState.unreadCount}",
        "pendingPermissionCount={acp.pendingPermissionCount}",
        "agentName={acp.agentName}",
        "onFocus={focusChat}",
        "/>",
        "{/if}",
      ].join(" "),
    );
    // In the right rail's peek snippet, right after its strip.
    const before = APP.slice(0, from).trimEnd();
    expect(before.endsWith("onActivate={toggleRightPanel} />")).toBe(true);
    // The class and its rules live in the component now.
    expect(APP).not.toContain("chat-unread-peek");
  });
});
