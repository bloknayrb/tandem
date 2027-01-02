import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import SourceView from "../../src/client/editor/SourceView.svelte";
import type { SourceDraft } from "../../src/client/editor/source-draft";
import { saveExactTarget } from "../../src/client/tabs/target-save";
import SourceViewCommandRegistryHarness from "./fixtures/SourceViewCommandRegistryHarness.svelte";

interface SourceCommands {
  documentId: string;
  save(intent: "save" | "save-as"): Promise<boolean>;
  exit(): Promise<void>;
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** A version of the document, as the server names one. */
const source = (markdown: string) => ({ markdown, revision: `rev of ${markdown}` });
const appliedAs = (markdown: string): Response =>
  jsonResponse({ success: true, ...source(markdown) });
const changedTo = (markdown: string): Response =>
  jsonResponse({ error: "DOCUMENT_CHANGED", message: "changed", ...source(markdown) }, 409);

const synced = () => ({ unsyncedChanges: 0, on: vi.fn(), off: vi.fn() });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SourceView exact-document commands", () => {
  it("registers commands once when the parent stores them in reactive state", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(source("# Original\n"))),
    );

    const { findByTestId } = render(SourceViewCommandRegistryHarness, {
      props: { documentId: "registered-source", ydoc: new Y.Doc() },
    });

    expect((await findByTestId("source-command-count")).textContent).toBe("1");
  });

  it("waits for a delayed inactive-tab source load before saving", async () => {
    let commands: SourceCommands | null = null;
    let resolveRaw!: (response: Response) => void;
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveRaw = resolve;
          }),
      )
      .mockResolvedValueOnce(appliedAs("# Original\n"));
    vi.stubGlobal("fetch", fetchMock);

    const target = { id: "inactive-source", generation: {} };
    const onSave = vi.fn(async () => true);
    const activateTarget = vi.fn();
    let settled = false;
    const savePromise = saveExactTarget({
      tabId: target.id,
      intent: "save" as const,
      resolveTarget: () => target,
      isSameTarget: (before, after) => before.generation === after.generation,
      isSourceView: () => true,
      activateTarget,
      afterActivate: async () => {
        render(SourceView, {
          props: {
            documentId: target.id,
            ydoc: new Y.Doc(),
            provider: synced(),
            onMerged: vi.fn(),
            onDraftChange: vi.fn(),
            onSave,
            onCommandsChange: (_documentId: string, next: SourceCommands | null) => {
              commands = next;
            },
            onExit: vi.fn(),
          },
        });
        await waitFor(() => expect(commands).not.toBeNull());
      },
      getSourceCommands: () => commands,
      saveCommitted: vi.fn(async () => true),
    }).then((result) => {
      settled = true;
      return result;
    });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(activateTarget).toHaveBeenCalledWith(target.id);
    expect(settled).toBe(false);
    expect(onSave).not.toHaveBeenCalled();

    resolveRaw(jsonResponse(source("# Original\n")));
    await expect(savePromise).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith(target.id, "save", expect.any(Y.Doc));
  });

  it("goes on saving after its tab was renamed or saved as another file", async () => {
    let commands: SourceCommands | null = null;
    const onSave = vi.fn(async () => true);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(source("a\n\nb\n")))
      .mockResolvedValueOnce(changedTo("a\n\nb by Claude\n"))
      .mockResolvedValueOnce(appliedAs("a by me\n\nb by Claude\n"));
    vi.stubGlobal("fetch", fetchMock);
    const props = {
      documentId: "renamed-source",
      ydoc: new Y.Doc(),
      provider: synced(),
      onMerged: vi.fn(),
      onDraftChange: vi.fn(),
      onSave,
      onCommandsChange: (_documentId: string, next: SourceCommands | null) => {
        commands = next;
      },
      onExit: vi.fn(),
    };
    const { findByTestId, rerender } = render(SourceView, { props });
    const box = (await findByTestId("source-view-textarea")) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe("a\n\nb\n"));

    // The tab object is replaced, and its connection is read from the new one.
    await rerender({ provider: synced() });
    await fireEvent.input(box, { target: { value: "a by me\n\nb\n" } });

    await expect(commands!.save("save")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(box.value).toBe("a by me\n\nb by Claude\n");
    await expect(commands!.save("save")).resolves.toBe(true);
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it("reports failure instead of saving when source initialization fails", async () => {
    let commands: SourceCommands | null = null;
    const onSave = vi.fn(async () => true);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("unavailable", { status: 503 })),
    );

    render(SourceView, {
      props: {
        documentId: "failed-source",
        ydoc: new Y.Doc(),
        provider: synced(),
        onMerged: vi.fn(),
        onDraftChange: vi.fn(),
        onSave,
        onCommandsChange: (_documentId: string, next: SourceCommands | null) => {
          commands = next;
        },
        onExit: vi.fn(),
      },
    });

    await waitFor(() => expect(commands).not.toBeNull());
    await expect(commands!.save("save")).resolves.toBe(false);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("keeps the mounted document ID through an async commit and save", async () => {
    let commands: SourceCommands | null = null;
    const onDraftChange = vi.fn();
    const onSave = vi.fn(async () => true);
    const onExit = vi.fn();
    let resolveCommit!: (response: Response) => void;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(source("# Original\n")))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveCommit = resolve;
          }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { findByTestId } = render(SourceView, {
      props: {
        documentId: "doc-a",
        ydoc: new Y.Doc(),
        provider: synced(),
        onMerged: vi.fn(),
        onDraftChange,
        onSave,
        onCommandsChange: (documentId: string, next: SourceCommands | null) => {
          expect(documentId).toBe("doc-a");
          commands = next;
        },
        onExit,
      },
    });

    const textarea = (await findByTestId("source-view-textarea")) as HTMLTextAreaElement;
    expect(textarea.value).toContain("Original");
    await fireEvent.input(textarea, { target: { value: "# Edited\n" } });
    textarea.focus();
    expect(document.activeElement).toBe(textarea);

    const savePromise = commands!.save("save");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(textarea.readOnly).toBe(true);
    expect(textarea.disabled).toBe(false);
    expect(textarea.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(textarea);

    await fireEvent.input(textarea, { target: { value: "# Must be blocked\n" } });
    expect(textarea.value).toBe("# Edited\n");
    expect(onDraftChange).not.toHaveBeenCalledWith(
      "doc-a",
      expect.objectContaining({ text: expect.stringContaining("Must be blocked") }),
    );
    const request = fetchMock.mock.calls[1][1] as RequestInit;
    expect(JSON.parse(String(request.body))).toEqual({
      documentId: "doc-a",
      markdown: "# Edited\n",
      revision: "rev of # Original\n",
    });

    resolveCommit(appliedAs("# Edited\n"));
    await expect(savePromise).resolves.toBe(true);
    expect(textarea.readOnly).toBe(false);
    expect(document.activeElement).toBe(textarea);
    expect(onSave).toHaveBeenCalledWith("doc-a", "save", expect.any(Y.Doc));
    expect(onDraftChange).toHaveBeenLastCalledWith("doc-a", null, "# Edited\n");
  });

  it("exposes a commit-aware exit command for palette and toolbar callers", async () => {
    let commands: SourceCommands | null = null;
    const onExit = vi.fn();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(source("# Original\n")))
      .mockResolvedValueOnce(appliedAs("# Palette commit\n"));
    vi.stubGlobal("fetch", fetchMock);

    const { findByTestId } = render(SourceView, {
      props: {
        documentId: "palette-doc",
        ydoc: new Y.Doc(),
        provider: synced(),
        onMerged: vi.fn(),
        onDraftChange: vi.fn(),
        onSave: vi.fn(async () => true),
        onCommandsChange: (_documentId: string, next: SourceCommands | null) => {
          commands = next;
        },
        onExit,
      },
    });

    const textarea = (await findByTestId("source-view-textarea")) as HTMLTextAreaElement;
    expect(textarea.value).toContain("Original");
    await fireEvent.input(textarea, { target: { value: "# Palette commit\n" } });
    await commands!.exit();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onExit).toHaveBeenCalledWith("palette-doc");
  });

  const BASE = "# Title\n\nOne.\n\nTwo.\n";
  const MINE = "# Title\n\nOne, mine.\n\nTwo.\n";
  const draftOf = (text: string): SourceDraft => ({ text, base: source(BASE) });

  /** A source view with its answers lined up, over a carried draft or (`null`) none. */
  function mount(draft: SourceDraft | null, ...answers: (Response | Promise<Response>)[]) {
    const commands: { current: SourceCommands | null } = { current: null };
    const calls = {
      onExit: vi.fn(),
      onSave: vi.fn(async () => true),
      onMerged: vi.fn(),
      onDraftChange: vi.fn(),
    };
    const fetchMock = vi.fn();
    for (const answer of answers) fetchMock.mockImplementationOnce(async () => answer);
    vi.stubGlobal("fetch", fetchMock);
    const provider = synced();
    const view = render(SourceView, {
      props: {
        documentId: "draft-doc",
        ydoc: new Y.Doc(),
        provider,
        initialDraft: draft ?? undefined,
        onCommandsChange: (_documentId: string, next: SourceCommands | null) => {
          if (next) commands.current = next;
        },
        ...calls,
      },
    });
    const box = async () =>
      (await view.findByTestId("source-view-textarea")) as HTMLTextAreaElement;
    const sent = (call: number) =>
      JSON.parse(String((fetchMock.mock.calls[call][1] as RequestInit).body));
    return { ...view, ...calls, commands, provider, fetchMock, box, sent };
  }

  /** An answer given by hand, to act while the request is out. */
  function pending() {
    let answer!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    return { response, answer };
  }

  describe("a carried draft", () => {
    it("is shown and applied from the version it was made from, reading nothing again", async () => {
      const { commands, onExit, fetchMock, box, sent } = mount(draftOf(MINE), appliedAs(MINE));
      expect((await box()).value).toBe(MINE);
      expect((await box()).readOnly).toBe(false);

      await commands.current!.exit();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sent(0)).toEqual({
        documentId: "draft-doc",
        markdown: MINE,
        revision: source(BASE).revision,
      });
      expect(onExit).toHaveBeenCalledWith("draft-doc");
    });

    it("is kept when it can't be applied, and applied on the next try", async () => {
      const { commands, onExit, findByTestId, sent, box } = mount(
        draftOf(MINE),
        new Response("unavailable", { status: 503 }),
        appliedAs(MINE),
      );
      await commands.current!.exit();
      expect(onExit).not.toHaveBeenCalled();
      await findByTestId("source-view-error");
      expect((await box()).value).toBe(MINE);

      await commands.current!.exit();
      expect(sent(1).markdown).toBe(MINE);
      expect(onExit).toHaveBeenCalledWith("draft-doc");
    });

    it("may empty the document", async () => {
      const { commands, onExit, sent } = mount(draftOf(""), appliedAs(""));
      await commands.current!.exit();
      expect(sent(0).markdown).toBe("");
      expect(onExit).toHaveBeenCalledWith("draft-doc");
    });

    it("is applied once by a save, then left without applying it again", async () => {
      const { commands, onExit, onSave, fetchMock } = mount(draftOf(MINE), appliedAs(MINE));
      await expect(commands.current!.save("save")).resolves.toBe(true);
      expect(onSave).toHaveBeenCalledTimes(1);
      await commands.current!.exit();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledWith("draft-doc");
    });
  });

  it("a source that never arrived can be left and never replaces the document", async () => {
    const { commands, onExit, fetchMock, box } = mount(
      null,
      new Response("unavailable", { status: 503 }),
    );
    expect((await box()).readOnly).toBe(true);
    await commands.current!.exit();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledWith("draft-doc");
  });

  it("leaving does not wait for a source that hangs", async () => {
    const { commands, onExit, fetchMock } = mount(null, new Promise<Response>(() => {}));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await commands.current!.exit();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledWith("draft-doc");
  });

  it("names the server when nothing answers", async () => {
    const { findByTestId, fetchMock } = mount(null);
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const error = await findByTestId("source-view-error");
    expect(error.textContent).toContain("Tandem's server isn't answering.");
    expect(error.textContent).not.toContain("Failed to fetch");
  });

  it("does not blame the server for an error thrown by the save itself", async () => {
    const { commands, onSave, findByTestId } = mount(draftOf(MINE), appliedAs(MINE));
    onSave.mockRejectedValueOnce(new TypeError("a bug"));
    await expect(commands.current!.save("save")).resolves.toBe(false);
    expect((await findByTestId("source-view-error")).textContent).toContain("a bug");
  });

  it("leaves after a save that is still applying the text, without applying it twice", async () => {
    const { response, answer } = pending();
    const { commands, onExit, fetchMock } = mount(draftOf(MINE), response);
    const saving = commands.current!.save("save");
    const exiting = commands.current!.exit();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(onExit).not.toHaveBeenCalled();
    answer(appliedAs(MINE));
    await Promise.all([saving, exiting]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledWith("draft-doc");
  });

  it("opened again while its text is being applied, goes on from what was applied", async () => {
    const { response, answer } = pending();
    const first = mount(draftOf("* one\n"), response);
    const saving = first.commands.current!.save("save");
    await vi.waitFor(() => expect(first.fetchMock).toHaveBeenCalledTimes(1));
    first.unmount();

    const { commands, box, fetchMock, sent, onExit } = mount(draftOf("* one\n"), appliedAs("x\n"));
    const textarea = await box();
    await vi.waitFor(() => expect(textarea.readOnly).toBe(true));
    answer(appliedAs("- one\n"));
    await saving;
    await vi.waitFor(() => expect(textarea.readOnly).toBe(false));
    expect(textarea.value).toBe("- one\n");

    await fireEvent.input(textarea, { target: { value: "- one\n\ntwo\n" } });
    await commands.current!.exit();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent(0).revision).toBe(source("- one\n").revision);
    expect(onExit).toHaveBeenCalledWith("draft-doc");
  });

  it("opened again while its text is being applied, applies it itself if that fails", async () => {
    const { response, answer } = pending();
    const first = mount(draftOf(MINE), response);
    const saving = first.commands.current!.save("save");
    await vi.waitFor(() => expect(first.fetchMock).toHaveBeenCalledTimes(1));
    first.unmount();

    const { commands, fetchMock, sent, onExit } = mount(draftOf(MINE), appliedAs(MINE));
    const exiting = commands.current!.exit();
    expect(fetchMock).not.toHaveBeenCalled();
    answer(new Response("unavailable", { status: 503 }));
    await Promise.all([saving, exiting]);
    expect(sent(0).markdown).toBe(MINE);
    expect(onExit).toHaveBeenCalledWith("draft-doc");
  });

  it("shows the text as Tandem writes it, with the caret beside the same words", async () => {
    const { commands, box } = mount(draftOf("* one\n\n\ntwo\n"), appliedAs("- one\n\ntwo\n"));
    const textarea = await box();
    textarea.setSelectionRange(9, 9); // after the "t" of "two"
    await commands.current!.save("save");
    expect(textarea.value).toBe("- one\n\ntwo\n");
    expect(textarea.value.slice(textarea.selectionStart)).toBe("wo\n");
  });

  describe("a document that changed meanwhile", () => {
    const THEIRS = "# Title\n\nOne.\n\nTwo, theirs.\n";
    const BOTH = "# Title\n\nOne, mine.\n\nTwo, theirs.\n";
    const CLASH = "# Title\n\nOne, theirs.\n\nTwo, theirs.\n";

    it("gets both sides' changes when they are apart, and the user is told", async () => {
      const { commands, onExit, onMerged, sent, queryByTestId } = mount(
        draftOf(MINE),
        changedTo(THEIRS),
        appliedAs(BOTH),
      );
      await commands.current!.exit();
      expect(sent(1)).toEqual({
        documentId: "draft-doc",
        markdown: BOTH,
        revision: source(THEIRS).revision,
      });
      expect(onMerged).toHaveBeenCalledWith("draft-doc");
      expect(onExit).toHaveBeenCalledWith("draft-doc");
      expect(queryByTestId("source-view-review")).toBeNull();
    });

    it("asks when both changed the same line, applying nothing until the user goes on", async () => {
      const { commands, onExit, onMerged, onDraftChange, fetchMock, sent, box, findByTestId } =
        mount(draftOf(MINE), changedTo(CLASH), appliedAs(BOTH));
      await commands.current!.exit();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onExit).not.toHaveBeenCalled();
      const panel = await findByTestId("source-view-review");
      expect(document.activeElement).toBe(panel);
      expect(panel.textContent).toContain("One, mine.");
      expect(panel.textContent).toContain("One, theirs.");
      expect((await box()).value).toBe(BOTH);
      // A tab switch must not lose the merge, nor the question.
      expect(onDraftChange).toHaveBeenLastCalledWith(
        "draft-doc",
        expect.objectContaining({ text: BOTH, base: source(CLASH), review: expect.anything() }),
      );

      await commands.current!.exit();
      expect(sent(1)).toMatchObject({ markdown: BOTH, revision: source(CLASH).revision });
      expect(onExit).toHaveBeenCalledWith("draft-doc");
      // Already told.
      expect(onMerged).not.toHaveBeenCalled();
    });

    it("can take the document's text there and back, keeping what was typed since", async () => {
      const { commands, box, findByTestId } = mount(draftOf(MINE), changedTo(CLASH));
      await commands.current!.exit();
      const textarea = await box();
      const typed = (text: string) => `${text}\nMore.\n`;
      await fireEvent.input(textarea, { target: { value: typed(BOTH) } });

      const button = await findByTestId("source-view-switch-side-btn");
      await fireEvent.click(button);
      expect(textarea.value).toBe(typed(CLASH));
      expect(button.textContent).toContain("my text");

      await fireEvent.click(button);
      expect(textarea.value).toBe(typed(BOTH));
    });

    it("takes the document's text where the user typed too, and gives theirs back", async () => {
      const { commands, box, findByTestId } = mount(draftOf(MINE), changedTo(CLASH));
      await commands.current!.exit();
      const textarea = await box();
      const typed = BOTH.replace("One, mine.", "One, mine and more.");
      await fireEvent.input(textarea, { target: { value: typed } });

      const button = await findByTestId("source-view-switch-side-btn");
      await fireEvent.click(button);
      expect(textarea.value).toBe(CLASH);
      // The list shows the two as they read now, and only the place they differ in.
      const shown = (await findByTestId("source-view-review")).querySelectorAll("pre");
      expect([...shown].map((side) => side.textContent)).toEqual([
        "One, mine and more.",
        "One, theirs.",
      ]);
      await fireEvent.click(button);
      expect(textarea.value).toBe(typed);
    });

    it("leaving during a save that ends in a question shows the question", async () => {
      const { response, answer } = pending();
      const { commands, onExit, fetchMock, findByTestId } = mount(draftOf(MINE), response);
      const saving = commands.current!.save("save");
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const exiting = commands.current!.exit();
      answer(changedTo(CLASH));
      await Promise.all([saving, exiting]);
      await findByTestId("source-view-review");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onExit).not.toHaveBeenCalled();
    });

    it("keeps the question while the box matches the document, and drops it on leaving", async () => {
      const { commands, onExit, onDraftChange, fetchMock, box, queryByTestId } = mount(
        draftOf(MINE),
        changedTo(CLASH),
      );
      await commands.current!.exit();
      await fireEvent.input(await box(), { target: { value: CLASH } });
      expect(onDraftChange).toHaveBeenLastCalledWith(
        "draft-doc",
        expect.objectContaining({ text: CLASH, review: expect.anything() }),
      );
      await commands.current!.save("save");
      expect(queryByTestId("source-view-review")).toBeNull();
      expect(onDraftChange).toHaveBeenLastCalledWith("draft-doc", null);
      await commands.current!.exit();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledWith("draft-doc");
    });

    it("shows a merge that may read differently, rather than apply it unseen", async () => {
      const fenced = `${BASE}\n\`\`\`\ncode\n\`\`\`\n`;
      const { commands, onExit, fetchMock, findByTestId, queryByTestId } = mount(
        draftOf(MINE),
        changedTo(fenced),
      );
      await commands.current!.exit();
      expect((await findByTestId("source-view-review")).textContent).toContain("code fence");
      expect(queryByTestId("source-view-switch-side-btn")).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onExit).not.toHaveBeenCalled();
    });

    it("gives up when it changes under every try, with the user's text as it was", async () => {
      const { commands, onExit, fetchMock, box, findByTestId } = mount(
        draftOf(MINE),
        changedTo(`${BASE}\na\n`),
        changedTo(`${BASE}\nab\n`),
        changedTo(`${BASE}\nabc\n`),
      );
      await commands.current!.exit();
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect((await findByTestId("source-view-error")).textContent).toContain(
        "Nothing was applied",
      );
      expect((await box()).value).toBe(MINE);
      expect(onExit).not.toHaveBeenCalled();
    });

    it("does not merge on another refusal, and leaves for the question about the file", async () => {
      const refused = () =>
        jsonResponse({ error: "EXTERNAL_CONFLICT", message: "on disk", ...source(THEIRS) }, 409);
      const { commands, onExit, onSave, onDraftChange, fetchMock, findByTestId } = mount(
        draftOf(MINE),
        refused(),
        refused(),
      );
      await expect(commands.current!.save("save")).resolves.toBe(false);
      expect(onSave).not.toHaveBeenCalled();
      expect((await findByTestId("source-view-error")).textContent).toContain("on disk");
      expect(onExit).not.toHaveBeenCalled();

      await commands.current!.exit();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(onExit).toHaveBeenCalledWith("draft-doc", "keep-draft");
      expect(onDraftChange).not.toHaveBeenCalled();
    });

    it("says when it opens with edits kept from before the file changed, and can discard them", async () => {
      const { commands, onExit, onDraftChange, fetchMock, findByTestId, queryByTestId } = mount(
        { ...draftOf(MINE), kept: true },
        jsonResponse(source("# From the file\n")),
      );
      expect((await findByTestId("source-view-kept")).textContent).toContain("aren't applied yet");

      await fireEvent.click(await findByTestId("source-view-discard-btn"));
      await waitFor(async () =>
        expect(((await findByTestId("source-view-textarea")) as HTMLTextAreaElement).value).toBe(
          "# From the file\n",
        ),
      );
      expect(onDraftChange).toHaveBeenCalledWith("draft-doc", null);
      expect(queryByTestId("source-view-kept")).toBeNull();

      await commands.current!.exit();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledWith("draft-doc");
    });

    it("takes an old refusal and the offer to discard away with the kept edits", async () => {
      const refused = jsonResponse({ error: "EXTERNAL_CONFLICT", message: "on disk" }, 409);
      const { commands, box, findByTestId, queryByTestId } = mount(
        { ...draftOf(MINE), kept: true },
        refused,
        jsonResponse(source("# From the file\n")),
      );
      await expect(commands.current!.save("save")).resolves.toBe(false);
      await findByTestId("source-view-error");

      await fireEvent.click(await findByTestId("source-view-discard-btn"));
      await waitFor(async () => expect((await box()).value).toBe("# From the file\n"));
      expect(queryByTestId("source-view-error")).toBeNull();
    });

    it("shows no old text when kept edits are discarded and the document can't be read", async () => {
      const { box, findByTestId } = mount(
        { ...draftOf(MINE), kept: true },
        jsonResponse({ error: "BUSY", message: "Busy." }, 503),
      );
      await fireEvent.click(await findByTestId("source-view-discard-btn"));
      expect((await findByTestId("source-view-error")).textContent).toContain("Busy.");
      expect((await box()).value).toBe("");
      expect((await box()).readOnly).toBe(true);
    });

    it("stops offering to discard kept edits once they are typed away", async () => {
      const draft = { ...draftOf(MINE), kept: true };
      const { box, queryByTestId } = mount(draft);
      expect(queryByTestId("source-view-kept")).not.toBeNull();
      await fireEvent.input(await box(), { target: { value: draft.base.markdown } });
      expect(queryByTestId("source-view-kept")).toBeNull();
    });

    it("goes on offering to discard kept edits while they are typed in, until applied", async () => {
      const { commands, onDraftChange, findByTestId, queryByTestId } = mount(
        { ...draftOf(MINE), kept: true },
        appliedAs(`${MINE}more`),
      );
      await fireEvent.input(await findByTestId("source-view-textarea"), {
        target: { value: `${MINE}more` },
      });
      expect(onDraftChange.mock.lastCall?.[1]).toMatchObject({ text: `${MINE}more`, kept: true });
      await expect(commands.current!.save("save")).resolves.toBe(true);
      expect(queryByTestId("source-view-kept")).toBeNull();
    });

    it("waits for this window's own edits, and applies nothing if they don't get there", async () => {
      vi.useFakeTimers();
      try {
        const { commands, provider, fetchMock, onExit, container } = mount(draftOf(MINE));
        provider.unsyncedChanges = 1;
        const exiting = commands.current!.exit();
        await vi.advanceTimersByTimeAsync(5000);
        await exiting;
        expect(fetchMock).not.toHaveBeenCalled();
        expect(onExit).not.toHaveBeenCalled();
        expect(container.textContent).toContain("haven't reached Tandem's server");
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ["applied", () => appliedAs(MINE)],
      ["asked to merge", () => changedTo(THEIRS)],
    ])("a view closed before it was %s leaves the tab's next one alone", async (_name, reply) => {
      const { response, answer } = pending();
      const { commands, onExit, onDraftChange, fetchMock, unmount } = mount(
        draftOf(MINE),
        response,
      );
      const exiting = commands.current!.exit();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      unmount();
      answer(reply());
      await exiting;

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onExit).not.toHaveBeenCalled();
      // Clears the draft only while it is still the text that was sent.
      for (const call of onDraftChange.mock.calls) expect(call).toEqual(["draft-doc", null, MINE]);
    });
  });
});
