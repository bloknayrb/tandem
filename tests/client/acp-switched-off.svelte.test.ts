// @vitest-environment happy-dom

/**
 * The off state of `ACP_ENABLED` (ADR-060). The flag has been on since 1.2;
 * these hold what turning it off again has to mean, so that it stays a switch:
 * - `createAcpStatusStore`, `createAcpPermissionsStore`, and `createAcpAppBridge`
 *   make ZERO `fetch` calls, open ZERO `EventSource`s, and start ZERO pollers.
 * - `AcpChatControls`, `SettingsManagedAgentSection`, and `acpStatusView`
 *   render nothing and perform zero network activity.
 * - `SettingsClaudeCodeTab.svelte` mounts the section behind the flag.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsManagedAgentSection from "../../src/client/components/settings-tabs/SettingsManagedAgentSection.svelte";
import { createAcpAppBridge } from "../../src/client/hooks/useAcpAppBridge.svelte";
import { createAcpPermissionsStore } from "../../src/client/hooks/useAcpPermissions.svelte";
import { createAcpStatusStore } from "../../src/client/hooks/useAcpStatus.svelte";
import AcpChatControls from "../../src/client/panels/AcpChatControls.svelte";
import { acpStatusView } from "../../src/client/status/acp-status-view";
import type { AcpStatusResponse } from "../../src/shared/acp/contract";

const SAMPLE_STATUS: AcpStatusResponse = {
  enabled: true,
  managedAgent: "opencode",
  agentKind: "opencode",
  state: "ready",
  startMode: "auto",
  pendingPermissionCount: 0,
};

describe("the managed agent switched off (ADR-060)", () => {
  const fetchSpy = vi.fn<typeof fetch>();
  const eventSourceCtor = vi.fn();
  let origFetch: typeof fetch;
  let origEventSource: typeof EventSource | undefined;

  beforeEach(() => {
    fetchSpy.mockReset();
    eventSourceCtor.mockReset();
    origFetch = globalThis.fetch;
    origEventSource = globalThis.EventSource;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    (globalThis as unknown as { EventSource: unknown }).EventSource = class {
      constructor(url: string) {
        eventSourceCtor(url);
      }
      close() {}
      addEventListener() {}
    };
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
    (globalThis as unknown as { EventSource: unknown }).EventSource = origEventSource;
  });

  it("keeps status, permissions, and app bridge stores completely inert", async () => {
    const dispose = $effect.root(() => {
      const statusStore = createAcpStatusStore({ enabled: false });
      const permStore = createAcpPermissionsStore({ enabled: false, getAgent: () => null });
      const bridge = createAcpAppBridge({ enabled: false });

      expect(statusStore.status).toBeNull();
      expect(statusStore.activeAgent).toBe(null);
      expect(permStore.pending).toEqual([]);
      expect(permStore.pendingCount).toBe(0);
      expect(bridge.active).toBe(false);
      expect(bridge.pendingPermissionCount).toBe(0);
      expect(bridge.chatControls).toBeNull();

      void statusStore.refresh();
      void permStore.connect();

      statusStore.destroy();
      permStore.destroy();
      bridge.destroy();
    });
    dispose();

    await Promise.resolve();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(eventSourceCtor).not.toHaveBeenCalled();
  });

  it("renders zero ACP DOM nodes in AcpChatControls and SettingsManagedAgentSection", async () => {
    const chat = render(AcpChatControls, {
      props: {
        controls: {
          agentName: "OpenCode",
          pickup: { agentName: "OpenCode", state: "ready", pendingPermissions: 0 },
          status: SAMPLE_STATUS,
          pendingPermissions: [],
          waitingPermissions: 0,
          permissionAnnouncement: "",
          decidingPermissionId: null,
          permissionError: null,
          onStart: () => {},
          onStop: () => {},
          onCancel: () => {},
          onDecidePermission: () => {},
        },
        aiDisabled: false,
        localPeriod: false,
        enabled: false,
      },
    });
    expect(chat.container.querySelector("[data-testid^='acp-']")).toBeNull();

    const settings = render(SettingsManagedAgentSection, { props: { enabled: false } });
    expect(
      settings.container.querySelector("[data-testid='settings-managed-agent-section']"),
    ).toBeNull();

    expect(acpStatusView(SAMPLE_STATUS, 1, false)).toBeNull();
    await Promise.resolve();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(eventSourceCtor).not.toHaveBeenCalled();
  });

  it("gates SettingsManagedAgentSection mount behind ACP_ENABLED in SettingsClaudeCodeTab", () => {
    const src = readFileSync(
      join(
        import.meta.dirname,
        "..",
        "..",
        "src",
        "client",
        "components",
        "settings-tabs",
        "SettingsClaudeCodeTab.svelte",
      ),
      "utf-8",
    );
    expect(src).toMatch(/\{#if ACP_ENABLED\}\s*<SettingsManagedAgentSection\s*\/>\s*\{\/if\}/);
  });
});
