// @vitest-environment happy-dom

/**
 * Client UI & store tests for OpenCode ACP v1 (ADR-060):
 * - AcpPermissionCard: fixed labels (no agent option.name spoofing), plain-text
 *   rendering of command previews / diffs, aiDisabled disables Allow once while
 *   keeping Deny clickable, empty-options cancel fallback.
 * - AcpChatControls: status bar, Start/Stop/Cancel controls, SR live region.
 * - SettingsManagedAgentSection: Claude <-> OpenCode switch + working directory save.
 * - createAcpPermissionsStore: SSE permissions frame -> announcement -> decide POST.
 * - addressedAiNotice + chatPickup + acpStatusView + App.svelte wiring pins.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsManagedAgentSection from "../../src/client/components/settings-tabs/SettingsManagedAgentSection.svelte";
import { createAcpPermissionsStore } from "../../src/client/hooks/useAcpPermissions.svelte";
import AcpChatControls from "../../src/client/panels/AcpChatControls.svelte";
import AcpPermissionCard from "../../src/client/panels/AcpPermissionCard.svelte";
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
  API_ACP_WORKING_DIRECTORY,
} from "../../src/shared/acp/contract";
import type { ChatMessage } from "../../src/shared/types";

type AddressedAiInputs = Parameters<typeof addressedAiNotice>[0];

function makePermission(overrides?: Partial<AcpPermissionRequestView>): AcpPermissionRequestView {
  const now = Date.now();
  return {
    requestId: "req-1",
    toolCallId: "tc-1",
    title: "Run shell command",
    toolKind: "execute",
    commandPreview: "echo '<img src=x onerror=alert(1)>'",
    locations: ["src/index.ts"],
    diffs: [{ path: "src/index.ts", newText: "<b>plain</b>" }],
    options: [
      { optionId: "opt-allow", kind: "allow_once" },
      { optionId: "opt-deny", kind: "reject_once" },
      { optionId: "opt-always-deny", kind: "reject_always" },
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
    workingDirectory: "/workspace",
    pendingPermissionCount: 0,
    sessionId: "sess-1",
    ...overrides,
  };
}

class MockEventSource {
  static instances: MockEventSource[] = [];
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
  afterEach(() => cleanup());

  it("renders fixed Tandem labels, escapes command/diff HTML, and dispatches selected option", async () => {
    const onDecide = vi.fn();
    const req = makePermission();
    const { container } = render(AcpPermissionCard, {
      props: { pending: [req], aiDisabled: false, onDecide },
    });

    const allowBtn = container.querySelector<HTMLButtonElement>(
      "[data-testid='acp-permission-btn-allow_once']",
    );
    const denyBtn = container.querySelector<HTMLButtonElement>(
      "[data-testid='acp-permission-btn-reject_once']",
    );
    const alwaysDenyBtn = container.querySelector<HTMLButtonElement>(
      "[data-testid='acp-permission-btn-reject_always']",
    );

    expect(allowBtn?.textContent?.trim()).toBe("Allow once");
    expect(denyBtn?.textContent?.trim()).toBe("Deny");
    expect(alwaysDenyBtn?.textContent?.trim()).toBe("Always deny");
    // No allow_always button (ADR-060 D6)
    expect(container.querySelector("[data-testid='acp-permission-btn-allow_always']")).toBeNull();

    // Command preview & diff stay plain text (no injected <img> or <b> DOM nodes)
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(
      container.querySelector("[data-testid='acp-permission-command']")?.textContent,
    ).toContain("<img src=x onerror=alert(1)>");

    await fireEvent.click(allowBtn!);
    expect(onDecide).toHaveBeenCalledWith("req-1", "selected", "opt-allow");
  });

  it("disables Allow once when aiDisabled is true while keeping Deny enabled", async () => {
    const onDecide = vi.fn();
    const { container } = render(AcpPermissionCard, {
      props: { pending: [makePermission()], aiDisabled: true, onDecide },
    });

    const allowBtn = container.querySelector<HTMLButtonElement>(
      "[data-testid='acp-permission-btn-allow_once']",
    );
    const denyBtn = container.querySelector<HTMLButtonElement>(
      "[data-testid='acp-permission-btn-reject_once']",
    );

    expect(allowBtn?.disabled).toBe(true);
    expect(denyBtn?.disabled).toBe(false);
    await fireEvent.click(denyBtn!);
    expect(onDecide).toHaveBeenCalledWith("req-1", "selected", "opt-deny");
  });

  it("renders a Deny cancel fallback when options are empty", async () => {
    const onDecide = vi.fn();
    const { container } = render(AcpPermissionCard, {
      props: { pending: [makePermission({ options: [] })], aiDisabled: false, onDecide },
    });

    const cancelBtn = container.querySelector<HTMLButtonElement>(
      "[data-testid='acp-permission-cancel']",
    );
    expect(cancelBtn?.textContent?.trim()).toBe("Deny");
    await fireEvent.click(cancelBtn!);
    expect(onDecide).toHaveBeenCalledWith("req-1", "cancelled");
  });
});

describe("AcpChatControls", () => {
  afterEach(() => cleanup());

  it("renders OpenCode status bar, Cancel while busy, permission card, and live region", async () => {
    const onCancel = vi.fn();
    const { container } = render(AcpChatControls, {
      props: {
        enabled: true,
        aiDisabled: false,
        controls: {
          active: true,
          pickup: { active: true, state: "busy", pendingPermissions: 1 },
          status: makeStatus({ state: "busy", pendingPermissionCount: 1 }),
          pendingPermissions: [makePermission()],
          permissionAnnouncement: "OpenCode permission requested: Run shell command",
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
      "OpenCode · 1 permission",
    );
    const cancelBtn = container.querySelector<HTMLButtonElement>("[data-testid='acp-chat-cancel']");
    expect(cancelBtn).not.toBeNull();
    await fireEvent.click(cancelBtn!);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-testid='acp-permission-dock']")).not.toBeNull();
    expect(container.querySelector("[data-testid='acp-permission-live']")).not.toBeNull();
  });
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

  it("switches managed agent to OpenCode and saves working directory", async () => {
    let currentStatus = makeStatus({ managedAgent: "claude" });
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
      if (url.endsWith(API_ACP_WORKING_DIRECTORY)) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { workingDirectory: string | null };
        currentStatus = { ...currentStatus, workingDirectory: body.workingDirectory ?? undefined };
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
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

    const cwdInput = container.querySelector<HTMLInputElement>(
      "[data-testid='settings-opencode-cwd-input']",
    );
    await fireEvent.input(cwdInput!, { target: { value: "/tmp/project" } });
    const saveBtn = container.querySelector<HTMLButtonElement>(
      "[data-testid='settings-opencode-cwd-save']",
    );
    await fireEvent.click(saveBtn!);

    await waitFor(() => {
      expect(
        fetchSpy.mock.calls.some(([url]) => String(url).endsWith(API_ACP_WORKING_DIRECTORY)),
      ).toBe(true);
    });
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

  it("streams permissions via SSE, announces new cards, decides via POST, and closes on destroy", async () => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ resolved: true }), { status: 200 }));

    let store!: ReturnType<typeof createAcpPermissionsStore>;
    const dispose = $effect.root(() => {
      store = createAcpPermissionsStore({ enabled: true });
    });

    await store.connect();
    expect(MockEventSource.instances).toHaveLength(1);
    expect(MockEventSource.instances[0].url).toContain(API_ACP_PERMISSIONS_STREAM);

    MockEventSource.instances[0].emit("permissions", { pending: [makePermission()] });
    expect(store.pendingCount).toBe(1);
    expect(store.announcement).toBe("OpenCode permission requested: Run shell command");

    const res = await store.decide("req-1", "selected", "opt-allow");
    expect(res.ok).toBe(true);
    expect(store.pendingCount).toBe(0);
    expect(
      fetchSpy.mock.calls.some(([url]) => String(url).endsWith(API_ACP_PERMISSIONS_DECIDE)),
    ).toBe(true);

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

  it("maps ACP busy and permission-waiting states in chatPickup and acpStatusView", () => {
    const now = Date.now();
    const msgs: ChatMessage[] = [
      { id: "m1", author: "user", text: "Hello OpenCode", timestamp: now - 5_000, read: false },
    ];
    // Dark build (ACP_ENABLED === false) ignores ACP pickup unless explicitly enabled
    expect(
      chatPickup(msgs, now, null, undefined, {
        active: true,
        state: "busy",
        pendingPermissions: 0,
      })?.kind,
    ).toBe("waiting");

    const working = chatPickup(msgs, now, null, undefined, {
      enabled: true,
      active: true,
      state: "busy",
      pendingPermissions: 0,
    });
    expect(working?.kind).toBe("acp-working");
    expect(chatPickupLabel(working!)).toBe("OpenCode is working on this…");

    const waiting = chatPickup(msgs, now, null, undefined, {
      enabled: true,
      active: true,
      state: "busy",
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
    expect(acpStatusView(makeStatus({ state: "stopped" }), 0, true)?.tone).toBe("muted");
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
    expect(appSrc).toContain("const acp = createAcpAppBridge();");
    expect(appSrc).toContain("acpControls={acp.chatControls}");
    expect(appSrc.match(/acpActive:\s*acp\.active/g)).toHaveLength(2);
  });
});
