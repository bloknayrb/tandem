// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { FirstSyncGuardExtension } from "../../src/client/editor/extensions/first-sync-guard";
import { trackFirstSync } from "../../src/client/editor/first-sync";
import { withInternal } from "../../src/shared/origins";

/** Nothing typed before a document has arrived is merged into it. */

let editor: Editor;
let ydoc: Y.Doc;
let synced: (e: { state: boolean }) => void;

function open(tracked = true): void {
  ydoc = new Y.Doc();
  if (tracked) {
    trackFirstSync(ydoc, {
      on: (_event, fn) => {
        synced = fn;
      },
    });
  }
  editor = new Editor({
    extensions: [
      ...buildSchemaExtensions(),
      Collaboration.configure({ document: ydoc }),
      FirstSyncGuardExtension.configure({ ydoc }),
    ],
  });
}

function arrive(text: string | null): void {
  const server = new Y.Doc();
  withInternal(server, () => {
    const block = new Y.XmlElement("paragraph");
    if (text !== null) block.insert(0, [new Y.XmlText(text)]);
    server.getXmlFragment("default").insert(0, [block]);
  });
  Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(server));
}

const press = (key: string) =>
  editor.view.someProp("handleKeyDown", (fn) =>
    fn(editor.view, new KeyboardEvent("keydown", { key })),
  );
const type = (text: string) =>
  editor.view.someProp("handleTextInput", (fn) =>
    fn(editor.view, 1, 1, text, () => editor.state.tr),
  );

afterEach(() => editor.destroy());

describe("FirstSyncGuard", () => {
  it("refuses a change before the content arrives, and allows it after", async () => {
    open();
    editor.view.dispatch(editor.state.tr.insertText("early", 1));
    expect(editor.getText()).toBe("");
    expect(ydoc.getXmlFragment("default").length).toBe(0);
    arrive("The file.");
    synced({ state: true });
    expect(editor.getText()).toBe("The file.");
    editor.view.dispatch(editor.state.tr.insertText("Late. ", 1));
    expect(editor.getText()).toBe("Late. The file.");
  });

  it("does not scroll to the caret when the content arrives, and does after", () => {
    open();
    let asked = 0;
    const isHeld = () =>
      editor.view.someProp("handleScrollToSelection", (fn) => (asked++, fn(editor.view))) === true;
    expect(isHeld()).toBe(true);
    arrive("The file.");
    synced({ state: true });
    expect(isHeld()).toBe(false);
    expect(asked).toBe(2);
  });

  it("lets what plugins add to the arriving content through", () => {
    open();
    arrive("The file.");
    // Drawn, and not yet reported as synced.
    editor.view.dispatch(editor.state.tr.insertText("x", 1));
    expect(editor.getText()).toBe("xThe file.");
  });

  it("puts what was typed into a document that turns out blank", () => {
    open();
    expect(type("one")).toBe(true);
    expect(type("s")).toBe(true);
    expect(press("Backspace")).toBe(true);
    expect(press("Enter")).toBe(true);
    expect(type("two")).toBe(true);
    arrive(null);
    synced({ state: true });
    expect(editor.getText({ blockSeparator: "|" })).toBe("one|two");
  });

  it("keeps the characters an input rule would have taken", () => {
    open();
    for (const char of '- "quoted" ...') type(char);
    arrive(null);
    synced({ state: true });
    expect(editor.getText()).toBe('- "quoted" ...');
  });

  it("does not repeat a word for each stage an input method reports", () => {
    open();
    type("a");
    Object.defineProperty(editor.view, "composing", { value: true, configurable: true });
    type("k");
    type("ka");
    Object.defineProperty(editor.view, "composing", { value: false, configurable: true });
    type("か");
    arrive(null);
    synced({ state: true });
    expect(editor.getText()).toBe("aか");
  });

  it("drops what was typed when the document has content", () => {
    open();
    type("early");
    arrive("The file.");
    synced({ state: true });
    expect(editor.getText()).toBe("The file.");
  });

  it("stays out of the way once synced, connected or not, and for a document nobody tracks", () => {
    open();
    synced({ state: true });
    editor.view.dispatch(editor.state.tr.insertText("a", 1));
    expect(editor.getText()).toBe("a");
    editor.destroy();
    open(false);
    editor.view.dispatch(editor.state.tr.insertText("b", 1));
    expect(editor.getText()).toBe("b");
  });
});
