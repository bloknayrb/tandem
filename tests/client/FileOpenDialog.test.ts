// @vitest-environment happy-dom

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FileOpenDialog from "../../src/client/components/FileOpenDialog.svelte";
import * as tauriRuntime from "../../src/client/tauri/runtime.js";
import { loadRecentFiles, recentFilePaths } from "../../src/client/utils/recentFiles.js";
import * as serverPaths from "../../src/client/utils/server-paths.js";
import {
  API_SESSIONS,
  API_SESSIONS_CLEAR,
  API_SESSIONS_DELETE,
} from "../../src/shared/api-paths.js";
import { DOCX_UNSUPPORTED_MESSAGE, RECENT_FILES_KEY } from "../../src/shared/constants.js";

vi.mock(import("../../src/client/tauri/runtime.js"), () => ({
  isTauriRuntime: vi.fn(() => false),
}));

vi.mock(import("../../src/client/utils/server-paths.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  openServerPath: vi.fn(),
}));

vi.mock(import("../../src/client/utils/default-directory.js"), () => ({
  resolveDefaultDirectory: vi.fn(async () => null),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

vi.mock(import("../../src/client/utils/fileUpload.js"), () => ({
  API_BASE: "",
}));

describe("FileOpenDialog unified (#378)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.mocked(tauriRuntime.isTauriRuntime).mockReturnValue(false);
    vi.mocked(serverPaths.openServerPath).mockReset();
    fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      window.localStorage.removeItem(RECENT_FILES_KEY);
    } catch {
      // ignore
    }
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.mocked(tauriRuntime.isTauriRuntime).mockReturnValue(false);
  });

  it("renders a single Browse button (no tab toggle, retired #808 testids stay gone)", () => {
    const { queryByTestId, getByTestId } = render(FileOpenDialog, {
      props: { onClose: vi.fn() },
    });
    expect(getByTestId("file-open-browse")).toBeTruthy();
    // PR #808 testids that are intentionally gone after consolidation.
    expect(queryByTestId("file-path-input")).toBeNull();
    expect(queryByTestId("file-open-submit")).toBeNull();
    expect(queryByTestId("file-upload-zone")).toBeNull();
  });

  it("browser runtime: Browse triggers the hidden file input and uploads on change", async () => {
    vi.mocked(tauriRuntime.isTauriRuntime).mockReturnValue(false);
    const onClose = vi.fn();
    const { getByTestId, container } = render(FileOpenDialog, { props: { onClose } });

    const hiddenInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(hiddenInput).toBeTruthy();
    const clickSpy = vi.spyOn(hiddenInput, "click");

    await fireEvent.click(getByTestId("file-open-browse"));
    expect(clickSpy).toHaveBeenCalledTimes(1);

    const file = new File(["hi"], "x.md", { type: "text/markdown" });
    Object.defineProperty(hiddenInput, "files", { value: [file], configurable: true });
    await fireEvent.change(hiddenInput);
    await tick();
    await new Promise((r) => setTimeout(r, 0));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain("/api/upload");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("refuses a Word file by name, without uploading it (ADR-061)", async () => {
    const { container, getByText } = render(FileOpenDialog, { onClose: vi.fn() });
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["zip"], "report.docx");
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    await fireEvent.change(input);
    await tick();
    expect(getByText(DOCX_UNSUPPORTED_MESSAGE)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining("/api/upload"),
      expect.anything(),
    );
  });

  it("blames the file, not the server, when the browser can't read it", async () => {
    const { container, findByText } = render(FileOpenDialog, { props: { onClose: vi.fn() } });
    const file = new File(["x"], "x.md");
    file.text = () => Promise.reject(new DOMException("gone", "NotReadableError"));
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file] });
    await fireEvent.change(input);
    expect(await findByText("The browser couldn't read the file.")).toBeTruthy();
  });

  it("says the server can't be reached when the upload request fails", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const { container, findByText } = render(FileOpenDialog, { props: { onClose: vi.fn() } });
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [new File(["x"], "x.md")] });
    await fireEvent.change(input);
    expect(await findByText("Cannot reach server. Is it running?")).toBeTruthy();
  });

  it("Tauri runtime: Browse calls plugin-dialog and opens path editable", async () => {
    vi.mocked(tauriRuntime.isTauriRuntime).mockReturnValue(true);
    const { open } = await import("@tauri-apps/plugin-dialog");
    vi.mocked(open).mockResolvedValue("C:/path/to/file.md");
    vi.mocked(serverPaths.openServerPath).mockResolvedValue({ ok: true });

    const onClose = vi.fn();
    const { getByTestId } = render(FileOpenDialog, { props: { onClose } });
    await fireEvent.click(getByTestId("file-open-browse"));
    await tick();
    await new Promise((r) => setTimeout(r, 0));

    expect(vi.mocked(open)).toHaveBeenCalledWith(
      expect.objectContaining({
        multiple: false,
        directory: false,
        filters: [
          expect.objectContaining({
            name: "Documents",
            // Exact, so the absence of docx (ADR-061) is asserted.
            extensions: ["htm", "html", "markdown", "md", "pmd", "txt"],
          }),
        ],
      }),
    );
    expect(vi.mocked(serverPaths.openServerPath)).toHaveBeenCalledWith("C:/path/to/file.md");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Tauri runtime: cancel (null) is a no-op — no openServerPath, no onClose, no error", async () => {
    vi.mocked(tauriRuntime.isTauriRuntime).mockReturnValue(true);
    const { open } = await import("@tauri-apps/plugin-dialog");
    vi.mocked(open).mockResolvedValue(null);

    const onClose = vi.fn();
    const { getByTestId, queryByTestId } = render(FileOpenDialog, { props: { onClose } });
    await fireEvent.click(getByTestId("file-open-browse"));
    await tick();
    await new Promise((r) => setTimeout(r, 0));

    expect(vi.mocked(serverPaths.openServerPath)).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(queryByTestId("file-open-error")).toBeNull();
  });

  it("Recent file click routes through openServerPath (regression guard)", async () => {
    vi.mocked(tauriRuntime.isTauriRuntime).mockReturnValue(false);
    vi.mocked(serverPaths.openServerPath).mockResolvedValue({ ok: true });
    const past = "C:/notes/old.md";
    try {
      window.localStorage.setItem(RECENT_FILES_KEY, JSON.stringify([past]));
    } catch {
      // happy-dom may not have storage; the dialog itself handles that.
    }

    const onClose = vi.fn();
    const { findByTestId } = render(FileOpenDialog, { props: { onClose } });
    const recent = await findByTestId("recent-file-0");
    await fireEvent.click(recent);
    await tick();
    await new Promise((r) => setTimeout(r, 0));

    expect(vi.mocked(serverPaths.openServerPath)).toHaveBeenCalledWith(past);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows the drop-anywhere hint only in Tauri runtime", () => {
    vi.mocked(tauriRuntime.isTauriRuntime).mockReturnValue(false);
    const browser = render(FileOpenDialog, { props: { onClose: vi.fn() } });
    expect(browser.container.textContent).not.toContain("drop a file anywhere");
    cleanup();

    vi.mocked(tauriRuntime.isTauriRuntime).mockReturnValue(true);
    const tauri = render(FileOpenDialog, { props: { onClose: vi.fn() } });
    expect(tauri.container.textContent).toContain("drop a file anywhere");
  });

  // #1773 — the per-session × and "Clear all" used to call the delete route on
  // the first click, with no confirmation, undo or toast. Both now arm first.
  //
  // Nested INSIDE the outer describe on purpose: its beforeEach/afterEach carry
  // the fetch stub, the RECENT_FILES_KEY clear, the isTauriRuntime reset and
  // cleanup(). A sibling describe would inherit none of them.
  describe("saved-session delete confirmations (#1773)", () => {
    const ROWS = [
      { filePath: "C:/notes/one.md", lastAccessed: Date.now(), annotationCount: 3 },
      { filePath: "C:/notes/two.md", lastAccessed: Date.now(), annotationCount: 1 },
    ];

    beforeEach(() => {
      // Mutate the mock the OUTER beforeEach already installed via
      // vi.stubGlobal — that call captured the function VALUE, so reassigning
      // the `fetchMock` variable would leave globalThis.fetch on the outer
      // {ok:true, json:()=>({})}. fetchSessions would then read
      // json.data?.sessions ?? [] → [], the dialog would render sessions-empty
      // with zero rows, and case (a)'s "no delete call" assertion would be
      // checked against a never-installed, never-called mock: green on any build.
      fetchMock.mockImplementation(async (url: unknown, init?: { method?: string }) => {
        const href = String(url);
        // Branch on the POST routes BEFORE the bare list route: api-paths.ts
        // makes "/api/sessions" a strict prefix of both, and this file mocks
        // API_BASE to "", so a leading list branch swallows the POSTs.
        if (href.includes(API_SESSIONS_DELETE) || href.includes(API_SESSIONS_CLEAR)) {
          return { ok: true, json: async () => ({ data: {} }) };
        }
        if (href.includes(API_SESSIONS) && init?.method !== "POST") {
          return { ok: true, json: async () => ({ data: { sessions: ROWS } }) };
        }
        return { ok: true, json: async () => ({}) };
      });
    });

    /** Render, expand the sessions list, and settle the fetch. */
    async function renderExpanded() {
      const utils = render(FileOpenDialog, { props: { onClose: vi.fn() } });
      await fireEvent.click(utils.getByTestId("sessions-toggle"));
      await tick();
      await new Promise((r) => setTimeout(r, 0));
      await tick();
      return utils;
    }

    const callsTo = (apiPath: string) =>
      fetchMock.mock.calls.filter((c) => String(c[0]).includes(apiPath));

    it("(a) the row × only arms — the delete fires on the confirm", async () => {
      const { getAllByTestId, getByTestId } = await renderExpanded();
      expect(getAllByTestId("session-row")).toHaveLength(2);

      await fireEvent.click(getAllByTestId("session-delete")[0]);
      await tick();

      // The discriminating assertion: a confirm affordance that still fires the
      // request on the first click is exactly the bug.
      expect(callsTo(API_SESSIONS_DELETE)).toHaveLength(0);
      expect(getAllByTestId("session-row")).toHaveLength(2);

      await fireEvent.click(getByTestId("session-delete-confirm"));
      await tick();
      await new Promise((r) => setTimeout(r, 0));
      await tick();

      const deletes = callsTo(API_SESSIONS_DELETE);
      expect(deletes).toHaveLength(1);
      expect(JSON.parse(String((deletes[0][1] as { body: string }).body))).toEqual({
        filePath: ROWS[0].filePath,
      });
      expect(getAllByTestId("session-row")).toHaveLength(1);
    });

    it("(b) Cancel disarms without deleting", async () => {
      const { getAllByTestId, getByTestId } = await renderExpanded();
      await fireEvent.click(getAllByTestId("session-delete")[0]);
      await tick();
      await fireEvent.click(getByTestId("session-delete-cancel"));
      await tick();
      await new Promise((r) => setTimeout(r, 0));

      expect(callsTo(API_SESSIONS_DELETE)).toHaveLength(0);
      expect(getAllByTestId("session-row")).toHaveLength(2);
      expect(getAllByTestId("session-delete")).toHaveLength(2);
    });

    it("(c) arming one row leaves the other row unarmed", async () => {
      const { getAllByTestId, getByTestId } = await renderExpanded();
      await fireEvent.click(getAllByTestId("session-delete")[0]);
      await tick();

      // Arming row 1 replaced its ×, so exactly one session-delete remains —
      // which is also why this is a containment check and not an index lookup:
      // after arming row 1 there is no index 1 to take.
      expect(getAllByTestId("session-delete")).toHaveLength(1);
      const confirms = getAllByTestId("session-delete-confirm");
      expect(confirms).toHaveLength(1);
      expect(getAllByTestId("session-row")[0].contains(confirms[0])).toBe(true);
      expect(getAllByTestId("session-row")[1].contains(getByTestId("session-delete"))).toBe(true);
    });

    it("(d) Clear all only arms — cancel disarms without clearing, the clear fires on the confirm", async () => {
      const { getAllByTestId, getByTestId, queryByTestId } = await renderExpanded();
      await fireEvent.click(getByTestId("sessions-clear-all"));
      await tick();

      expect(callsTo(API_SESSIONS_CLEAR)).toHaveLength(0);
      expect(getAllByTestId("session-row")).toHaveLength(2);

      await fireEvent.click(getByTestId("sessions-clear-all-cancel"));
      await tick();
      await new Promise((r) => setTimeout(r, 0));

      expect(callsTo(API_SESSIONS_CLEAR)).toHaveLength(0);
      expect(getAllByTestId("session-row")).toHaveLength(2);
      expect(getByTestId("sessions-clear-all")).toBeTruthy();

      await fireEvent.click(getByTestId("sessions-clear-all"));
      await tick();
      await fireEvent.click(getByTestId("sessions-clear-all-confirm"));
      await tick();
      await new Promise((r) => setTimeout(r, 0));
      await tick();

      expect(callsTo(API_SESSIONS_CLEAR)).toHaveLength(1);
      expect(queryByTestId("session-row")).toBeNull();
      expect(getByTestId("sessions-empty")).toBeTruthy();
    });

    it("(e) the two confirms are independent — arming Clear all disarms the row", async () => {
      const { getAllByTestId, getByTestId, queryByTestId } = await renderExpanded();
      await fireEvent.click(getAllByTestId("session-delete")[0]);
      await tick();
      await fireEvent.click(getByTestId("sessions-clear-all"));
      await tick();

      expect(queryByTestId("session-delete-confirm")).toBeNull();
      expect(getByTestId("sessions-clear-all-confirm")).toBeTruthy();
      expect(getAllByTestId("session-delete")).toHaveLength(2);
    });

    // #1773 review — focus. Each arm/disarm swaps the focused button out of the
    // DOM, and the dialog is not focus-trapped (#1778): without an explicit
    // move, focus lands on <body>, which is OUTSIDE the role="dialog" div that
    // owns the Escape handler. The armed confirm is then uncancellable by
    // keyboard and Escape stops closing the dialog. `document.body` is the
    // discriminating value in every case below — it is exactly what the browser
    // falls back to when the focused node is removed.
    it("(g) arming a row focuses its confirm; cancelling returns focus to that row's ×", async () => {
      const { getAllByTestId, getByTestId } = await renderExpanded();

      // The rest-state buttons must NOT grab focus when the list first renders —
      // that would steal it from the autofocused Browse button.
      expect(getAllByTestId("session-delete")).not.toContain(document.activeElement);

      await fireEvent.click(getAllByTestId("session-delete")[0]);
      await tick();
      expect(document.activeElement).toBe(getByTestId("session-delete-confirm"));

      await fireEvent.click(getByTestId("session-delete-cancel"));
      await tick();
      // Row 0's ×, specifically — not merely "something focused". The other
      // row's × is the value a shared-ref implementation would land on.
      const rows = getAllByTestId("session-row");
      expect(rows[0].contains(document.activeElement)).toBe(true);
      expect(document.activeElement).toBe(getAllByTestId("session-delete")[0]);
    });

    it("(g2) confirming a delete parks focus on the sessions toggle, not <body>", async () => {
      const { getAllByTestId, getByTestId } = await renderExpanded();
      await fireEvent.click(getAllByTestId("session-delete")[0]);
      await tick();
      await fireEvent.click(getByTestId("session-delete-confirm"));
      await tick();
      await new Promise((r) => setTimeout(r, 0));
      await tick();

      // The confirm button is gone with its row, so there is nothing to return
      // to; the toggle is the nearest control still inside the dialog.
      expect(document.activeElement).toBe(getByTestId("sessions-toggle"));
    });

    it("(h) arming Clear all focuses its confirm; cancelling returns focus to Clear all", async () => {
      const { getByTestId } = await renderExpanded();
      expect(document.activeElement).not.toBe(getByTestId("sessions-clear-all"));

      await fireEvent.click(getByTestId("sessions-clear-all"));
      await tick();
      expect(document.activeElement).toBe(getByTestId("sessions-clear-all-confirm"));

      await fireEvent.click(getByTestId("sessions-clear-all-cancel"));
      await tick();
      expect(document.activeElement).toBe(getByTestId("sessions-clear-all"));
    });

    it("(i) the Clear all confirm pluralizes its count", async () => {
      const { getByTestId } = await renderExpanded();
      await fireEvent.click(getByTestId("sessions-clear-all"));
      await tick();
      expect(getByTestId("sessions-clear-all-confirm").parentElement?.textContent).toContain(
        "Clear all 2 saved sessions?",
      );
    });

    it("(i2) …and reads singular with exactly one saved session", async () => {
      fetchMock.mockImplementation(async (url: unknown, init?: { method?: string }) => {
        const href = String(url);
        if (href.includes(API_SESSIONS_DELETE) || href.includes(API_SESSIONS_CLEAR)) {
          return { ok: true, json: async () => ({ data: {} }) };
        }
        if (href.includes(API_SESSIONS) && init?.method !== "POST") {
          return { ok: true, json: async () => ({ data: { sessions: [ROWS[0]] } }) };
        }
        return { ok: true, json: async () => ({}) };
      });

      const { getByTestId } = await renderExpanded();
      await fireEvent.click(getByTestId("sessions-clear-all"));
      await tick();
      const text = getByTestId("sessions-clear-all-confirm").parentElement?.textContent ?? "";
      expect(text).toContain("Clear all 1 saved session?");
      expect(text).not.toContain("saved sessions?");
    });

    /**
     * Re-install the sessions stub with the two MUTATING routes parked on a gate
     * the test releases by hand. Everything below the release point is the
     * in-flight window — the interval the pre-fix handlers spent with their
     * confirm button unmounted and focus on <body>.
     */
    function gateMutations(response: { ok: boolean; message?: string }) {
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      fetchMock.mockImplementation(async (url: unknown, init?: { method?: string }) => {
        const href = String(url);
        if (href.includes(API_SESSIONS_DELETE) || href.includes(API_SESSIONS_CLEAR)) {
          await gate;
          return { ok: response.ok, json: async () => ({ data: {}, message: response.message }) };
        }
        if (href.includes(API_SESSIONS) && init?.method !== "POST") {
          return { ok: true, json: async () => ({ data: { sessions: ROWS } }) };
        }
        return { ok: true, json: async () => ({}) };
      });
      return async () => {
        release();
        await tick();
        await new Promise((r) => setTimeout(r, 0));
        await tick();
      };
    }

    // #1773 review — the request is unbounded (neither sessions.ts helper sets a
    // timeout), so the in-flight window is the whole exposure. Disarming BEFORE
    // the await unmounted the focused confirm for that entire window, which is
    // the <body>-focus state cases (g)/(g2) exist to prevent — they could not see
    // it because they only assert after the awaits have settled.
    it("(j) the confirm stays mounted and focused while the delete is in flight", async () => {
      const settle = gateMutations({ ok: true });
      const { getAllByTestId, getByTestId, queryByTestId } = await renderExpanded();

      await fireEvent.click(getAllByTestId("session-delete")[0]);
      await tick();
      const confirm = getByTestId("session-delete-confirm");
      expect(document.activeElement).toBe(confirm);

      await fireEvent.click(confirm);
      await tick();
      await new Promise((r) => setTimeout(r, 0));
      await tick();

      // Still the SAME node — the discriminating assertion. Pre-fix this was
      // null, the row was back to its idle ×, and focus had fallen to <body>.
      expect(queryByTestId("session-delete-confirm")).toBe(confirm);
      expect(document.activeElement).toBe(confirm);
      expect(document.activeElement).not.toBe(document.body);
      // aria-disabled, not `disabled`: disabling the focused node blurs it,
      // which would reinstate exactly the bug above.
      expect(confirm.getAttribute("aria-disabled")).toBe("true");
      expect(confirm.hasAttribute("disabled")).toBe(false);

      // A second press during the window must not issue a second DELETE.
      await fireEvent.click(confirm);
      await tick();
      expect(callsTo(API_SESSIONS_DELETE)).toHaveLength(1);

      await settle();
      expect(getAllByTestId("session-row")).toHaveLength(1);
      expect(document.activeElement).toBe(getByTestId("sessions-toggle"));
    });

    it("(i2) Clear all is offered for closed files' records alone, and says so", async () => {
      fetchMock.mockImplementation(async () => ({
        ok: true,
        json: async () => ({ data: { sessions: [], closedFiles: 2 } }),
      }));
      const { getByTestId, queryByTestId } = await renderExpanded();
      expect(queryByTestId("sessions-empty")).toBeNull();
      await fireEvent.click(getByTestId("sessions-clear-all"));
      await tick();
      expect(getByTestId("sessions-clear-all-confirm").parentElement?.textContent).toContain(
        "Clear the AI's colors and edits kept for 2 closed files?",
      );
    });

    it("(i3) Clear all names closed files' records beside the sessions it clears", async () => {
      fetchMock.mockImplementation(async () => ({
        ok: true,
        json: async () => ({
          data: {
            sessions: [{ filePath: "/tmp/a.md", lastAccessed: 100, annotationCount: 0 }],
            closedFiles: 2,
          },
        }),
      }));
      const { getByTestId } = await renderExpanded();
      await fireEvent.click(getByTestId("sessions-clear-all"));
      await tick();
      const all = "all 1 saved session and the AI's colors and edits kept for 2 closed files";
      const confirm = getByTestId("sessions-clear-all-confirm");
      expect(confirm.parentElement?.textContent).toContain(`Clear ${all}?`);
      expect(confirm.getAttribute("aria-label")).toBe(`Confirm clearing ${all}`);
    });

    it("(j2) Clear all is likewise gated — a second press issues no second clear", async () => {
      const settle = gateMutations({ ok: true });
      const { getByTestId, queryByTestId } = await renderExpanded();

      await fireEvent.click(getByTestId("sessions-clear-all"));
      await tick();
      const confirm = getByTestId("sessions-clear-all-confirm");
      await fireEvent.click(confirm);
      await tick();
      await new Promise((r) => setTimeout(r, 0));
      await tick();

      expect(queryByTestId("sessions-clear-all-confirm")).toBe(confirm);
      expect(document.activeElement).toBe(confirm);
      await fireEvent.click(confirm);
      await tick();
      expect(callsTo(API_SESSIONS_CLEAR)).toHaveLength(1);

      await settle();
      expect(queryByTestId("session-row")).toBeNull();
    });

    it("(k) a FAILED delete keeps focus on the row's × and announces via role=alert", async () => {
      const settle = gateMutations({ ok: false, message: "Store locked." });
      const { getAllByTestId, getByTestId } = await renderExpanded();

      await fireEvent.click(getAllByTestId("session-delete")[0]);
      await tick();
      await fireEvent.click(getByTestId("session-delete-confirm"));
      await settle();

      // The row survived, so there IS a node to return to — parking on the
      // toggle would move a screen reader past an error it never announced.
      expect(getAllByTestId("session-row")).toHaveLength(2);
      expect(document.activeElement).toBe(getAllByTestId("session-delete")[0]);
      expect(document.activeElement).not.toBe(getByTestId("sessions-toggle"));

      const errorBox = getByTestId("sessions-error");
      expect(errorBox.getAttribute("role")).toBe("alert");
      expect(errorBox.textContent).toContain("Store locked.");
    });

    it("(l) the Clear all confirm has an accessible name distinct from its arm button", async () => {
      const { getByTestId } = await renderExpanded();
      const armName = getByTestId("sessions-clear-all").textContent?.trim();

      await fireEvent.click(getByTestId("sessions-clear-all"));
      await tick();
      const confirm = getByTestId("sessions-clear-all-confirm");

      // focusOnMount lands here immediately, so the announced name is all the
      // user gets — the visible text alone is "Clear all", near enough to the
      // "Clear all…" they just pressed to read as a no-op and invite a retry.
      expect(confirm.textContent?.trim()).toBe("Clear all");
      expect(confirm.getAttribute("aria-label")).toBe("Confirm clearing all 2 saved sessions");
      expect(confirm.getAttribute("aria-label")).not.toBe(armName);
      expect(getByTestId("sessions-clear-all-cancel").getAttribute("aria-label")).toBe(
        "Cancel clearing all saved sessions",
      );
    });

    it("(l2) …and the confirm's name carries the singular count", async () => {
      fetchMock.mockImplementation(async (url: unknown, init?: { method?: string }) => {
        const href = String(url);
        if (href.includes(API_SESSIONS_DELETE) || href.includes(API_SESSIONS_CLEAR)) {
          return { ok: true, json: async () => ({ data: {} }) };
        }
        if (href.includes(API_SESSIONS) && init?.method !== "POST") {
          return { ok: true, json: async () => ({ data: { sessions: [ROWS[0]] } }) };
        }
        return { ok: true, json: async () => ({}) };
      });

      const { getByTestId } = await renderExpanded();
      await fireEvent.click(getByTestId("sessions-clear-all"));
      await tick();
      expect(getByTestId("sessions-clear-all-confirm").getAttribute("aria-label")).toBe(
        "Confirm clearing all 1 saved session",
      );
    });

    it("(f) collapsing the list disarms", async () => {
      const { getAllByTestId, getByTestId, queryByTestId } = await renderExpanded();
      await fireEvent.click(getAllByTestId("session-delete")[0]);
      await tick();

      await fireEvent.click(getByTestId("sessions-toggle"));
      await tick();
      await fireEvent.click(getByTestId("sessions-toggle"));
      await tick();

      expect(queryByTestId("session-delete-confirm")).toBeNull();
      expect(getAllByTestId("session-delete")).toHaveLength(2);
    });
  });

  // Nested INSIDE the outer describe for the same reason as the #1773 block:
  // it inherits the fetch stub, the recent-files clear and the runtime reset.
  describe("typed path (#1895)", () => {
    const flush = async () => {
      await tick();
      await new Promise((r) => setTimeout(r, 0));
    };

    function renderDialog() {
      const onClose = vi.fn();
      const utils = render(FileOpenDialog, { props: { onClose } });
      const input = utils.getByTestId("file-open-path-input") as HTMLInputElement;
      const submit = utils.getByTestId("file-open-path-submit") as HTMLButtonElement;
      const form = input.closest("form") as HTMLFormElement;
      return { ...utils, onClose, input, submit, form };
    }

    it("(1) renders in the browser runtime only", () => {
      const browser = render(FileOpenDialog, { props: { onClose: vi.fn() } });
      expect(browser.queryByTestId("file-open-path-input")).toBeTruthy();
      expect(browser.queryByTestId("file-open-path-submit")).toBeTruthy();
      cleanup();

      vi.mocked(tauriRuntime.isTauriRuntime).mockReturnValue(true);
      const tauri = render(FileOpenDialog, { props: { onClose: vi.fn() } });
      expect(tauri.queryByTestId("file-open-path-input")).toBeNull();
      expect(tauri.queryByTestId("file-open-path-submit")).toBeNull();
    });

    it("(1b) the input is labelled and Browse keeps initial focus", () => {
      const { input, getByLabelText, getByTestId } = renderDialog();
      expect(getByLabelText(/open a file on this computer by its full path/)).toBe(input);
      expect(document.activeElement).toBe(getByTestId("file-open-browse"));
    });

    it("(2) submit is disabled while the field is empty or whitespace", async () => {
      const { input, submit } = renderDialog();
      expect(submit.disabled).toBe(true);
      await fireEvent.input(input, { target: { value: "   " } });
      expect(submit.disabled).toBe(true);
      await fireEvent.input(input, { target: { value: "/a.md" } });
      expect(submit.disabled).toBe(false);
    });

    it("(3) happy path opens the trimmed path, closes, and records it as recent", async () => {
      vi.mocked(serverPaths.openServerPath).mockResolvedValue({ ok: true });
      const { input, form, onClose } = renderDialog();
      await fireEvent.input(input, { target: { value: "  /home/u/notes.md  " } });
      await fireEvent.submit(form);
      await flush();

      expect(vi.mocked(serverPaths.openServerPath)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(serverPaths.openServerPath)).toHaveBeenCalledWith("/home/u/notes.md");
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(recentFilePaths(loadRecentFiles())).toContain("/home/u/notes.md");
    });

    it("(3b) clicking Open submits the form", async () => {
      vi.mocked(serverPaths.openServerPath).mockResolvedValue({ ok: true });
      const { input, submit, onClose } = renderDialog();
      await fireEvent.input(input, { target: { value: "/home/u/notes.md" } });
      await fireEvent.click(submit);
      await flush();
      expect(vi.mocked(serverPaths.openServerPath)).toHaveBeenCalledWith("/home/u/notes.md");
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("(4) a server failure keeps the dialog open, says why and marks the field", async () => {
      vi.mocked(serverPaths.openServerPath).mockResolvedValue({
        ok: false,
        error: "File not found.",
      });
      const { input, submit, getByTestId, onClose } = renderDialog();
      await fireEvent.input(input, { target: { value: "/home/u/typo.md" } });
      submit.focus();
      await fireEvent.click(submit);
      await flush();

      const err = getByTestId("file-open-error");
      expect(err.textContent?.trim()).toBe("File not found.");
      expect(err.getAttribute("role")).toBe("alert");
      expect(onClose).not.toHaveBeenCalled();
      expect(input.value).toBe("/home/u/typo.md");
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(input.getAttribute("aria-describedby")).toBe(err.id);
      // Focus goes back to the field so the typo can be fixed.
      expect(document.activeElement).toBe(input);
      expect(recentFilePaths(loadRecentFiles())).not.toContain("/home/u/typo.md");
    });

    it("(4b) editing the path after a failure clears the error and aria-invalid", async () => {
      vi.mocked(serverPaths.openServerPath).mockResolvedValue({
        ok: false,
        error: "File not found.",
      });
      const { input, form, queryByTestId } = renderDialog();
      await fireEvent.input(input, { target: { value: "/home/u/typo.md" } });
      await fireEvent.submit(form);
      await flush();
      expect(queryByTestId("file-open-error")).toBeTruthy();

      await fireEvent.input(input, { target: { value: "/home/u/notes.md" } });
      await tick();
      expect(queryByTestId("file-open-error")).toBeNull();
      expect(input.getAttribute("aria-invalid")).toBeNull();
      expect(input.getAttribute("aria-describedby")).toBeNull();
    });

    it("(5) a relative path is refused client-side with the full-path message", async () => {
      const { input, form, getByTestId, onClose } = renderDialog();
      await fireEvent.input(input, { target: { value: "notes.md" } });
      await fireEvent.submit(form);
      await flush();

      expect(vi.mocked(serverPaths.openServerPath)).not.toHaveBeenCalled();
      expect(getByTestId("file-open-error").textContent).toMatch(/^\s*Enter a full path/);
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(onClose).not.toHaveBeenCalled();
    });

    it("(6) a quoted Windows path is unwrapped before opening", async () => {
      vi.mocked(serverPaths.openServerPath).mockResolvedValue({ ok: true });
      const { input, form } = renderDialog();
      await fireEvent.input(input, { target: { value: '"C:\\Users\\me\\a.md"' } });
      await fireEvent.submit(form);
      await flush();
      expect(vi.mocked(serverPaths.openServerPath)).toHaveBeenCalledWith("C:\\Users\\me\\a.md");
    });

    it("(7) a second submit while an open is in flight is ignored", async () => {
      vi.mocked(serverPaths.openServerPath).mockReturnValue(new Promise(() => {}));
      const { input, form, submit } = renderDialog();
      await fireEvent.input(input, { target: { value: "/home/u/notes.md" } });
      await fireEvent.submit(form);
      await tick();
      // Not disabled while loading (that would blur a focused Open button).
      expect(submit.disabled).toBe(false);
      expect(submit.getAttribute("aria-disabled")).toBe("true");
      await fireEvent.submit(form);
      await flush();
      expect(vi.mocked(serverPaths.openServerPath)).toHaveBeenCalledTimes(1);
    });

    it("(8) an unrelated failure does not mark the path field invalid", async () => {
      vi.mocked(serverPaths.openServerPath).mockResolvedValue({
        ok: false,
        error: "File not found.",
      });
      try {
        window.localStorage.setItem(RECENT_FILES_KEY, JSON.stringify(["C:/notes/gone.md"]));
      } catch {
        // happy-dom may not have storage
      }
      const { input, findByTestId, getByTestId } = renderDialog();
      await fireEvent.click(await findByTestId("recent-file-0"));
      await flush();
      expect(getByTestId("file-open-error")).toBeTruthy();
      expect(input.getAttribute("aria-invalid")).toBeNull();
      expect(input.getAttribute("aria-describedby")).toBeNull();
    });
  });
});
