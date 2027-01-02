/**
 * What the source view does for a `.pmd` only: its own routes, and the line
 * under the text that names what stops its pages. And Discard, for both formats.
 */
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import SourceView from "../../src/client/editor/SourceView.svelte";
import { confirmDialog } from "../../src/client/utils/confirm.js";

vi.mock("../../src/client/utils/confirm.js", () => ({ confirmDialog: vi.fn(async () => true) }));

const TEXT = "One.\n\nTwo.\n\nThree.";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** The server: every request it got, and its answer to a check, which a test may change. */
let asked: { path: string; method: string; body: Record<string, unknown> }[];
let problemsIn: (text: string) => object | Promise<object>;
beforeEach(() => {
  asked = [];
  problemsIn = () => ({ problems: [], carriesFonts: false });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://127.0.0.1").pathname;
      const body = JSON.parse(String(init?.body ?? "{}"));
      asked.push({ path, method: init?.method ?? "GET", body });
      if (path.endsWith("/check")) return json(await problemsIn(body.markdown));
      const markdown = body.markdown ?? TEXT;
      return json({ success: true, markdown, revision: `rev of ${markdown}` });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.mocked(confirmDialog).mockClear();
});

async function view(format?: string) {
  const props = {
    documentId: "doc",
    format,
    ydoc: new Y.Doc(),
    provider: { unsyncedChanges: 0, on: vi.fn(), off: vi.fn() },
    onDraftChange: vi.fn(),
    onSave: vi.fn(async () => true),
    onCommandsChange: vi.fn(),
    onExit: vi.fn(),
    onMerged: vi.fn(),
  };
  const ui = render(SourceView, { props });
  const box = (await ui.findByTestId("source-view-textarea")) as HTMLTextAreaElement;
  return { ...ui, props, box };
}
const checks = () => asked.filter((a) => a.path.endsWith("/check"));
const unclosed = (line: number) => ({
  carriesFonts: false,
  problems: [{ code: "unclosed-directive", message: "", line }],
});

