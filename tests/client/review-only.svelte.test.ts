import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadCollapsed,
  saveCollapsed,
} from "../../src/client/editor/extensions/heading-collapse.js";
import { withServerMetadata } from "../../src/client/hooks/tab-reconcile.js";
import ReviewOnly from "../../src/client/status/ReviewOnly.svelte";
import type { OpenTab } from "../../src/client/types.js";
import { API_DOCUMENT_MAKE_EDITABLE } from "../../src/shared/api-paths.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("ReviewOnly (#1590)", () => {
  it("offers no button where the server names no way to edit", () => {
    const { queryByTestId, getByText } = render(ReviewOnly, { props: { doc: { id: "a" } } });
    getByText("Review Only");
    expect(queryByTestId("make-editable-btn")).toBeNull();
  });

  it.each([
    ["in-place", "Make editable"],
    ["copy", "Edit a copy"],
  ] as const)("names the outcome for %s and sends this document's id", async (editable, label) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { getByTestId } = render(ReviewOnly, { props: { doc: { id: "a", editable } } });
    expect(getByTestId("make-editable-btn").textContent?.trim()).toBe(label);
    await fireEvent.click(getByTestId("make-editable-btn"));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toContain(API_DOCUMENT_MAKE_EDITABLE);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ documentId: "a" });
  });

  it("says why it failed, for that document only", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response('{"message":"Nope."}', { status: 409 })),
    );
    const { getByTestId, getByRole, rerender } = render(ReviewOnly, {
      props: { doc: { id: "a", editable: "copy" } },
    });
    await fireEvent.click(getByTestId("make-editable-btn"));
    await waitFor(() => expect(getByRole("alert").textContent).toBe("Nope."));
    await rerender({ doc: { id: "b", editable: "copy" } });
    expect(getByRole("alert").textContent).toBe("");
  });
});

describe("withServerMetadata", () => {
  const entry = {
    id: "a",
    fileName: "a.md",
    filePath: "/a.md",
    format: "md",
    readOnly: true,
    source: "file",
    editable: "in-place",
  } as const;
  const tab = { ...entry, ydoc: {}, provider: {} } as unknown as OpenTab;

  it("keeps the tab's identity when nothing changed", () => {
    expect(withServerMetadata(tab, { ...entry })).toBe(tab);
  });

  it("takes a cleared read-only flag and drops the button with it", () => {
    const { editable: _gone, ...plain } = entry;
    const fresh = withServerMetadata(tab, { ...plain, readOnly: false });
    expect(fresh).toMatchObject({ readOnly: false, ydoc: tab.ydoc });
    expect(fresh.editable).toBeUndefined();
  });

  it("a renamed file takes its folds along, also in a tab without an editor", () => {
    saveCollapsed("/a.md", new Set(["2::intro::0"]));
    const renamed = { ...entry, fileName: "b.md", filePath: "/b.md" };
    withServerMetadata(tab, renamed);
    expect(loadCollapsed("/b.md")).toEqual(new Set(["2::intro::0"]));
    expect(loadCollapsed("/a.md")).toEqual(new Set());
    withServerMetadata(tab, renamed); // Another window, later.
    expect(loadCollapsed("/b.md")).toEqual(new Set(["2::intro::0"]));
  });
});
