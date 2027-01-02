/**
 * A .pmd's form answers, page breaks and images are not in the Y.Doc, so a change
 * another program makes to them alone reaches the text only when the editor asks
 * for the view again. The saved-at stamp every reload and save writes is its cue.
 */
import type { HocuspocusProvider } from "@hocuspocus/provider";
import { render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import type { OpenTab } from "../../src/client/types";
import {
  Y_MAP_DIRTY,
  Y_MAP_DOCUMENT_META,
  Y_MAP_EXTERNAL_CONFLICT,
  Y_MAP_SAVED_AT_VERSION,
} from "../../src/shared/constants";
import { withReload } from "../../src/shared/origins";
import EditorTabHarness from "./fixtures/EditorTabHarness.svelte";

const replies: ((answer: string) => void)[] = [];

function setup(format = "pmd") {
  replies.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (!String(url).includes("/api/pmd/view")) return Promise.reject(new Error("not served"));
      return new Promise((resolve) => {
        replies.push((who) =>
          resolve(new Response(JSON.stringify({ breaks: [], form: { who }, assets: [] }))),
        );
      });
    }),
  );
  const ydoc = new Y.Doc();
  const p = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  text.insert(0, "Name: ", {});
  text.insert(6, ":field{name=who}", { rawMarkdown: {} });
  p.insert(0, [text]);
  withReload(ydoc, () => ydoc.getXmlFragment("default").insert(0, [p]));
  const provider = {
    synced: true,
    document: ydoc,
    awareness: new Awareness(ydoc),
    configuration: { name: "doc-1" },
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
  const tab: OpenTab = {
    id: "doc-1",
    filePath: `/notes/form.${format}`,
    fileName: `form.${format}`,
    format,
    readOnly: false,
    source: "file",
    ydoc,
    provider,
  };
  const view = render(EditorTabHarness, { tab, onEditorReady: () => {} });
  // As the server's writes arrive here.
  const set = (key: string, value: unknown) =>
    withReload(ydoc, () => ydoc.getMap(Y_MAP_DOCUMENT_META).set(key, value));
  return {
    unmount: view.unmount,
    stamp: (at: number) => set(Y_MAP_SAVED_AT_VERSION, at),
    set,
    answer: async (i: number, who: string) => {
      replies[i](who);
      await new Promise((r) => setTimeout(r, 0));
    },
    shown: () => view.container.querySelector(".pmd-field-field")?.textContent,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("the .pmd view follows the file", () => {
  it("shows a form answer another program changed, without the window taking focus", async () => {
    const t = setup();
    await t.answer(0, "Ada");
    expect(t.shown()).toBe("Ada");
    t.stamp(2);
    expect(replies).toHaveLength(2);
    await t.answer(1, "Grace");
    expect(t.shown()).toBe("Grace");
  });

  it("asks again for an unchanged stamp, but not for another key or a .md", () => {
    const t = setup();
    t.stamp(2);
    t.stamp(2);
    expect(replies).toHaveLength(3);
    t.set(Y_MAP_DIRTY, true);
    expect(replies).toHaveLength(3);
    // The file changed under unsaved edits: nothing is reloaded, and only this is set.
    t.set(Y_MAP_EXTERNAL_CONFLICT, { kind: "external-edit" });
    expect(replies).toHaveLength(4);
    t.unmount();
    t.stamp(3);
    expect(replies).toHaveLength(4);
    const md = setup("md");
    md.stamp(2);
    expect(replies).toHaveLength(0);
  });

  it("draws an earlier reply until a later one lands, never over it", async () => {
    const t = setup();
    t.stamp(2);
    t.stamp(3);
    await t.answer(0, "first");
    expect(t.shown()).toBe("first");
    await t.answer(2, "third");
    await t.answer(1, "second");
    expect(t.shown()).toBe("third");
  });
});
