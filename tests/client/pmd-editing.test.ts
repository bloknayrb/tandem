import { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { makeEditorProps } from "../../src/client/editor/editor-props";
import {
  PMD_UNSUPPORTED_MARKS,
  PmdMarksExtension,
} from "../../src/client/editor/extensions/pmd-marks";
import { filterSlashCommands } from "../../src/client/editor/slash-menu";
import {
  closeAndDrop,
  confirmCloseWithUnsavedEdits,
  reportCloseResult,
} from "../../src/client/hooks/close-confirm";
import {
  Y_MAP_DIRTY,
  Y_MAP_DOCUMENT_META,
  Y_MAP_EXTERNAL_CONFLICT,
  Y_MAP_READ_ONLY_FILE,
} from "../../src/shared/constants";

/**
 * The editor's `.pmd` gating (PR 2): the marks Portable Markdown 0.1 has no
 * syntax for, the slash menu, and the close confirmation. Each
 * case has a non-`.pmd` control, because every rule here must be inert for
 * every other format.
 */

const editors: Editor[] = [];

function makeEditor(format: string | undefined, content = "<p>Hello world</p>") {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    content,
    extensions: [
      ...buildSchemaExtensions(),
      PmdMarksExtension.configure({ getFormat: () => format }),
    ],
  });
  editors.push(editor);
  return editor;
}

function markNames(editor: Editor): string[] {
  const names = new Set<string>();
  editor.state.doc.descendants((n) => {
    for (const m of n.marks) names.add(m.type.name);
  });
  return [...names];
}

afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

describe("PmdMarksExtension", () => {
  it.each([...PMD_UNSUPPORTED_MARKS])("removes %s added to a .pmd document", (name) => {
    const editor = makeEditor("pmd");
    const type = editor.schema.marks[name];
    expect(type, `${name} is in the editor schema`).toBeDefined();
    editor.view.dispatch(editor.state.tr.addMark(1, 6, type!.create()));
    expect(markNames(editor)).not.toContain(name);
  });

  it("keeps the same marks on a Markdown document", () => {
    const editor = makeEditor("md");
    editor.view.dispatch(editor.state.tr.addMark(1, 6, editor.schema.marks.underline.create()));
    expect(markNames(editor)).toContain("underline");
  });

  it.each(["bold", "strike"])("keeps a mark PMD has (%s) on a .pmd document", (name) => {
    const editor = makeEditor("pmd");
    editor.view.dispatch(editor.state.tr.addMark(1, 6, editor.schema.marks[name]!.create()));
    expect(markNames(editor)).toContain(name);
  });

  it("removes an underline carried in by inserted content", () => {
    const editor = makeEditor("pmd");
    editor.commands.insertContentAt(1, "<u>gone</u> ");
    expect(editor.state.doc.textContent).toContain("gone");
    expect(markNames(editor)).not.toContain("underline");
  });

  it("keeps struck text carried in by inserted content (PMD has ~~x~~)", () => {
    const editor = makeEditor("pmd");
    editor.commands.insertContentAt(1, "<s>kept</s> ");
    expect(markNames(editor)).toContain("strike");
  });

  it.each([
    ["pmd", [false]],
    ["md", [false]],
  ])("a pasted checklist item on %s keeps checked as %j", (format, expected) => {
    const editor = makeEditor(format);
    editor.commands.insertContent('<ul><li data-checked="false"><p>buy milk</p></li></ul>');
    const checked: unknown[] = [];
    editor.state.doc.descendants((n) => {
      if (n.type.name === "listItem" && n.attrs.checked != null) checked.push(n.attrs.checked);
    });
    expect(checked).toEqual(expected);
  });

  it.each([["==draft=", "=", "==draft=="]])(
    "keeps typed %s%s as typed on .pmd (the plugin runs before the input rule)",
    (typed, last, want) => {
      const editor = makeEditor("pmd", `<p>${typed}</p>`);
      const view = editor.view;
      const end = view.state.doc.content.size - 1;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, end)));
      // The same entry point a keystroke takes: the first plugin to claim it wins.
      const handled = view.someProp("handleTextInput", (f) =>
        f(view, end, end, last, () => view.state.tr),
      );
      expect(handled).toBe(true);
      expect(editor.getText()).toBe(want);
      expect(markNames(editor)).toEqual([]);
    },
  );

  it("leaves typing over a raw seam to the raw join guard", () => {
    const editor = makeEditor("pmd", {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "a ==x=" }] },
        {
          type: "paragraph",
          attrs: { markdownRaw: true },
          content: [{ type: "text", text: "::: note" }],
        },
      ],
    } as unknown as string);
    const view = editor.view;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 7, 12)));
    view.someProp("handleTextInput", (f) => f(view, 7, 12, "=", () => view.state.tr));
    expect(view.state.doc.child(0).textContent).toBe("a ==x==");
    expect(view.state.doc.child(1).textContent).toBe(" note");
    expect(view.state.doc.child(1).attrs.markdownRaw).toBe(true);
  });

  it.each(["md", "pmd"])("lets typed ~~draft~~ become strike on %s", (format) => {
    const editor = makeEditor(format, "<p>~~draft~</p>");
    const view = editor.view;
    const end = view.state.doc.content.size - 1;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, end)));
    view.someProp("handleTextInput", (f) => f(view, end, end, "~", () => view.state.tr));
    expect(editor.getText()).toBe("draft");
    expect(markNames(editor)).toContain("strike");
  });
});

