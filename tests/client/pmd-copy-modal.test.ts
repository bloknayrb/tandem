// @vitest-environment happy-dom

/**
 * PmdCopyModal: it describes the copy the server holds, asks for another
 * whenever a choice changes, and saves only the one it described.
 */

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import PmdCopyModal from "../../src/client/components/PmdCopyModal.svelte";
import type { CopyRequest, SaveCopyOutcome } from "../../src/client/utils/pmd-copy";
import { Y_MAP_DOCUMENT_META, Y_MAP_EXTERNAL_CONFLICT } from "../../src/shared/constants";
import { withBrowser } from "../../src/shared/origins";
import type { PreparedCopy } from "../../src/shared/pmd/copy";

const { prepare, save } = vi.hoisted(() => ({
  prepare: vi.fn<(r: CopyRequest, s: AbortSignal) => Promise<PreparedCopy | string>>(),
  save: vi.fn<(token: string) => Promise<SaveCopyOutcome>>(),
}));
vi.mock(import("../../src/client/utils/pmd-copy"), async (real) => ({
  ...(await real()),
  preparePmdCopy: prepare,
  savePmdCopy: save,
}));

const copy = (over: Partial<PreparedCopy> = {}): PreparedCopy => ({
  token: "t1",
  fileName: "plan.pmd",
  report: { changes: {}, properties: [], boxes: 0, pictures: { packed: 0, left: [] } },
  included: [],
  pages: { count: 3, wideTables: 0, wideLines: 0 },
  ...over,
});
const PICTURE = { included: [{ file: "photo.jpg", bytes: 2048 }] };

async function settle() {
  await new Promise((r) => setTimeout(r, 0));
  await tick();
}

function open(ydoc = new Y.Doc()) {
  const onClose = vi.fn();
  const onSaved = vi.fn();
  const onProblem = vi.fn();
  const r = render(PmdCopyModal, {
    props: { documentId: "d", fileName: "plan.md", ydoc, onClose, onSaved, onProblem },
  });
  const get = (id: string) =>
    r.container.querySelector<HTMLElement>(`[data-testid='pmd-copy-${id}']`);
  const button = (id: string) => get(id) as HTMLButtonElement;
  return { ...r, onClose, onSaved, onProblem, get, button };
}

beforeEach(() => {
  prepare.mockReset().mockResolvedValue(copy());
  save.mockReset().mockResolvedValue({ kind: "saved", fileName: "plan-1.pmd" });
});
afterEach(cleanup);

