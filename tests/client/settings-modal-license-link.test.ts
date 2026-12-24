// @vitest-environment happy-dom

/**
 * Settings' "View license" link. The LICENSE says it must be displayed on each
 * copy, and the desktop bundle ships it as LICENSE.txt so `/api/open` will
 * take it. A dev or npm tree only has the bare LICENSE, which `/api/open`
 * refuses (`UNSUPPORTED_FORMAT`), so the button must not appear there: a
 * button that always fails is worse than none, and the About tab still shows
 * the path.
 */

import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsModal from "../../src/client/components/SettingsModal.svelte";
import { _resetAppInfoCache } from "../../src/client/hooks/useAppInfo";
import { loadSettings } from "../../src/client/hooks/useTandemSettings";
import { DETAILS_UNREAD } from "../../src/client/settings/help-actions.svelte";
import { hasOpenableExtension } from "../../src/client/utils/server-paths";
import { API_INFO, API_OPEN } from "../../src/shared/api-paths";
import { installLocalStorageStub } from "../helpers/local-storage-stub.js";

const BASE_INFO = {
  version: "0.0.0-test",
  toolCount: 1,
  mcpSdkVersion: "0.0.0",
  transport: "http",
};

let fetchMock: ReturnType<typeof vi.fn>;

/** Answer /api/info with `info` and /api/open with `openStatus`; leave anything else pending. */
function stubFetch(info: Record<string, unknown>, openStatus = 200): void {
  fetchMock = vi.fn((url: string) => {
    if (url.endsWith(API_INFO)) {
      return Promise.resolve(new Response(JSON.stringify(info), { status: 200 }));
    }
    if (url.endsWith(API_OPEN)) {
      return Promise.resolve(new Response(JSON.stringify({}), { status: openStatus }));
    }
    return new Promise(() => {});
  });
  vi.stubGlobal("fetch", fetchMock);
}

function renderModal(onClose = vi.fn()) {
  const view = render(SettingsModal, {
    props: {
      open: true,
      onClose,
      settings: loadSettings(),
      onUpdate: vi.fn(),
      connected: true,
      reconnectAttempts: 0,
      initialTabId: "license",
    },
  });
  return { ...view, onClose };
}

const byTestId = (container: HTMLElement, id: string) =>
  container.querySelector<HTMLElement>(`[data-testid='${id}']`);

/** Wait until the info fetch has landed, using a control that is always rendered from it. */
async function waitForInfo(container: HTMLElement): Promise<void> {
  await waitFor(() => expect(container.textContent).toContain("v0.0.0-test"));
}

beforeEach(() => {
  installLocalStorageStub();
  _resetAppInfoCache();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  _resetAppInfoCache();
});

describe("SettingsModal License link", () => {
  it("opens the bundled LICENSE.txt read-only and closes the modal", async () => {
    stubFetch({ ...BASE_INFO, licensePath: "C:\\Program Files\\Tandem\\LICENSE.txt" });
    const { container, onClose } = renderModal();

    // Enabled, not just present: `info` lands a tick before `loading` clears,
    // and a click on the still-disabled button does nothing.
    const btn = await waitFor(() => {
      const el = byTestId(container, "settings-modal-view-license-btn") as HTMLButtonElement;
      expect(el).toBeTruthy();
      expect(el.disabled).toBe(false);
      return el;
    });
    await fireEvent.click(btn);

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const openCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith(API_OPEN));
    expect(openCall).toBeDefined();
    expect(JSON.parse(String((openCall?.[1] as RequestInit).body))).toEqual({
      filePath: "C:\\Program Files\\Tandem\\LICENSE.txt",
      readOnly: true,
      force: false,
    });
  });

  it("shows an error and keeps the modal open when the open fails", async () => {
    stubFetch({ ...BASE_INFO, licensePath: "/opt/tandem/LICENSE.txt" }, 404);
    const { container, onClose } = renderModal();
    const btn = await waitFor(() => {
      const el = byTestId(container, "settings-modal-view-license-btn") as HTMLButtonElement;
      expect(el?.disabled).toBe(false);
      return el;
    });
    await fireEvent.click(btn);
    await waitFor(() =>
      expect(byTestId(container, "settings-modal-license-error")?.textContent).toContain(
        "License file not found.",
      ),
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it("offers no button for the bare LICENSE of a dev or npm tree", async () => {
    stubFetch({ ...BASE_INFO, licensePath: "/usr/lib/node_modules/tandem-editor/LICENSE" });
    const { container } = renderModal();
    await waitForInfo(container);
    expect(byTestId(container, "settings-modal-view-license-btn")).toBeNull();
    // The path stands in for it, so every copy can say where the text is.
    expect(byTestId(container, "license-terms-path")?.textContent).toContain(
      "/usr/lib/node_modules/tandem-editor/LICENSE",
    );
  });

  it("offers no button when the server found no licence", async () => {
    stubFetch(BASE_INFO);
    const { container } = renderModal();
    // Not before the answer: the section says nothing while it is still asking.
    await waitFor(() =>
      expect(container.textContent).toContain("couldn't find the license file for this copy"),
    );
    expect(byTestId(container, "settings-modal-view-license-btn")).toBeNull();
  });

  it("does not call the file missing when the server never answered", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const { container } = renderModal();
    await waitFor(() => expect(container.textContent).toContain(DETAILS_UNREAD));
    expect(container.textContent).not.toContain("couldn't find the license file");
  });
});

describe("hasOpenableExtension", () => {
  it("accepts allowlisted extensions on either separator, case-insensitively", () => {
    expect(hasOpenableExtension("C:\\Tandem\\LICENSE.txt")).toBe(true);
    expect(hasOpenableExtension("/opt/tandem/LICENSE.TXT")).toBe(true);
    expect(hasOpenableExtension("/repo/CHANGELOG.md")).toBe(true);
  });

  it("refuses an extensionless file, and a dot that belongs to a directory", () => {
    expect(hasOpenableExtension("/repo/LICENSE")).toBe(false);
    expect(hasOpenableExtension("C:\\v0.28.0\\LICENSE")).toBe(false);
    expect(hasOpenableExtension("/repo.md/LICENSE")).toBe(false);
  });

  it("refuses an extension outside the allowlist", () => {
    expect(hasOpenableExtension("/repo/LICENSE.pdf")).toBe(false);
  });
});