describe("a raw block in a .pmd (saved as its plain text)", () => {
  const raw = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        attrs: { markdownHtml: true },
        content: [{ type: "text", text: "| a |" }],
      },
    ],
  };

  function typeText(editor: Editor, text: string) {
    for (const ch of text) {
      const { from, to } = editor.state.selection;
      const handled = editor.view.someProp("handleTextInput", (f) =>
        f(editor.view, from, to, ch, () => editor.state.tr.insertText(ch, from, to)),
      );
      if (!handled) editor.view.dispatch(editor.state.tr.insertText(ch, from, to));
    }
  }

  it("keeps typed `~~x~~` as typed, tildes and all", () => {
    const editor = makeEditor("pmd");
    editor.commands.setContent(raw);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    typeText(editor, " ~~old~~");
    expect(editor.state.doc.textContent).toBe("| a | ~~old~~");
    expect(markNames(editor)).toEqual([]);
  });

  it("takes off a mark a command adds there", () => {
    const editor = makeEditor("pmd");
    editor.commands.setContent(raw);
    editor.commands.setTextSelection({ from: 3, to: 4 });
    editor.commands.toggleStrike();
    editor.commands.toggleBold();
    expect(markNames(editor)).toEqual([]);
  });

  it("takes off a link added there", () => {
    const editor = makeEditor("pmd");
    editor.commands.setContent(raw);
    editor.commands.setTextSelection({ from: 3, to: 4 });
    editor.commands.setLink({ href: "https://example.com" });
    expect(markNames(editor)).toEqual([]);
  });

  it("takes no block input rule: `[x] ` stays text, the item unticked", () => {
    const editor = makeEditor("pmd");
    editor.commands.setContent({
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  attrs: { markdownHtml: true },
                  content: [{ type: "text", text: "| a |" }],
                },
              ],
            },
          ],
        },
      ],
    });
    editor.commands.setTextSelection(3);
    typeText(editor, "[x] ");
    expect(editor.state.doc.textContent).toBe("[x] | a |");
    let checked: unknown = null;
    editor.state.doc.descendants((n) => {
      if (n.type.name === "listItem") checked = n.attrs.checked ?? null;
    });
    expect(checked).not.toBe(true);
  });

  it("pastes one line as its text, `~~` and all", () => {
    const editor = makeEditor("pmd");
    editor.commands.setContent(raw);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    const event = { clipboardData: { getData: () => "~~old~~" } } as unknown as ClipboardEvent;
    const handled = editor.view.someProp("handlePaste", (f) =>
      f(editor.view, event, editor.state.doc.slice(0, 0)),
    );
    expect(handled).toBe(true);
    expect(editor.state.doc.textContent).toBe("| a |~~old~~");
    expect(markNames(editor)).toEqual([]);
  });

  it("pastes several lines as their text, delimiters and all", () => {
    const editor = makeEditor("pmd");
    editor.commands.setContent(raw);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    const event = {
      clipboardData: { getData: () => "~~old~~ text\r\n**more**" },
    } as unknown as ClipboardEvent;
    const handled = editor.view.someProp("handlePaste", (f) =>
      f(editor.view, event, editor.state.doc.slice(0, 0)),
    );
    expect(handled).toBe(true);
    expect(editor.state.doc.textContent).toBe("| a |~~old~~ text\n**more**");
    expect(markNames(editor)).toEqual([]);
  });

  it("pastes a URL over selected source as text, not a lost link", () => {
    const element = document.createElement("div");
    document.body.appendChild(element);
    const editor = new Editor({
      element,
      extensions: [
        ...buildSchemaExtensions(),
        PmdMarksExtension.configure({ getFormat: () => "pmd" }),
      ],
      editorProps: makeEditorProps(true, () => "pmd"),
    });
    editors.push(editor);
    editor.commands.setContent(raw);
    editor.commands.setTextSelection({ from: 3, to: 4 });
    const event = {
      clipboardData: { getData: () => "https://example.com" },
    } as unknown as ClipboardEvent;
    const handled = editor.view.someProp("handlePaste", (f) =>
      f(editor.view, event, editor.state.doc.slice(0, 0)),
    );
    expect(handled).toBe(true);
    expect(editor.state.doc.textContent).toBe("| https://example.com |");
    expect(markNames(editor)).toEqual([]);
  });

  it("leaves a Markdown document's raw block alone", () => {
    const editor = makeEditor("md");
    editor.commands.setContent(raw);
    editor.commands.setTextSelection({ from: 3, to: 4 });
    editor.commands.toggleStrike();
    expect(markNames(editor)).toContain("strike");
  });
});

