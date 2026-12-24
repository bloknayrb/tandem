import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invoke, desktop, downloadBlob } = vi.hoisted(() => ({
  invoke: vi.fn(),
  desktop: { value: true },
  downloadBlob: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../src/client/cowork/cowork-helpers", () => ({
  isTauriRuntime: () => desktop.value,
}));
vi.mock("../../src/client/actions/builtin.svelte", () => ({ downloadBlob }));
vi.mock("../../src/client/utils/default-directory", () => ({
  readDefaultSaveDirectory: () => "/home/me",
}));

import { saveCommentsExport } from "../../src/client/utils/save-comments-export.js";

beforeEach(() => {
  desktop.value = true;
  invoke.mockReset();
  downloadBlob.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("saveCommentsExport", () => {
  it("downloads in a browser", async () => {
    desktop.value = false;
    expect(await saveCommentsExport("text", "plan", [])).toEqual({ kind: "downloaded" });
    expect(downloadBlob).toHaveBeenCalledWith("text", "plan-comments.md", "text/markdown");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("hands the desktop the text and the open paths, never a target", async () => {
    invoke.mockResolvedValue("mine.md");
    expect(await saveCommentsExport("text", "plan", ["/a/plan.md"])).toEqual({
      kind: "saved",
      fileName: "mine.md",
    });
    expect(invoke).toHaveBeenCalledWith("save_comments_export", {
      stem: "plan",
      startDir: "/home/me",
      contents: "text",
      openPaths: ["/a/plan.md"],
    });
  });

  it("tells a cancel from a refusal, and words every refusal", async () => {
    invoke.mockResolvedValue(null);
    expect(await saveCommentsExport("t", "s", [])).toEqual({ kind: "cancelled" });
    invoke.mockRejectedValue("open-document");
    expect(await saveCommentsExport("t", "s", [])).toMatchObject({
      kind: "failed",
      message: expect.stringContaining("open in Tandem"),
    });
    invoke.mockRejectedValue(new Error("command not found"));
    expect(await saveCommentsExport("t", "s", [])).toMatchObject({
      kind: "failed",
      message: expect.stringContaining("Copy"),
    });
  });
});