describe("PmdCopyModal", () => {
  it("offers Save only once a copy is made, and says where it goes", async () => {
    const { get, button } = open();
    expect(get("making")).not.toBeNull();
    expect(button("save").disabled).toBe(true);
    await settle();
    expect(get("report")?.textContent).toContain("3 pages.");
    expect(get("report")?.textContent).toContain("plan.pmd");
    expect(button("save").disabled).toBe(false);
  });

  it("saves the copy it described, and closes", async () => {
    const { button, onClose, onSaved } = open();
    await settle();
    await fireEvent.click(button("save"));
    await settle();
    expect(save).toHaveBeenCalledExactlyOnceWith("t1");
    expect(onSaved).toHaveBeenCalledExactlyOnceWith("plan-1.pmd");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("drops the copy for another when a choice changes, whichever answer is last", async () => {
    let first!: (c: PreparedCopy) => void;
    prepare.mockReturnValueOnce(new Promise((r) => (first = r)));
    const { get, button } = open();
    await tick();
    const [request, signal] = prepare.mock.calls[0];
    const other = request.pageSize === "a4" ? "letter" : "a4";
    prepare.mockResolvedValueOnce(
      copy({ token: "t2", pages: { count: 9, wideTables: 0, wideLines: 0 } }),
    );
    await fireEvent.click(get(`size-${other}`) as HTMLElement);
    expect(signal.aborted).toBe(true);
    expect(prepare.mock.calls[1][0].pageSize).toBe(other);
    await settle();
    first(copy());
    await settle();
    expect(get("report")?.textContent).toContain("9 pages.");
    await fireEvent.click(button("save"));
    expect(save).toHaveBeenCalledWith("t2");
  });

  it("offers to leave the pictures out, and to put them back", async () => {
    let remade!: (c: PreparedCopy) => void;
    prepare
      .mockResolvedValueOnce(copy(PICTURE))
      .mockReturnValueOnce(new Promise((r) => (remade = r)));
    const { get } = open();
    await settle();
    expect(get("pictures-in")?.textContent).toContain("photo.jpg");
    const box = get("pictures") as HTMLInputElement;
    box.focus();
    await fireEvent.click(box);
    expect(prepare.mock.calls[1][0].pictures).toBe(false);
    // Still there, and still focused, while the copy is made again.
    expect(get("making")).not.toBeNull();
    expect(document.activeElement).toBe(box);
    remade(copy());
    await settle();
    expect(get("pictures-in")).toBeNull();
    expect((get("pictures") as HTMLInputElement).checked).toBe(false);
  });

  it("has no picture choice in a document without any", async () => {
    const { get } = open();
    await settle();
    expect(get("pictures")).toBeNull();
  });

  it("makes an expired copy again instead of saving something the user hasn't seen", async () => {
    save.mockResolvedValueOnce({ kind: "again", message: "It had expired." });
    const { get, button, onSaved, onClose } = open();
    await settle();
    prepare.mockResolvedValueOnce(copy({ token: "t2" }));
    await fireEvent.click(button("save"));
    await settle();
    expect(get("status")?.textContent).toContain("expired");
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await fireEvent.click(button("save"));
    expect(save).toHaveBeenLastCalledWith("t2");
  });

  it("doesn't say a copy was made again when it couldn't be", async () => {
    save.mockResolvedValueOnce({ kind: "again", message: "It had expired." });
    const { get, button } = open();
    await settle();
    prepare.mockResolvedValueOnce("Tandem couldn't make this copy.");
    await fireEvent.click(button("save"));
    await settle();
    expect(get("status")?.textContent?.trim()).toBe("");
    expect(get("live")?.textContent).toContain("couldn't make");
    await fireEvent.click(button("again"));
    await settle();
    expect(get("status")?.textContent?.trim()).toBe("");
  });

  it("has only Close left once a copy is saved that would not open", async () => {
    save.mockResolvedValueOnce({ kind: "unopened", fileName: "plan-2.pmd" });
    const { get, button, onSaved, onClose } = open();
    await settle();
    await fireEvent.click(button("save"));
    await settle();
    expect(get("unopened")?.textContent).toContain("saved as plan-2.pmd");
    expect(get("save")).toBeNull();
    expect(document.activeElement).toBe(button("done"));
    expect(onSaved).not.toHaveBeenCalled();
    await fireEvent.click(button("done"));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps the window and the copy when the write fails", async () => {
    save.mockResolvedValueOnce({ kind: "failed", message: "The disk is full." });
    const { get, button, onClose } = open();
    await settle();
    await fireEvent.click(button("save"));
    await settle();
    expect(get("status")?.textContent).toContain("The disk is full.");
    expect(onClose).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledOnce();
    expect(button("save").disabled).toBe(false);
    expect(document.activeElement).toBe(button("save"));
  });

  it("offers another try when no copy could be made", async () => {
    prepare.mockResolvedValueOnce("Tandem couldn't make this copy.");
    const { get, button } = open();
    await settle();
    expect(get("failure")?.textContent).toContain("couldn't make");
    expect(get("save")).toBeNull();
    button("again").focus();
    await fireEvent.click(button("again"));
    expect(document.activeElement).toBe(get("modal"));
    await settle();
    expect(get("report")).not.toBeNull();
  });

  it("ends the work when it closes, and can't be closed mid-save", async () => {
    let done!: (o: SaveCopyOutcome) => void;
    save.mockReturnValueOnce(new Promise((r) => (done = r)));
    const { button, onClose, unmount } = open();
    await settle();
    await fireEvent.click(button("save"));
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(button("cancel").disabled).toBe(true);
    done({ kind: "failed", message: "no" });
    await settle();
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    unmount();
    expect(prepare.mock.calls[0][1].aborted).toBe(true);
  });

  it("still says so when its tab closed during the save", async () => {
    let done!: (o: SaveCopyOutcome) => void;
    save.mockReturnValueOnce(new Promise((r) => (done = r)));
    const { button, onClose, onSaved, unmount } = open();
    await settle();
    await fireEvent.click(button("save"));
    unmount();
    done({ kind: "saved", fileName: "plan.pmd" });
    await settle();
    expect(onSaved).toHaveBeenCalledOnce();
    // Another window may be open by now, and that callback closes whichever is.
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: "failed", message: "The disk is full." }, "The disk is full."],
    [{ kind: "again", message: "Check it, then press Save copy." }, "wasn't saved"],
    [{ kind: "unopened", fileName: "plan.pmd" }, "saved as plan.pmd"],
  ] as const)("says what went wrong after its tab closed: %j", async (outcome, words) => {
    let done!: (o: SaveCopyOutcome) => void;
    save.mockReturnValueOnce(new Promise((r) => (done = r)));
    const { button, onProblem, unmount } = open();
    await settle();
    await fireEvent.click(button("save"));
    unmount();
    done(outcome);
    await settle();
    expect(onProblem).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(words));
  });

  it("says it copies the screen when the file on disk has changed too", async () => {
    const ydoc = new Y.Doc();
    withBrowser(ydoc, () =>
      ydoc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_EXTERNAL_CONFLICT, { detectedAt: 1 }),
    );
    const { get } = open(ydoc);
    await tick();
    expect(get("conflict")).not.toBeNull();
    withBrowser(ydoc, () => ydoc.getMap(Y_MAP_DOCUMENT_META).delete(Y_MAP_EXTERNAL_CONFLICT));
    await tick();
    expect(get("conflict")).toBeNull();
    cleanup();
    expect(open().get("conflict")).toBeNull();
  });
});