describe("strikethrough shortcut", () => {
  // A browser sends the shifted letter with its key code, which is what
  // ProseMirror's keymap falls back on for a Shift chord.
  function press(editor: Editor, key: string) {
    const event = new KeyboardEvent("keydown", {
      key,
      keyCode: key.charCodeAt(0),
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    editor.view.dom.dispatchEvent(event);
    return event;
  }

  it("strikes on Ctrl+Shift+X, the chord the toolbar names", () => {
    const editor = makeEditor("pmd");
    editor.commands.setTextSelection({ from: 1, to: 6 });
    press(editor, "X");
    expect(markNames(editor)).toContain("strike");
  });

  it("leaves Ctrl+Shift+S to Save As: no strike from that chord", () => {
    for (const format of ["pmd", "md"]) {
      const editor = makeEditor(format);
      editor.commands.setTextSelection({ from: 1, to: 6 });
      const event = press(editor, "S");
      expect(markNames(editor)).not.toContain("strike");
      // Untouched, so any action the user binds to the chord still sees it.
      expect(event.defaultPrevented).toBe(false);
    }
  });
});

describe("slash menu", () => {
  it("offers the checklist command (a .pmd holds boxes since spec aad68c6)", () => {
    expect(filterSlashCommands("").map((c) => c.id)).toContain("task-list");
  });
});

describe("closing a .pmd tab", () => {
  function tab(format: string, dirty: boolean, readOnly = false) {
    const ydoc = new Y.Doc();
    const meta = ydoc.getMap(Y_MAP_DOCUMENT_META);
    meta.set(Y_MAP_DIRTY, dirty);
    if (readOnly) meta.set(Y_MAP_READ_ONLY_FILE, "x");
    return { format, fileName: "note.pmd", ydoc } as Parameters<
      typeof confirmCloseWithUnsavedEdits
    >[0];
  }

  it("asks for a dirty .pmd, and not for a clean one or another format", async () => {
    const confirm = vi.fn(async (_message: string) => false);
    expect(await confirmCloseWithUnsavedEdits(tab("pmd", true), confirm)).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    // Only the server knows where a close puts the edits, so no question says.
    expect(confirm.mock.calls[0][0]).toContain("Tandem keeps a copy of them");
    expect(confirm.mock.calls[0][0]).not.toContain("Version history");

    confirm.mockClear();
    expect(await confirmCloseWithUnsavedEdits(tab("pmd", false), confirm)).toBe(true);
    expect(await confirmCloseWithUnsavedEdits(tab("md", true), confirm)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();

    // A read-only file asks its own question (#2273), whatever the format.
    expect(await confirmCloseWithUnsavedEdits(tab("pmd", true, true), confirm)).toBe(false);
    expect(confirm.mock.calls[0][0]).toContain("read-only on disk");

    // An unanswered keep-or-reload question: the edits stay with the file, and
    // Save works only after the answer. A read-only file still asks its own.
    confirm.mockClear();
    const prompted = tab("pmd", true);
    prompted.ydoc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_EXTERNAL_CONFLICT, { kind: "x" });
    await confirmCloseWithUnsavedEdits(prompted, confirm);
    expect(confirm.mock.calls[0][0]).toContain("come back when you open the file again");
    expect(confirm.mock.calls[0][0]).toContain('"Keep my edits"');
    expect(confirm.mock.calls[0][0]).not.toContain("Version history");
    prompted.ydoc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_READ_ONLY_FILE, "x");
    await confirmCloseWithUnsavedEdits(prompted, confirm);
    expect(confirm.mock.calls[1][0]).toContain("read-only on disk");
  });

  it.each([Y_MAP_EXTERNAL_CONFLICT, Y_MAP_READ_ONLY_FILE])(
    "a Markdown tab with %s keeps its state until the server has kept the edits",
    async (flag) => {
      const md = tab("md", true);
      md.ydoc.getMap(Y_MAP_DOCUMENT_META).set(flag, "x");
      const steps = {
        close: async () =>
          new Response(JSON.stringify({ error: "BACKUP_FAILED" }), { status: 409 }),
        drop: vi.fn(),
        reactivate: vi.fn(),
        alive: () => true,
        ask: vi.fn(async () => false),
        notify: vi.fn(),
      };
      await closeAndDrop(md, true, steps);
      expect(steps.ask).toHaveBeenCalledTimes(1);
      expect(steps.drop).not.toHaveBeenCalled();
      expect(steps.reactivate).toHaveBeenCalledTimes(1);
    },
  );

  it("reports kept edits and a refused close", async () => {
    const notify = vi.fn();
    const json = (status: number, body: unknown) =>
      Promise.resolve(new Response(JSON.stringify(body), { status }));

    const kept = json(200, { data: { unsavedEditsKept: true } });
    expect(await reportCloseResult(kept, "note.pmd", notify)).toBe("closed");
    expect(notify).toHaveBeenLastCalledWith("info", expect.stringContaining("Version history"));

    const session = json(200, { data: { sessionKept: true } });
    expect(await reportCloseResult(session, "note.pmd", notify)).toBe("closed");
    expect(notify).toHaveBeenLastCalledWith("info", expect.stringContaining("come back when"));
    expect(notify.mock.lastCall?.[1]).not.toContain("Version history");

    notify.mockClear();
    // The close-anyway prompt speaks for a refusal; no toast.
    const refused = json(409, { error: "BACKUP_FAILED" });
    expect(await reportCloseResult(refused, "note.pmd", notify)).toBe("refused");
    expect(await reportCloseResult(json(200, { data: {} }), "note.pmd", notify)).toBe("closed");
    // A failed request or another refusal may leave the document open.
    expect(await reportCloseResult(Promise.resolve(null), "note.pmd", notify)).toBe("open");
    const gone = json(404, { error: "NOT_FOUND" });
    expect(await reportCloseResult(gone, "note.pmd", notify)).toBe("open");
    expect(await reportCloseResult(undefined, "note.pmd", notify)).toBe("closed");
    expect(notify).not.toHaveBeenCalled();
  });
});
