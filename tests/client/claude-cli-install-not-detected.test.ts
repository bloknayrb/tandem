// @vitest-environment happy-dom

/**
 * SF-2: a successful install POST that still reports `NOT_INSTALLED` must
 * surface an install-error banner, not silently re-render the identical CTA.
 *
 * This exercises the REAL `useClaudeCliStatus` hook (un-mocked) through the
 * modal — the branch lives inside `install()`, and the hook's `onDestroy` +
 * `$effect` need a component context, so we mount rather than `$effect.root`.
 * The sibling `integration-wizard-install.test.ts` stubs the hook to test the
 * presence→UI mapping; this file complements it by driving the hook's logic.
 */

import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

// Keep the wizard + cowork hooks stubbed (no real /api round-trips), but use
// the REAL useClaudeCliStatus so install()'s SF-2 branch actually runs.
vi.mock(import("../../src/client/hooks/useIntegrationWizard.svelte"), () => ({
  createIntegrationWizard: () => ({
    step: "connect" as const,
    detecting: false,
    existing: [],
    picked: [],
    applyResults: [],
    tandemClaude: null,
    errorMessage: null,
    channelRegistered: null,
    keychainUnavailable: false,
    begin: vi.fn(async () => {}),
    save: vi.fn(async () => {}),
    reset: vi.fn(),
    setPicked: vi.fn(),
    submitSecret: vi.fn(async () => {}),
    cleanupUnsavedSecrets: vi.fn(async () => {}),
    hasSetupToKeep: false,
    startedWithSetup: false,
    keepError: null,
    keepSetup: vi.fn(async () => true),
    pickedForInstall: vi.fn(() => null),
    refreshDetected: vi.fn(async () => []),
  }),
  detectedToPicked: vi.fn(() => null),
}));

vi.mock(import("../../src/client/hooks/useCoworkStatus.svelte"), () => ({
  createCoworkStatus: () => ({
    status: null,
    loading: false,
    error: null,
    refetch: vi.fn(async () => true),
  }),
}));

import IntegrationWizardModal from "../../src/client/components/IntegrationWizardModal.svelte";

function q(container: HTMLElement, id: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
}

describe("IntegrationWizardModal — install completes but binary still not detected (SF-2)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("shows an install-error banner when the install POST returns ok:true + NOT_INSTALLED", async () => {
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (method === "GET" && /claude-cli-status/.test(url)) {
        return new Response(JSON.stringify({ presence: "NOT_INSTALLED" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && /install-claude-code/.test(url)) {
        // Exit 0 but the binary still isn't found — the honest server response.
        return new Response(JSON.stringify({ ok: true, presence: "NOT_INSTALLED" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "no-stub", url }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchStub);

    const { container } = render(IntegrationWizardModal, {
      props: { open: true, onClose: vi.fn() },
    });

    // The status GET resolves async → wait for the CTA to appear.
    const btn = await waitFor(() => {
      const el = q(container, "integration-wizard-install-claude");
      if (!el) throw new Error("install CTA not yet rendered");
      return el;
    });
    await fireEvent.click(btn);

    // After the install POST resolves NOT_INSTALLED, the hook sets installError
    // (rather than the modal silently re-rendering the same CTA).
    await waitFor(() => {
      const banner = q(container, "integration-wizard-install-error");
      expect(banner?.textContent).toContain("wasn't detected yet");
    });
  });

  it("keeps the shim warning up when the install succeeded but a shim still shadows it", async () => {
    // The server's PATH was captured at startup, so the freshly-installed
    // claude.exe is invisible to it and the npm shim still wins. The install
    // CTA (and with it the install-error banner) vanishes when presence flips,
    // so the persistent shim banner is the ONLY surface left to carry the
    // remaining step — which is why it names the restart, not just the install.
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (method === "GET" && /claude-cli-status/.test(url)) {
        return new Response(JSON.stringify({ presence: "NOT_INSTALLED" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && /install-claude-code/.test(url)) {
        return new Response(
          JSON.stringify({
            ok: true,
            presence: "INSTALLED_ON_PATH",
            bareNameLaunchable: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "no-stub", url }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchStub);

    const { container } = render(IntegrationWizardModal, {
      props: { open: true, onClose: vi.fn() },
    });

    const btn = await waitFor(() => {
      const el = q(container, "integration-wizard-install-claude");
      if (!el) throw new Error("install CTA not yet rendered");
      return el;
    });

    // Absent before the install (the status GET reports no shim), present
    // after — so this measures the response field, not a banner that was
    // always there.
    expect(q(container, "integration-wizard-shim-warning")).toBeNull();
    await fireEvent.click(btn);

    await waitFor(() => {
      const banner = q(container, "integration-wizard-shim-warning");
      // #2199: the launcher finds a native install without a Tandem restart.
      expect(banner?.textContent).toContain("without a restart");
    });
  });
});
