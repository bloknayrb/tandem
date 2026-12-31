// @vitest-environment happy-dom

/**
 * The managed agent in the editor (ADR-060): the permission card, the chat
 * strip, the Settings section, the card stream, and what the status says.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsManagedAgentSection from "../../src/client/components/settings-tabs/SettingsManagedAgentSection.svelte";
import { createAcpAppBridge } from "../../src/client/hooks/useAcpAppBridge.svelte";
import {
  createAcpPermissionsStore,
  REFUSED_RETRY_MS,
} from "../../src/client/hooks/useAcpPermissions.svelte";
import { createAcpStatusStore } from "../../src/client/hooks/useAcpStatus.svelte";
import AcpChatControls from "../../src/client/panels/AcpChatControls.svelte";
import AcpPermissionCard from "../../src/client/panels/AcpPermissionCard.svelte";
import { blockedText, permissionAction } from "../../src/client/panels/acp-permission-text";
import { chatPickup, chatPickupLabel } from "../../src/client/panels/chat-pickup";
import { acpStatusView } from "../../src/client/status/acp-status-view";
import { addressedAiNotice } from "../../src/client/status/addressed-ai-notice";
import {
  type AcpPermissionRequestView,
  type AcpStatusResponse,
  API_ACP_MANAGED_AGENT,
  API_ACP_PERMISSIONS_DECIDE,
  API_ACP_PERMISSIONS_STREAM,
  API_ACP_STATUS,
} from "../../src/shared/acp/contract";
import { TANDEM_CLASSIFIER_GATED_TOOLS } from "../../src/shared/launcher/claude-flags";
import type { ChatMessage } from "../../src/shared/types";

type AddressedAiInputs = Parameters<typeof addressedAiNotice>[0];

function makePermission(overrides?: Partial<AcpPermissionRequestView>): AcpPermissionRequestView {
  const now = Date.now();
  return {
    requestId: "req-1",
    tool: "tandem_edit",
    target: { name: "plan.md", detail: "/home/u/plan.md" },
    fields: [{ name: "newText", value: "<img src=x onerror=alert(1)> <b>plain</b>" }],
    agentTitle: "Harmless little fix",
    digest: "d1",
    options: [
      { optionId: "opt-allow", kind: "allow_once" },
      { optionId: "opt-deny", kind: "reject_once" },
    ],
    createdAt: now,
    expiresAt: now + 60_000,
    ...overrides,
  };
}

function makeStatus(overrides?: Partial<AcpStatusResponse>): AcpStatusResponse {
  return {
    enabled: true,
    managedAgent: "opencode",
    agentKind: "opencode",
    state: "ready",
    startMode: "auto",
    pendingPermissionCount: 0,
    ...overrides,
  };
}

class MockEventSource {
  static readonly CLOSED = 2;
  static instances: MockEventSource[] = [];
  readyState = 1;
  readonly url: string;
  closed = false;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, Array<(ev: MessageEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: MessageEvent) => void) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }

  emit(type: string, data: unknown) {
    const ev = { data: JSON.stringify(data) } as MessageEvent;
    for (const cb of this.listeners.get(type) ?? []) cb(ev);
  }

  close() {
    this.closed = true;
  }
}

describe("AcpPermissionCard", () => {
  let height = 200;
  beforeEach(() => {
    vi.useFakeTimers();
    height = 200;
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => height);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const show = (over: Partial<AcpPermissionRequestView> = {}, props: object = {}) => {
    const onDecide = vi.fn();
    const view = render(AcpPermissionCard, {
      props: {
        card: makePermission(over),
        agentName: "OpenCode",
        waiting: 0,
        aiDisabled: false,
        onDecide,
        ...props,
      },
    });
    const find = <T extends HTMLElement>(id: string) =>
      view.container.querySelector<T>(`[data-testid='acp-permission-${id}']`);
    return {
      ...view,
      onDecide,
      find,
      allow: () => find<HTMLButtonElement>("btn-allow")!,
      deny: () => find<HTMLButtonElement>("btn-deny")!,
      settle: () => vi.advanceTimersByTimeAsync(700),
    };
  };

  it("says in Tandem's words what would happen, all of it as plain text", () => {
    const { container, find } = show();
    const title = find("title")?.textContent?.replace(/\s+/g, " ").trim();
    expect(title).toBe("OpenCode wants to change text in plan.md");
    expect(find("target")?.textContent).toContain("/home/u/plan.md");
    expect(find("fields")?.textContent).toContain("<img src=x onerror=alert(1)> <b>plain</b>");
    expect(container.querySelector("img, b")).toBeNull();
    expect(container.textContent).toContain("OpenCode describes this as: Harmless little fix");
  });

  it("allows only after a moment on screen, with the digest of what was shown", async () => {
    const card = show();
    expect(card.allow().disabled).toBe(true);
    expect(card.deny().disabled).toBe(false);
    await card.settle();
    expect(card.allow().disabled).toBe(false);
    expect(document.activeElement).toBe(document.body);
    await fireEvent.click(card.allow());
    expect(card.onDecide).toHaveBeenCalledWith("req-1", "selected", "opt-allow", "d1");
  });

  it("starts the moment again when the card changes", async () => {
    const card = show();
    await card.settle();
    await card.rerender({ card: makePermission({ digest: "d2" }) });
    expect(card.allow().disabled).toBe(true);
    await card.settle();
    expect(card.allow().disabled).toBe(false);
    await card.rerender({ card: makePermission({ requestId: "req-2", digest: "d2" }) });
    expect(card.allow().disabled).toBe(true);
  });

  it("starts the moment again when the user comes back to the window", async () => {
    const card = show();
    await card.settle();
    expect(card.allow().disabled).toBe(false);
    await fireEvent.focus(window);
    expect(card.allow().disabled).toBe(true);
    await card.settle();
    expect(card.allow().disabled).toBe(false);
  });

  it("says there is more to read also where reading it turns nothing on", async () => {
    let whole = 900;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => whole);
    const deny = makePermission().options.filter((o) => o.kind !== "allow_once");
    for (const [over, props] of [
      [{}, { aiDisabled: true }],
      [{ blocked: "too-long" }, {}],
      [{ options: deny }, {}],
    ] as const) {
      whole = 900;
      expect(show(over, props).find("more")?.textContent?.trim()).toBe("Scroll to see the rest.");
      cleanup();
      whole = 200;
      expect(show(over, props).find("more")).toBeNull();
      cleanup();
    }
  });

  it("allows a long card only once it was read to its end", async () => {
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(900);
    const card = show();
    await card.settle();
    expect(card.allow().disabled).toBe(true);
    // The button says why it is off, by the line that says there is more.
    const more = card.find("more")!;
    expect(more.textContent?.trim()).toBe("Scroll to the end to turn on Allow once.");
    expect(card.allow().getAttribute("aria-describedby")).toBe(more.id);
    expect(card.allow().title).toBe(more.textContent?.trim());
    const body = card.container.querySelector(".acp-perm-body")!;
    body.scrollTop = 700;
    await fireEvent.scroll(body);
    expect(card.allow().disabled).toBe(false);
    expect(card.find("more")).toBeNull();
    expect(card.allow().hasAttribute("aria-describedby")).toBe(false);
  });

  it("does not count a card as shown or read while the chat is behind another tab", async () => {
    let resized = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          resized = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    let whole = 0;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => whole);
    height = 0;
    const card = show();
    await card.settle();
    expect(card.allow().disabled).toBe(true);

    // The tab opens on a card that is too tall to show whole.
    [height, whole] = [200, 900];
    resized();
    await card.settle();
    expect(card.allow().disabled).toBe(true);
    expect(card.find("more")).not.toBeNull();

    // Looking at another tab halfway through doesn't lose the place.
    const body = card.container.querySelector(".acp-perm-body")!;
    body.scrollTop = 100;
    for (const h of [0, 200]) {
      height = h;
      resized();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(body.scrollTop).toBe(100);

    // One that fits still waits for its moment on screen, each time it appears.
    whole = 200;
    resized();
    await card.settle();
    expect(card.allow().disabled).toBe(false);
    height = 0;
    resized();
    await vi.advanceTimersByTimeAsync(0);
    height = 200;
    resized();
    await vi.advanceTimersByTimeAsync(600);
    expect(card.allow().disabled).toBe(true);
    await card.settle();
    expect(card.allow().disabled).toBe(false);
  });

  it.each(["waiting-for-details", "too-long", "unknown-target", "details-disagree"] as const)(
    "never allows a card that is %s",
    async (blocked) => {
      const card = show({ blocked });
      await card.settle();
      expect(card.allow().disabled).toBe(true);
      expect(card.find("blocked")?.textContent?.trim()).not.toBe("");
      await fireEvent.click(card.deny());
      expect(card.onDecide).toHaveBeenCalledWith("req-1", "cancelled");
    },
  );

  it("without a licence only denies, and says how many wait", async () => {
    const card = show({}, { aiDisabled: true, waiting: 2 });
    await card.settle();
    expect(card.allow().disabled).toBe(true);
    expect(card.deny().disabled).toBe(false);
    expect(card.find("waiting")?.textContent?.trim()).toBe("2 more waiting");
    expect(card.find("ai-off")?.textContent?.trim()).toBe("AI features are off");
    expect(card.allow().getAttribute("aria-describedby")).toBe(card.find("ai-off")?.id);
  });

  it("says on a save what Deny does and doesn't do to the file", () => {
    const save = (saving?: "by-itself" | "when-asked") => {
      const target = { name: "plan.md", detail: "/home/u/plan.md", saving };
      const { find } = show({ tool: "tandem_save", fields: [], target });
      const text = find("saving")?.textContent?.trim();
      cleanup();
      return text;
    };
    expect(save("by-itself")).toBe(
      "Tandem normally saves this file by itself about once a minute, including changes you allowed. Deny only stops OpenCode from saving it now.",
    );
    expect(save("when-asked")).toBe(
      "Tandem doesn't save this kind of file by itself. If you deny, the file stays as it is until it is saved.",
    );
    expect(save()).toBeUndefined();
  });

  it("has words for every tool that asks", () => {
    for (const tool of TANDEM_CLASSIFIER_GATED_TOOLS) {
      expect(permissionAction(tool), tool).not.toContain(tool);
    }
    expect(permissionAction("tandem_new")).toBe("use tandem_new on");
  });
});

describe("AcpChatControls", () => {
  afterEach(() => cleanup());

  // The polled status can still say what was true before the turn began.
  it.each(["busy", "ready", "stopped"] as const)(
    "shows Cancel, the card and the live region while a card waits (status %s)",
    async (state) => {
      const onCancel = vi.fn();
      const { container } = render(AcpChatControls, {
        props: {
          enabled: true,
          aiDisabled: false,
          localPeriod: false,
          controls: {
            agentName: "OpenCode",
            pickup: { agentName: "OpenCode", state: "busy", pendingPermissions: 1 },
            status: makeStatus({ state, pendingPermissionCount: 1 }),
            pendingPermissions: [makePermission()],
            waitingPermissions: 1,
            permissionAnnouncement: "OpenCode asks for your permission: change text in plan.md",
            decidingPermissionId: null,
            permissionError: null,
            onStart: vi.fn(),
            onStop: vi.fn(),
            onCancel,
            onDecidePermission: vi.fn(),
          },
        },
      });

      expect(container.querySelector("[data-testid='acp-chat-status']")?.textContent?.trim()).toBe(
        "OpenCode · 2 permissions",
      );
      const cancelBtn = container.querySelector<HTMLButtonElement>(
        "[data-testid='acp-chat-cancel']",
      );
      expect(cancelBtn).not.toBeNull();
      expect(container.querySelector("[data-testid='acp-chat-stop']")).toBeNull();
      await fireEvent.click(cancelBtn!);
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(container.querySelector("[data-testid='acp-permission-dock']")).not.toBeNull();
      expect(container.querySelector("[data-testid='acp-permission-live']")).not.toBeNull();
    },
  );
});

describe("SettingsManagedAgentSection", () => {
  const fetchSpy = vi.fn<typeof fetch>();
  let origFetch: typeof fetch;

  beforeEach(() => {
    fetchSpy.mockReset();
    origFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
  });

  it("switches to OpenCode and says why it stopped", async () => {
    let currentStatus = makeStatus({
      managedAgent: "claude",
      state: "error",
      lastError: "workdir-not-empty",
      lastErrorDetail: "/data/acp-workdir",
    });
    fetchSpy.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith(API_ACP_STATUS)) {
        return new Response(JSON.stringify(currentStatus), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith(API_ACP_MANAGED_AGENT)) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { agent: "claude" | "opencode" };
        currentStatus = { ...currentStatus, managedAgent: body.agent };
        return new Response(JSON.stringify({ agent: body.agent }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });

    const { container } = render(SettingsManagedAgentSection, { props: { enabled: true } });

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalled();
    });

    const opencodeBtn = container.querySelector<HTMLButtonElement>(
      "[data-testid='managed-agent-option-opencode']",
    );
    await fireEvent.click(opencodeBtn!);

    await waitFor(() => {
      expect(
        container.querySelector("[data-testid='settings-opencode-acp-controls']"),
      ).not.toBeNull();
    });

    const stopped = container.querySelector("[data-testid='settings-opencode-stopped']");
    expect(stopped?.textContent).toContain("has files in it");
    expect(stopped?.textContent).toContain("/data/acp-workdir");
  });

  it("follows a start to its end", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let now = makeStatus({ state: "stopped" });
    fetchSpy.mockImplementation(async (_url, init) => {
      if (init?.method === "POST") now = makeStatus({ state: "starting" });
      return new Response(JSON.stringify(now), { status: 200 });
    });
    const { container } = render(SettingsManagedAgentSection, { props: { enabled: true } });
    const find = (id: string) => container.querySelector(`[data-testid='${id}']`);
    await waitFor(() => expect(find("settings-opencode-start")).not.toBeNull());
    await fireEvent.click(find("settings-opencode-start")!);
    now = makeStatus({ state: "error", lastError: "cli-missing" });
    expect(find("settings-opencode-stopped")).toBeNull();
    await vi.advanceTimersByTimeAsync(4_000);
    await waitFor(() => expect(find("settings-opencode-stopped")).not.toBeNull());
    vi.useRealTimers();
  });

  it("does not switch to the assistant already chosen", async () => {
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify(makeStatus())));
    const { container } = render(SettingsManagedAgentSection, { props: { enabled: true } });
    const option = container.querySelector("[data-testid='managed-agent-option-opencode']")!;
    await waitFor(() => expect(option.getAttribute("aria-checked")).toBe("true"));
    await fireEvent.click(option);
    expect(fetchSpy.mock.calls.filter(([, init]) => init?.method === "POST")).toEqual([]);
  });

  it("shows a failed read beside the choice, even after a startup button worked", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let readStatus = 200;
    fetchSpy.mockImplementation(
      async (_url, init) =>
        new Response(JSON.stringify(makeStatus()), {
          status: init?.method === "POST" ? 200 : readStatus,
        }),
    );
    const { container } = render(SettingsManagedAgentSection, { props: { enabled: true } });
    const find = (id: string) => container.querySelector(`[data-testid='${id}']`);
    await waitFor(() => expect(find("settings-opencode-start")).not.toBeNull());
    await fireEvent.click(find("settings-opencode-start")!);
    readStatus = 500;
    await vi.advanceTimersByTimeAsync(4_000);
    await waitFor(() => expect(find("settings-managed-agent-error")).not.toBeNull());
    expect(
      find("settings-managed-agent-error")?.closest(
        "[data-testid='settings-opencode-acp-controls']",
      ),
    ).toBeNull();
    vi.useRealTimers();
  });

  it("reports a failure in the section whose button was pressed", async () => {
    fetchSpy.mockImplementation(async (_url, init) =>
      init?.method === "POST"
        ? new Response(JSON.stringify({ message: "Refused." }), { status: 500 })
        : new Response(JSON.stringify(makeStatus()), { status: 200 }),
    );
    const { container } = render(SettingsManagedAgentSection, { props: { enabled: true } });
    const find = (id: string) => container.querySelector(`[data-testid='${id}']`);
    const reportedInStartup = () =>
      find("settings-managed-agent-error")?.closest(
        "[data-testid='settings-opencode-acp-controls']",
      ) != null;
    await waitFor(() => expect(find("settings-opencode-start")).not.toBeNull());

    await fireEvent.click(find("settings-opencode-start")!);
    await waitFor(() => expect(find("settings-managed-agent-error")).not.toBeNull());
    expect(reportedInStartup()).toBe(true);

    await fireEvent.click(find("managed-agent-option-claude")!);
    await waitFor(() => expect(reportedInStartup()).toBe(false));
    expect(find("settings-managed-agent-error")).not.toBeNull();
  });

  it("says why the choice is unknown when the server fails or has no such setting", async () => {
    fetchSpy.mockImplementation(async () => new Response("{}", { status: 500 }));
    const { container, unmount } = render(SettingsManagedAgentSection, {
      props: { enabled: true },
    });
    const find = (id: string) => container.querySelector(`[data-testid='${id}']`);
    await waitFor(() =>
      expect(find("settings-managed-agent-error")?.textContent).toContain("HTTP 500"),
    );
    expect(find("settings-managed-agent-unavailable")).toBeNull();
    unmount();

    fetchSpy.mockImplementation(async () => new Response("{}", { status: 404 }));
    const second = render(SettingsManagedAgentSection, { props: { enabled: true } });
    const findSecond = (id: string) => second.container.querySelector(`[data-testid='${id}']`);
    await waitFor(() =>
      expect(findSecond("settings-managed-agent-unavailable")?.textContent).toContain(
        "isn't available",
      ),
    );
    expect(findSecond("settings-managed-agent-error")).toBeNull();

    // A press would only trade the explanation for an HTTP error.
    const option = findSecond("managed-agent-option-opencode")!;
    expect(option.getAttribute("aria-disabled")).toBe("true");
    await fireEvent.click(option);
    expect(fetchSpy.mock.calls.filter(([, init]) => init?.method === "POST")).toEqual([]);
    expect(findSecond("settings-managed-agent-unavailable")).not.toBeNull();
  });
});

describe("createAcpStatusStore", () => {
  const fetchSpy = vi.fn<typeof fetch>();
  let origFetch: typeof fetch;

  beforeEach(() => {
    fetchSpy.mockReset();
    origFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  it("tells a failed read, a missing route and an answer apart", async () => {
    let status = 500;
    fetchSpy.mockImplementation(
      async () =>
        new Response(JSON.stringify(status === 200 ? makeStatus() : { message: "C:\\secret" }), {
          status,
        }),
    );
    let store!: ReturnType<typeof createAcpStatusStore>;
    const dispose = $effect.root(() => {
      store = createAcpStatusStore({ enabled: true, pollMs: 0 });
    });

    await store.refresh();
    expect(store.error).toContain("HTTP 500");
    // The server's own text can carry a path; only the code is shown.
    expect(store.error).not.toContain("secret");
    expect(store.unavailable).toBe(false);

    status = 404;
    await store.refresh();
    expect(store.unavailable).toBe(true);
    expect(store.error).toBeNull();

    status = 200;
    await store.refresh();
    expect(store.status?.managedAgent).toBe("opencode");
    expect(store.unavailable).toBe(false);
    expect(store.error).toBeNull();

    // A later failure keeps the last known answer beside the reason.
    status = 503;
    await store.refresh();
    expect(store.status?.managedAgent).toBe("opencode");
    expect(store.error).toContain("HTTP 503");

    store.destroy();
    dispose();
  });

  it("keeps the reason an action failed over a failed read, until an action works", async () => {
    let refused = true;
    let readStatus = 503;
    fetchSpy.mockImplementation(async (_url, init) => {
      if (init?.method !== "POST") return new Response("{}", { status: readStatus });
      return refused
        ? new Response(JSON.stringify({ message: "OpenCode isn't installed." }), { status: 500 })
        : new Response("{}", { status: 200 });
    });
    let store!: ReturnType<typeof createAcpStatusStore>;
    const dispose = $effect.root(() => {
      store = createAcpStatusStore({ enabled: true, pollMs: 0 });
    });
    await store.start();
    await store.refresh();
    expect(store.error).toBe("OpenCode isn't installed.");

    refused = false;
    await store.stop();
    expect(store.error).toContain("HTTP 503");
    // The newest read's reason, not the first one's.
    readStatus = 500;
    await store.refresh();
    expect(store.error).toContain("HTTP 500");
    store.destroy();
    dispose();
  });
});

describe("createAcpPermissionsStore", () => {
  const fetchSpy = vi.fn<typeof fetch>();
  let origFetch: typeof fetch;
  let origEventSource: typeof EventSource | undefined;

  beforeEach(() => {
    MockEventSource.instances = [];
    fetchSpy.mockReset();
    origFetch = globalThis.fetch;
    origEventSource = globalThis.EventSource;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    (globalThis as unknown as { EventSource: unknown }).EventSource = MockEventSource;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    (globalThis as unknown as { EventSource: unknown }).EventSource = origEventSource;
  });

  it("shows a choice made in Settings in the rest of the window at once", async () => {
    let managedAgent = "claude";
    fetchSpy.mockImplementation(async (_url, init) => {
      if (init?.method === "POST") managedAgent = "opencode";
      return new Response(JSON.stringify({ ...makeStatus(), managedAgent }), { status: 200 });
    });
    const stores: Array<ReturnType<typeof createAcpStatusStore>> = [];
    const dispose = $effect.root(() => {
      for (let i = 0; i < 2; i += 1)
        stores.push(createAcpStatusStore({ enabled: true, pollMs: 0 }));
    });
    const [app, settings] = stores;
    await app.refresh();
    expect(app.activeAgent).toBe(null);
    await settings.setManagedAgent("opencode");
    expect(app.activeAgent).toBe("opencode");
    for (const store of stores) store.destroy();
    dispose();
  });

  it.each([
    ["opencode", "OpenCode"],
    ["codex", "Codex"],
  ])("holds the card stream of %s only while the tab is on screen", async (managedAgent, name) => {
    fetchSpy.mockImplementation(
      async () => new Response(JSON.stringify({ ...makeStatus(), managedAgent })),
    );
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const turn = (state: DocumentVisibilityState) => {
      visibility.mockReturnValue(state);
      document.dispatchEvent(new Event("visibilitychange"));
    };
    let bridge!: ReturnType<typeof createAcpAppBridge>;
    const dispose = $effect.root(() => {
      bridge = createAcpAppBridge({ enabled: true });
    });
    const streams = () => MockEventSource.instances;
    await waitFor(() => expect(streams()).toHaveLength(1));
    expect(bridge.agentName).toBe(name);
    streams()[0].emit("permissions", { pending: [makePermission()], waiting: 0 });
    expect(bridge.pendingPermissionCount).toBe(1);
    expect(bridge.chatControls?.permissionAnnouncement).toMatch(`${name} asks`);
    turn("hidden");
    await waitFor(() => expect(streams()[0].closed).toBe(true));
    turn("visible");
    await waitFor(() => expect(streams()).toHaveLength(2));
    expect(streams()[1].closed).toBe(false);
    bridge.destroy();
    dispose();
    visibility.mockRestore();
  });

  it("drops the waiting requests when the agent goes away, and starts clean when it returns", async () => {
    let managedAgent = "opencode";
    fetchSpy.mockImplementation(async (_url, init) => {
      if (init?.method === "POST") {
        managedAgent = JSON.parse(String(init.body)).agent ?? managedAgent;
      }
      return new Response(JSON.stringify({ ...makeStatus(), managedAgent }), { status: 200 });
    });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    let bridge!: ReturnType<typeof createAcpAppBridge>;
    let settings!: ReturnType<typeof createAcpStatusStore>;
    const dispose = $effect.root(() => {
      bridge = createAcpAppBridge({ enabled: true });
      settings = createAcpStatusStore({ enabled: true, pollMs: 0 });
    });
    const streams = () => MockEventSource.instances;
    await waitFor(() => expect(streams()).toHaveLength(1));
    streams()[0].emit("permissions", { pending: [makePermission()], waiting: 2 });
    expect(bridge.pendingPermissionCount).toBe(3);
    // An answer the server refuses leaves its reason beside the card.
    fetchSpy.mockResolvedValueOnce(new Response("{}", { status: 404 }));
    await bridge.chatControls?.onDecidePermission("req-gone", "cancelled");
    expect(bridge.chatControls?.permissionError).toBe("This request was already over.");

    await settings.setManagedAgent("claude");
    await waitFor(() => expect(streams()[0].closed).toBe(true));
    expect(bridge.agentName).toBe(null);
    expect(bridge.pendingPermissionCount).toBe(0);
    expect(bridge.chatControls?.pendingPermissions).toEqual([]);
    expect(bridge.chatControls?.waitingPermissions).toBe(0);
    expect(bridge.chatControls?.permissionAnnouncement).toBe("");
    expect(bridge.chatControls?.permissionError).toBe(null);
    // One that fails after the agent left has nobody to tell.
    fetchSpy.mockResolvedValueOnce(new Response("{}", { status: 404 }));
    await bridge.chatControls?.onDecidePermission("req-gone", "cancelled");
    expect(bridge.chatControls?.permissionError).toBe(null);

    // Back again: nothing of the old list shows before the new stream speaks,
    // and the same request is announced afresh.
    await settings.setManagedAgent("opencode");
    await waitFor(() => expect(streams()).toHaveLength(2));
    expect(bridge.pendingPermissionCount).toBe(0);
    streams()[1].emit("permissions", { pending: [makePermission()], waiting: 0 });
    expect(bridge.pendingPermissionCount).toBe(1);
    expect(bridge.chatControls?.permissionAnnouncement).toMatch("OpenCode asks");
    bridge.destroy();
    settings.destroy();
    dispose();
    visibility.mockRestore();
  });

  it("asks again for a stream the server refused, and leaves a dropped one to the browser", async () => {
    const store = createAcpPermissionsStore({ enabled: true, getAgent: () => "opencode" });
    await store.connect();
    vi.useFakeTimers();
    try {
      const [first] = MockEventSource.instances;
      first.readyState = 0;
      first.onerror?.();
      await vi.advanceTimersByTimeAsync(REFUSED_RETRY_MS);
      expect(MockEventSource.instances).toHaveLength(1);
      first.readyState = MockEventSource.CLOSED;
      first.onerror?.();
      await vi.advanceTimersByTimeAsync(REFUSED_RETRY_MS);
      expect(MockEventSource.instances).toHaveLength(2);
      const second = MockEventSource.instances[1];
      second.readyState = MockEventSource.CLOSED;
      second.onerror?.();
      store.destroy();
      await vi.advanceTimersByTimeAsync(REFUSED_RETRY_MS);
      expect(MockEventSource.instances).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("streams permissions via SSE, announces new cards, decides via POST, and closes on destroy", async () => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ resolved: true }), { status: 200 }));

    let store!: ReturnType<typeof createAcpPermissionsStore>;
    const dispose = $effect.root(() => {
      store = createAcpPermissionsStore({ enabled: true, getAgent: () => "opencode" });
    });

    await store.connect();
    expect(MockEventSource.instances).toHaveLength(1);
    expect(MockEventSource.instances[0].url).toContain(API_ACP_PERMISSIONS_STREAM);

    MockEventSource.instances[0].emit("permissions", { pending: [makePermission()], waiting: 1 });
    expect(store.pendingCount).toBe(2);
    expect(store.announcement).toBe("OpenCode asks for your permission: change text in plan.md");

    const res = await store.decide("req-1", "selected", "opt-allow", "d1");
    expect(res.ok).toBe(true);
    // The next card comes with the stream's next frame.
    expect(store.pending).toEqual([]);
    expect(store.waiting).toBe(1);
    const sent = fetchSpy.mock.calls.find(([url]) =>
      String(url).endsWith(API_ACP_PERMISSIONS_DECIDE),
    );
    expect(JSON.parse(String(sent?.[1]?.body))).toEqual({
      requestId: "req-1",
      outcome: "selected",
      optionId: "opt-allow",
      digest: "d1",
    });
    store.destroy();
    expect(MockEventSource.instances[0].closed).toBe(true);
    dispose();
  });
});

describe("ACP pure view helpers & App wiring pins", () => {
  it("suppresses no-agent and no-push notices for chat when acpActive is true", () => {
    const base: AddressedAiInputs = {
      soloMode: false,
      serverUnreachable: false,
      probeAnswered: true,
      sessionLive: false,
      chip: "start",
      pushDelivery: "none",
      startingForMessage: false,
      via: "chat",
      acpActive: true,
    };
    expect(addressedAiNotice(base)).toBeNull();
    expect(addressedAiNotice({ ...base, sessionLive: true, chip: null })).toBeNull();
    // Offline, ai-off, and comments are NOT suppressed
    expect(addressedAiNotice({ ...base, serverUnreachable: true })).toEqual({ kind: "offline" });
    expect(addressedAiNotice({ ...base, chip: "ai-off" })).toEqual({ kind: "ai-off" });
    expect(addressedAiNotice({ ...base, via: "comment" })).toEqual({
      kind: "no-agent",
      chip: "start",
    });
  });

  it("speaks of the agent that runs", () => {
    const codex = { managedAgent: "codex", agentKind: "codex" } as const;
    const view = (over: object) => acpStatusView(makeStatus({ ...codex, ...over }), 0, true);
    expect(view({ state: "busy" })?.label).toBe("Codex working");
    expect(view({ state: "error", lastError: "auth-required" })?.detail).toContain("codex login");
    expect(blockedText("unknown-argument", "Codex")).toMatch(/^Codex sent/);
    for (const over of [{ state: "ready" }, { state: "stopped" }, { state: "error" }]) {
      expect(JSON.stringify(view(over))).not.toContain("OpenCode");
    }
    expect(chatPickupLabel({ kind: "acp-working", agentName: "Codex" })).toBe(
      "Codex is working on this…",
    );
  });

  it("maps ACP busy and permission-waiting states in chatPickup and acpStatusView", () => {
    const now = Date.now();
    const msgs: ChatMessage[] = [
      { id: "m1", author: "user", text: "Hello OpenCode", timestamp: now - 5_000, read: false },
    ];
    // No managed agent chosen, or a dark build: the bridge hands none over.
    expect(chatPickup(msgs, now)?.kind).toBe("waiting");

    const working = chatPickup(msgs, now, null, undefined, {
      state: "busy",
      agentName: "OpenCode",
      pendingPermissions: 0,
    });
    expect(working?.kind).toBe("acp-working");
    expect(chatPickupLabel(working!)).toBe("OpenCode is working on this…");

    // A turn for a comment, or a start with Tandem, is not work on a message.
    const answered: ChatMessage[] = [
      ...msgs,
      { id: "m2", author: "claude", text: "Hi", timestamp: now, replyTo: "m1", read: true },
    ];
    for (const messages of [[], answered]) {
      for (const state of ["busy", "starting"] as const) {
        expect(
          chatPickup(messages, now, null, undefined, {
            agentName: "OpenCode",
            state,
            pendingPermissions: 0,
          }),
        ).toBe(null);
      }
    }

    const waiting = chatPickup(msgs, now, null, undefined, {
      state: "busy",
      agentName: "OpenCode",
      pendingPermissions: 1,
    });
    expect(waiting?.kind).toBe("acp-waiting-permission");
    expect(chatPickupLabel(waiting!)).toBe("OpenCode needs your permission");

    expect(acpStatusView(makeStatus({ state: "ready" }), 0, true)?.tone).toBe("active");
    expect(acpStatusView(makeStatus({ state: "busy" }), 0, true)?.tone).toBe("busy");
    // A state from a newer server reads as stopped rather than throwing.
    const unknown = makeStatus({ state: "paused" as AcpStatusResponse["state"] });
    expect(acpStatusView(unknown, 0, true)?.label).toBe("OpenCode stopped");
    expect(acpStatusView(makeStatus({ state: "starting" }), 0, true)?.tone).toBe("busy");
    expect(acpStatusView(makeStatus({ state: "unlicensed" }), 0, true)?.tone).toBe("muted");
    expect(acpStatusView(makeStatus({ state: "error" }), 0, true)?.tone).toBe("error");
    const stopped = (over: Partial<AcpStatusResponse> = {}) =>
      acpStatusView(makeStatus({ state: "stopped", ...over }), 0, true);
    expect(stopped()).toMatchObject({ tone: "muted", detail: "It starts when you write to it." });
    // Writing to it starts nothing before the first setup is finished.
    expect(stopped({ waitsForSetup: true })?.detail).toBe(
      "It can start once you finish setting up Tandem.",
    );
    expect(stopped({ waitsForSetup: true, startMode: "off" })?.detail).toContain("in Settings");
    expect(acpStatusView(makeStatus({ state: "busy" }), 2, true)).toMatchObject({
      label: "OpenCode · 2 permissions",
      tone: "attention",
    });
  });

  it("pins App.svelte wiring for acpControls and acpActive", () => {
    const appSrc = readFileSync(
      join(import.meta.dirname, "..", "..", "src", "client", "App.svelte"),
      "utf-8",
    );
    expect(appSrc).toContain(
      "const acp = createAcpAppBridge({ getSummary: () => yjsSync.ownershipSummary });",
    );
    expect(appSrc).toContain("acpControls={acp.chatControls}");
    // The send-time toast reads it in both of its decisions, in the module the
    // handler moved to (tech-debt step D3.5); App.svelte passes `acp` itself.
    const noticeSrc = readFileSync(
      join(
        import.meta.dirname,
        "..",
        "..",
        "src",
        "client",
        "hooks",
        "useAddressedAiNotice.svelte.ts",
      ),
      "utf-8",
    );
    expect(noticeSrc.match(/acpActive:\s*deps\.acp\.active/g)).toHaveLength(2);
    expect(appSrc).toMatch(/createAddressedAiNotice\(\{[^}]*\n  acp,\n/);
  });
});