describe("a .pmd's source", () => {
  it("is read and applied on its own routes", async () => {
    const { box, getByTestId, props } = await view("pmd");
    await fireEvent.input(box, { target: { value: "New." } });
    await fireEvent.click(getByTestId("source-view-exit-btn"));
    await waitFor(() => expect(props.onExit).toHaveBeenCalled());
    const own = asked.filter((a) => !a.path.endsWith("/check"));
    expect(own.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "GET /api/pmd/source",
      "POST /api/pmd/source",
    ]);
  });

  it("says what stops the pages, and puts the caret on its line", async () => {
    problemsIn = () => unclosed(3);
    const { box, findByTestId } = await view("pmd");
    const go = await findByTestId("source-view-problem-go", {}, { timeout: 3000 });
    expect((await findByTestId("source-view-problem")).textContent).toMatch(/never closed/);
    await fireEvent.click(go);
    expect(document.activeElement).toBe(box);
    expect([box.selectionStart, box.selectionEnd]).toEqual([6, 6]);
  });

  it("says instead what Tandem will do about one an apply corrects", async () => {
    problemsIn = () => ({ ...unclosed(3), mended: true });
    const { findByTestId } = await view("pmd");
    const line = await findByTestId("source-view-problem", {}, { timeout: 3000 });
    expect(line.textContent).toMatch(/Tandem will choose where it ends/);
    expect(line.textContent).not.toMatch(/can't be laid out/);
  });

  it("names no line once the text has changed, until it is checked again", {
    timeout: 15_000,
  }, async () => {
    problemsIn = () => unclosed(3);
    const { box, findByTestId, queryByTestId } = await view("pmd");
    await findByTestId("source-view-problem-go", {}, { timeout: 3000 });
    problemsIn = (text) => unclosed(text.split("\n").length);
    await fireEvent.input(box, { target: { value: `Zero.\n\n${TEXT}` } });
    expect(queryByTestId("source-view-problem-go")).toBeNull();
    await waitFor(
      () => expect(queryByTestId("source-view-problem-go")?.textContent).toMatch(/line 7/),
      { timeout: 8000 },
    );
  });

  it("asks one check at a time, then one for the text as it is by then", async () => {
    let answer: (check: object) => void = () => {};
    problemsIn = () => new Promise((resolve) => (answer = resolve));
    const { box } = await view("pmd");
    await waitFor(() => expect(checks()).toHaveLength(1), { timeout: 3000 });
    await fireEvent.input(box, { target: { value: "a" } });
    await fireEvent.input(box, { target: { value: "ab" } });
    await new Promise((r) => setTimeout(r, 900));
    expect(checks()).toHaveLength(1);
    answer({ problems: [], carriesFonts: false });
    await waitFor(() => expect(checks()).toHaveLength(2), { timeout: 3000 });
    expect(checks()[1].body.markdown).toBe("ab");
  });

  it("keeps what it said when a check can't be made, and asks again", async () => {
    problemsIn = () => unclosed(3);
    const { box, findByTestId, queryByTestId } = await view("pmd");
    await findByTestId("source-view-problem", {}, { timeout: 3000 });
    vi.useFakeTimers();
    try {
      problemsIn = () => ({ problems: [], carriesFonts: true, unchecked: true });
      await fireEvent.input(box, { target: { value: `${TEXT}!` } });
      // Longer than for other text: a box is never closed while it is typed.
      await vi.advanceTimersByTimeAsync(1000);
      expect(checks()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1600);
      expect(checks()).toHaveLength(2);
      expect(queryByTestId("source-view-problem")).not.toBeNull();
      problemsIn = () => ({ problems: [], carriesFonts: true });
      await vi.advanceTimersByTimeAsync(5000);
      expect(checks()).toHaveLength(3);
      expect(queryByTestId("source-view-problem")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes on asking again for new text after giving up on the last", async () => {
    problemsIn = () => ({ problems: [], carriesFonts: true, unchecked: true });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { box } = await view("pmd");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(checks()).toHaveLength(5);
      await fireEvent.input(box, { target: { value: "New." } });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(checks()).toHaveLength(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says nothing when the check could not be made", async () => {
    problemsIn = () => ({ ...unclosed(3), unchecked: true });
    const { queryByTestId } = await view("pmd");
    await waitFor(() => expect(checks()).toHaveLength(1), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 50));
    expect(queryByTestId("source-view-problem")).toBeNull();
  });
});

it("a .md's source is never checked for pages", async () => {
  await view();
  await new Promise((r) => setTimeout(r, 900));
  expect(asked.map((a) => a.path)).toEqual(["/api/document/raw"]);
});

describe("Discard changes", () => {
  it("is there only while there are some, and puts the document's text back", async () => {
    const { box, queryByTestId, findByTestId, props } = await view("pmd");
    expect(queryByTestId("source-view-discard-btn")).toBeNull();
    await fireEvent.input(box, { target: { value: "Gone wrong." } });
    await fireEvent.click(await findByTestId("source-view-discard-btn"));
    await waitFor(async () =>
      expect(((await findByTestId("source-view-textarea")) as HTMLTextAreaElement).value).toBe(
        TEXT,
      ),
    );
    expect(props.onDraftChange).toHaveBeenLastCalledWith("doc", null);
    expect(asked.some((a) => a.method === "POST" && !a.path.endsWith("/check"))).toBe(false);
  });

  it("still puts back the text it had when the document can't be read, and the view goes on", async () => {
    const { box, getByTestId, findByTestId, props } = await view("pmd");
    await fireEvent.input(box, { target: { value: "Gone wrong." } });
    vi.mocked(fetch).mockResolvedValueOnce(json({ error: "BUSY", message: "Busy." }, 503));
    await fireEvent.click(await findByTestId("source-view-discard-btn"));
    await waitFor(() => expect(box.value).toBe(TEXT));
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(box.readOnly).toBe(false);
    expect(getByTestId("source-view-error").textContent).toMatch(/couldn't read it again\. Busy\./);
    await fireEvent.click(getByTestId("source-view-exit-btn"));
    await waitFor(() => expect(props.onExit).toHaveBeenCalled());
  });

  it("has dropped them before the document is read, for a save or a tab switch meanwhile", async () => {
    const { box, findByTestId, props, unmount } = await view("pmd");
    await fireEvent.input(box, { target: { value: "Gone wrong." } });
    let answer: (r: Response) => void = () => {};
    vi.mocked(fetch).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await fireEvent.click(await findByTestId("source-view-discard-btn"));
    await waitFor(() => expect(props.onDraftChange).toHaveBeenLastCalledWith("doc", null));
    const saving = props.onCommandsChange.mock.calls[0][1].save("save");
    unmount();
    answer(json({ markdown: TEXT, revision: "r" }));
    await saving;
    expect(asked.some((a) => a.method === "POST" && !a.path.endsWith("/check"))).toBe(false);
  });

  it("keeps them when the user says no", async () => {
    vi.mocked(confirmDialog).mockResolvedValueOnce(false);
    const { box, findByTestId } = await view("pmd");
    await fireEvent.input(box, { target: { value: "Still mine." } });
    await fireEvent.click(await findByTestId("source-view-discard-btn"));
    await new Promise((r) => setTimeout(r, 20));
    expect(box.value).toBe("Still mine.");
  });
});
