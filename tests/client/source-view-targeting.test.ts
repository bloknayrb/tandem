import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import SourceView from "../../src/client/editor/SourceView.svelte";
import { saveExactTarget } from "../../src/client/tabs/target-save";
import SourceViewCommandRegistryHarness from "./fixtures/SourceViewCommandRegistryHarness.svelte";

interface SourceCommands {
  documentId: string;
  save(intent: "save" | "save-as"): Promise<boolean>;
  exit(): Promise<void>;
}

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SourceView exact-document commands", () => {
  it("registers commands once when the parent stores them in reactive state", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ markdown: "# Original\n" })),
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
      .mockResolvedValueOnce(jsonResponse({ success: true }));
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

    resolveRaw(jsonResponse({ markdown: "# Original\n" }));
    await expect(savePromise).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith(target.id, "save", expect.any(Y.Doc));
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
      .mockResolvedValueOnce(jsonResponse({ markdown: "# Original\n" }))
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
      expect.stringContaining("Must be blocked"),
      expect.anything(),
    );
    const request = fetchMock.mock.calls[1][1] as RequestInit;
    expect(JSON.parse(String(request.body))).toEqual({
      documentId: "doc-a",
      markdown: "# Edited\n",
    });

    resolveCommit(jsonResponse({ success: true }));
    await expect(savePromise).resolves.toBe(true);
    expect(textarea.readOnly).toBe(false);
    expect(document.activeElement).toBe(textarea);
    expect(onSave).toHaveBeenCalledWith("doc-a", "save", expect.any(Y.Doc));
    expect(onDraftChange).toHaveBeenLastCalledWith("doc-a", "# Edited\n", false);
  });

  it("exposes a commit-aware exit command for palette and toolbar callers", async () => {
    let commands: SourceCommands | null = null;
    const onExit = vi.fn();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ markdown: "# Original\n" }))
      .mockResolvedValueOnce(jsonResponse({ success: true }));
    vi.stubGlobal("fetch", fetchMock);

    const { findByTestId } = render(SourceView, {
      props: {
        documentId: "palette-doc",
        ydoc: new Y.Doc(),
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

  /** A tab whose draft is only in the window, toggled out of source view at once. */
  function mountWithDraft(raw: Promise<Response>, ...draft: [string?]) {
    const commands: { current: SourceCommands | null } = { current: null };
    const onExit = vi.fn();
    const onSave = vi.fn(async () => true);
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => raw)
      .mockResolvedValue(jsonResponse({ success: true }));
    vi.stubGlobal("fetch", fetchMock);
    const view = render(SourceView, {
      props: {
        documentId: "draft-doc",
        ydoc: new Y.Doc(),
        initialDraft: draft.length === 0 ? "# Carried draft\n" : draft[0],
        onDraftChange: vi.fn(),
        onSave,
        onCommandsChange: (_documentId: string, next: SourceCommands | null) => {
          if (next) commands.current = next;
        },
        onExit,
      },
    });
    return { ...view, commands, onExit, onSave, fetchMock };
  }

  const reloadBody = (fetchMock: { mock: { calls: unknown[][] } }, call: number) =>
    JSON.parse(String((fetchMock.mock.calls[call][1] as RequestInit).body));
  const carried = { documentId: "draft-doc", markdown: "# Carried draft\n" };

  it("applies a carried draft when leaving before the source has loaded", async () => {
    // Never settles: leaving must not depend on it either.
    const { commands, onExit, fetchMock } = mountWithDraft(new Promise(() => {}));

    await commands.current!.exit();

    expect(reloadBody(fetchMock, 1)).toEqual(carried);
    expect(onExit).toHaveBeenCalledWith("draft-doc");
  });

  it("shows and applies a carried draft when the source can't be loaded", async () => {
    const { commands, onExit, fetchMock, findByTestId } = mountWithDraft(
      Promise.resolve(new Response("unavailable", { status: 503 })),
    );
    const textarea = (await findByTestId("source-view-textarea")) as HTMLTextAreaElement;
    expect(textarea.value).toBe("# Carried draft\n");
    expect(textarea.readOnly).toBe(false);

    fetchMock.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    await commands.current!.exit();
    expect(onExit).not.toHaveBeenCalled();
    await findByTestId("source-view-error");

    await commands.current!.exit();
    expect(reloadBody(fetchMock, 2)).toEqual(carried);
    expect(onExit).toHaveBeenCalledWith("draft-doc");
  });

  it("without a draft, a source that never arrived can be left and never replaces the document", async () => {
    const { commands, onExit, fetchMock, findByTestId } = mountWithDraft(
      Promise.resolve(new Response("unavailable", { status: 503 })),
      undefined,
    );
    const textarea = (await findByTestId("source-view-textarea")) as HTMLTextAreaElement;
    expect(textarea.readOnly).toBe(true);

    await commands.current!.exit();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledWith("draft-doc");
  });

  it("without a draft, leaving does not wait for a source that hangs", async () => {
    const { commands, onExit, fetchMock } = mountWithDraft(new Promise(() => {}), undefined);

    await commands.current!.exit();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledWith("draft-doc");
  });

  it("applies a draft that empties the document, though the source never arrived", async () => {
    const { commands, onExit, fetchMock, findByTestId } = mountWithDraft(
      Promise.resolve(new Response("unavailable", { status: 503 })),
      "",
    );
    await findByTestId("source-view-textarea");

    await commands.current!.exit();

    expect(reloadBody(fetchMock, 1)).toEqual({ documentId: "draft-doc", markdown: "" });
    expect(onExit).toHaveBeenCalledWith("draft-doc");
  });

  it("applies a saved draft once, and a source that arrives late does not undo that", async () => {
    let resolveRaw!: (response: Response) => void;
    const { commands, onExit, onSave, fetchMock, findByTestId } = mountWithDraft(
      new Promise<Response>((resolve) => {
        resolveRaw = resolve;
      }),
    );

    await expect(commands.current!.save("save")).resolves.toBe(true);
    expect(reloadBody(fetchMock, 1)).toEqual(carried);
    expect(onSave).toHaveBeenCalledTimes(1);

    resolveRaw(jsonResponse({ markdown: "# Original\n" }));
    const textarea = (await findByTestId("source-view-textarea")) as HTMLTextAreaElement;
    expect(textarea.value).toBe("# Carried draft\n");
    await commands.current!.exit();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onExit).toHaveBeenCalledWith("draft-doc");
  });

  it("a source that fails after the draft was applied reports nothing", async () => {
    let failRaw!: (reason: Error) => void;
    const { commands, findByTestId, queryByTestId } = mountWithDraft(
      new Promise<Response>((_resolve, reject) => {
        failRaw = reject;
      }),
    );
    await expect(commands.current!.save("save")).resolves.toBe(true);

    failRaw(new TypeError("Failed to fetch"));
    await findByTestId("source-view-textarea");

    expect(queryByTestId("source-view-error")).toBeNull();
  });

  it("a source that fails while the draft is being applied reports nothing", async () => {
    let failRaw!: (reason: Error) => void;
    const { commands, fetchMock, queryByTestId } = mountWithDraft(
      new Promise<Response>((_resolve, reject) => {
        failRaw = reject;
      }),
    );
    let applied!: (response: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          applied = resolve;
        }),
    );

    const saving = commands.current!.save("save");
    failRaw(new TypeError("Failed to fetch"));
    await vi.waitFor(() => expect(queryByTestId("source-view-error")).not.toBeNull());
    applied(jsonResponse({ success: true }));
    await expect(saving).resolves.toBe(true);

    await vi.waitFor(() => expect(queryByTestId("source-view-error")).toBeNull());
  });

  it("names the server when nothing answers", async () => {
    const { findByTestId } = mountWithDraft(Promise.reject(new TypeError("Failed to fetch")));

    const error = await findByTestId("source-view-error");
    expect(error.textContent).toContain("Tandem's server isn't answering.");
    expect(error.textContent).not.toContain("Failed to fetch");
  });

  it("does not blame the server for an error thrown by the save itself", async () => {
    const { commands, onSave, findByTestId } = mountWithDraft(new Promise(() => {}));
    onSave.mockRejectedValueOnce(new TypeError("a bug"));

    await expect(commands.current!.save("save")).resolves.toBe(false);

    expect((await findByTestId("source-view-error")).textContent).toContain("a bug");
  });

  it("leaves after a save that is still applying the text, without applying it twice", async () => {
    const { commands, onExit, fetchMock } = mountWithDraft(new Promise(() => {}));
    let applied!: (response: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          applied = resolve;
        }),
    );

    const saving = commands.current!.save("save");
    const exiting = commands.current!.exit();
    await Promise.resolve();
    expect(onExit).not.toHaveBeenCalled();
    applied(jsonResponse({ success: true }));
    await Promise.all([saving, exiting]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onExit).toHaveBeenCalledWith("draft-doc");
  });
});
