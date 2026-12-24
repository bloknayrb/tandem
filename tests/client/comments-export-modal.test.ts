// @vitest-environment happy-dom

/**
 * CommentsExportModal: what the preview shows is exactly what is copied and
 * saved, and nothing private is in it unless the user ticked it (or, without a
 * licence, where notes are the review).
 */

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CommentsExportModal from "../../src/client/components/CommentsExportModal.svelte";
import type { CommentsExportSnapshot, ExportItem } from "../../src/client/panels/comments-export";
import type { AnnotationReply } from "../../src/shared/types";
import { makeAnnotation } from "../helpers/ydoc-factory";

const { save } = vi.hoisted(() => ({ save: vi.fn() }));
vi.mock("../../src/client/utils/save-comments-export", () => ({ saveCommentsExport: save }));

const quote = { live: "words", original: null };
const PUBLIC: ExportItem = {
  annotation: makeAnnotation({
    id: "c",
    author: "user",
    audience: "outbound",
    content: "PUBLIC",
  }),
  replies: [
    {
      id: "r",
      annotationId: "c",
      author: "user",
      text: "PRIVATE-REPLY",
      timestamp: 1,
      private: true,
    } as AnnotationReply,
  ],
  quote,
};
const NOTE: ExportItem = {
  annotation: makeAnnotation({
    id: "n",
    type: "note",
    author: "user",
    audience: "private",
    content: "SECRET",
  }),
  replies: [],
  quote,
};

const snapshot = (
  items: ExportItem[],
  userName: string | null = "Dana",
): CommentsExportSnapshot => ({
  documentId: "d",
  fileName: "plan.md",
  items,
  userName,
  agentFamily: "Claude",
  date: "2026-12-24",
});

function open(items: ExportItem[], aiOff = false, name: string | null = "Dana") {
  const onClose = vi.fn();
  const r = render(CommentsExportModal, {
    props: { snapshot: snapshot(items, name), aiOff, openPaths: ["/a/plan.md"], onClose },
  });
  const get = (id: string) =>
    r.container.querySelector<HTMLElement>(`[data-testid='comments-export-${id}']`);
  return { ...r, onClose, get };
}

async function settle() {
  await new Promise((r) => setTimeout(r, 0));
  await tick();
}

const writeText = vi.fn();
beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined);
  save.mockReset().mockResolvedValue({ kind: "saved", fileName: "plan-comments.md" });
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CommentsExportModal", () => {
  it("leaves private items out until ticked, and says how many there are", async () => {
    const { get, getByText } = open([PUBLIC, NOTE]);
    expect(get("preview")?.textContent).toContain("PUBLIC");
    expect(get("preview")?.textContent).not.toMatch(/SECRET|PRIVATE-REPLY/);
    expect(getByText(/1 note, 1 private reply/)).toBeTruthy();

    await fireEvent.click(get("notes")!);
    expect(get("preview")?.textContent).toContain("SECRET");
    expect(get("preview")?.textContent).toContain("PRIVATE-REPLY");
  });

  it("starts with notes included when the AI is off", () => {
    const { get } = open([PUBLIC, NOTE], true);
    expect((get("notes") as HTMLInputElement).checked).toBe(true);
    expect(get("preview")?.textContent).toContain("SECRET");
  });

  it("copies and saves exactly the previewed text", async () => {
    const { get } = open([PUBLIC, NOTE]);
    const shown = get("preview")?.textContent;
    await fireEvent.click(get("copy")!);
    await settle();
    expect(writeText).toHaveBeenCalledWith(shown);
    expect(get("status")?.textContent).toContain("Copied");
    await fireEvent.click(get("save")!);
    await settle();
    expect(save).toHaveBeenCalledWith(shown, "plan", ["/a/plan.md"]);
    expect(get("status")?.textContent).toContain("Saved as plan-comments.md");
  });

  it("reports a refused save and a refused copy, and says nothing on cancel", async () => {
    const { get } = open([PUBLIC]);
    save.mockResolvedValue({ kind: "failed", message: "That file is open in Tandem." });
    await fireEvent.click(get("save")!);
    await settle();
    expect(get("status")?.textContent).toContain("That file is open");
    save.mockResolvedValue({ kind: "cancelled" });
    await fireEvent.click(get("save")!);
    await settle();
    expect(get("status")?.textContent?.trim()).toBe("");
    writeText.mockRejectedValue(new Error("denied"));
    await fireEvent.click(get("copy")!);
    await settle();
    expect(get("status")?.textContent).toContain("Couldn't copy");
  });

  it("offers nothing to copy or save when nothing is there or nothing is ticked", async () => {
    const empty = open([]);
    expect(empty.get("empty")).toBeTruthy();
    expect((empty.get("copy") as HTMLButtonElement).disabled).toBe(true);
    expect((empty.get("save") as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    const { get } = open([NOTE]);
    await fireEvent.click(get("notes")!);
    expect(get("nothing-selected")).toBeTruthy();
    expect((get("save") as HTMLButtonElement).disabled).toBe(true);
  });

  it("tells an unnamed user how they are signed", () => {
    expect(open([PUBLIC], false, null).getByText(/signed "Reviewer"/)).toBeTruthy();
    cleanup();
    expect(open([PUBLIC]).queryByText(/signed "Reviewer"/)).toBeNull();
  });

  it("closes on Escape, but not while a save window is open", async () => {
    let finish: (v: unknown) => void = () => {};
    save.mockReturnValue(new Promise((r) => (finish = r)));
    const { get, onClose } = open([PUBLIC]);
    await fireEvent.click(get("save")!);
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    finish({ kind: "cancelled" });
    await settle();
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
