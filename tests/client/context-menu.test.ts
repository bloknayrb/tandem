import { Schema } from "@tiptap/pm/model";
import { describe, expect, it, vi } from "vitest";
import { detectContext, normalizePlatform } from "../../src/client/editor/context-menu/detect";
import { dispatchContextAction } from "../../src/client/editor/context-menu/dispatch";
import {
  CONTEXT_MENU_ACTION_IDS,
  type ContextMenuActionId,
  isContextMenuActionId,
} from "../../src/client/editor/context-menu/types";
import { HIGHLIGHT_COLORS } from "../../src/shared/constants";

// ---- detectContext --------------------------------------------------------

/** Build a fake event target whose `closest` matches the given selectors. */
function targetMatching(...matches: string[]) {
  return { closest: (sel: string) => (matches.includes(sel) ? {} : null) };
}

describe("detectContext", () => {
  const base = { hasSelection: false, isEditable: true, aiDisabled: false };

  it("returns link kind when over an anchor (precedence over table)", () => {
    const req = detectContext({
      targetEl: targetMatching("a[href]", "td, th"),
      platform: "macos",
      ...base,
    });
    expect(req?.kind).toBe("link");
    expect(req?.overLink).toBe(true);
  });

  it("returns tableCell kind inside a cell", () => {
    const req = detectContext({ targetEl: targetMatching("td, th"), platform: "windows", ...base });
    expect(req?.kind).toBe("tableCell");
  });

  it("returns editorText for plain text on Windows/Linux", () => {
    expect(detectContext({ targetEl: targetMatching(), platform: "windows", ...base })?.kind).toBe(
      "editorText",
    );
    expect(detectContext({ targetEl: targetMatching(), platform: "linux", ...base })?.kind).toBe(
      "editorText",
    );
  });

  it("returns null for plain text on macOS (preserve native Look Up menu)", () => {
    expect(detectContext({ targetEl: targetMatching(), platform: "macos", ...base })).toBeNull();
  });

  it("still shows link/table menus on macOS (Look Up irrelevant there)", () => {
    expect(
      detectContext({ targetEl: targetMatching("a[href]"), platform: "macos", ...base })?.kind,
    ).toBe("link");
    expect(
      detectContext({ targetEl: targetMatching("td, th"), platform: "macos", ...base })?.kind,
    ).toBe("tableCell");
  });

  it("propagates hasSelection/isEditable into the request", () => {
    const req = detectContext({
      targetEl: targetMatching(),
      platform: "linux",
      hasSelection: true,
      isEditable: false,
      aiDisabled: false,
    });
    expect(req).toMatchObject({ hasSelection: true, isEditable: false });
  });

  it("carries aiDisabled into the request (#1521)", () => {
    for (const aiDisabled of [true, false]) {
      const req = detectContext({
        targetEl: targetMatching(),
        platform: "windows",
        hasSelection: true,
        isEditable: true,
        aiDisabled,
      });
      expect(req?.aiDisabled).toBe(aiDisabled);
    }
  });
});

describe("normalizePlatform", () => {
  it("maps OS strings to the platform union", () => {
    expect(normalizePlatform("MacIntel")).toBe("macos");
    expect(normalizePlatform("darwin")).toBe("macos");
    expect(normalizePlatform("Win32")).toBe("windows");
    expect(normalizePlatform("Linux x86_64")).toBe("linux");
    expect(normalizePlatform("")).toBe("linux"); // safe default
  });
});

// ---- isContextMenuActionId ------------------------------------------------

describe("isContextMenuActionId", () => {
  it("accepts every id in the closed set", () => {
    for (const id of CONTEXT_MENU_ACTION_IDS) {
      expect(isContextMenuActionId(id)).toBe(true);
    }
  });

  it("rejects unknown / forged ids and non-strings", () => {
    expect(isContextMenuActionId("ctx:evil")).toBe(false);
    expect(isContextMenuActionId("cut")).toBe(false); // native, never emitted
    expect(isContextMenuActionId(undefined)).toBe(false);
    expect(isContextMenuActionId(42)).toBe(false);
  });
});

// ---- dispatchContextAction ------------------------------------------------

const schema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "text*", toDOM: () => ["p", 0] },
    text: {},
  },
});

/** Records every chained command name in order; `.run()` is a no-op terminal. */
function makeChainSpy() {
  const calls: string[] = [];
  const proxy: unknown = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === "run") return () => true;
        return () => {
          calls.push(prop);
          return proxy;
        };
      },
    },
  );
  return { proxy, calls };
}

interface EditorOptions {
  destroyed?: boolean;
  editable?: boolean;
  linkActive?: boolean;
  href?: string;
}

function makeEditor(options: EditorOptions = {}) {
  const chain = makeChainSpy();
  const dispatch = vi.fn();
  const focus = vi.fn();
  const pasteText = vi.fn();
  const tr = {
    replaceSelection: () => tr,
    scrollIntoView: () => tr,
  };
  const editor = {
    isDestroyed: options.destroyed ?? false,
    isEditable: options.editable ?? true,
    isActive: vi.fn((name: string) => name === "link" && (options.linkActive ?? true)),
    getAttributes: vi.fn((name: string) =>
      name === "link" ? { href: options.href ?? "https://example.com/page" } : {},
    ),
    chain: () => chain.proxy,
    state: {
      schema,
      selection: { empty: false, from: 1, to: 2, $from: { marks: () => [] }, eq: () => true },
      tr,
    },
    view: { dispatch, focus, pasteText },
  };
  return { editor: editor as never, chainCalls: chain.calls, dispatch, focus, pasteText };
}

function baseDeps(editor: never) {
  return {
    editor,
    openHref: vi.fn(),
    isTargetCurrent: vi.fn(() => true),
    readClipboardText: vi.fn(async () => "pasted text" as string | null),
    writeClipboardText: vi.fn(async () => {}),
    focusChat: vi.fn(),
    composeAnnotation: vi.fn(),
    editLink: vi.fn(),
    applyHighlight: vi.fn(),
    isAiDisabled: vi.fn(() => false),
  };
}

async function run(
  id: ContextMenuActionId,
  overrides: Partial<ReturnType<typeof baseDeps>> = {},
  editorOptions: EditorOptions = {},
) {
  const { editor, chainCalls, dispatch, focus, pasteText } = makeEditor(editorOptions);
  const deps = { ...baseDeps(editor), ...overrides };
  await dispatchContextAction(id, deps);
  return { chainCalls, dispatch, focus, pasteText, deps };
}

describe("dispatchContextAction", () => {
  it("undoes and redoes with the editor's own history, never in a read-only or closed document", async () => {
    for (const command of ["undo", "redo"] as const) {
      const { chainCalls } = await run(`ctx:${command}`);
      expect(chainCalls).toEqual(["focus", command]);
      for (const editorOptions of [{ editable: false }, { destroyed: true }]) {
        const refused = await run(`ctx:${command}`, {}, editorOptions);
        expect(refused.chainCalls).toEqual([]);
      }
    }
  });

  it("selects everything in a read-only document too, and in no closed one", async () => {
    expect((await run("ctx:selectAll", {}, { editable: false })).chainCalls).toEqual([
      "focus",
      "selectAll",
    ]);
    expect((await run("ctx:selectAll", {}, { destroyed: true })).chainCalls).toEqual([]);
  });

  it("leaves the table alone once the document is read-only or closed (#1370)", async () => {
    for (const editorOptions of [{ editable: false }, { destroyed: true }]) {
      expect((await run("ctx:table:deleteTable", {}, editorOptions)).chainCalls).toEqual([]);
    }
  });

  it("maps each table id to the correct Tiptap command", async () => {
    const cases: [ContextMenuActionId, string][] = [
      ["ctx:table:insertRowAbove", "addRowBefore"],
      ["ctx:table:insertRowBelow", "addRowAfter"],
      ["ctx:table:insertColLeft", "addColumnBefore"],
      ["ctx:table:insertColRight", "addColumnAfter"],
      ["ctx:table:deleteRow", "deleteRow"],
      ["ctx:table:deleteCol", "deleteColumn"],
      ["ctx:table:mergeCells", "mergeCells"],
      ["ctx:table:splitCell", "splitCell"],
      ["ctx:table:deleteTable", "deleteTable"],
    ];
    for (const [id, cmd] of cases) {
      expect((await run(id)).chainCalls).toContain(cmd);
    }
  });

  it("maps each highlight id to its color, in a read-only document too", async () => {
    const cases: [ContextMenuActionId, string | null][] = [
      ["ctx:highlight:yellow", "yellow"],
      ["ctx:highlight:green", "green"],
      ["ctx:highlight:blue", "blue"],
      ["ctx:highlight:pink", "pink"],
      ["ctx:highlight:none", null],
    ];
    // A color added to the picker must get a menu item.
    expect(cases.flatMap(([, color]) => color ?? []).sort()).toEqual(
      Object.keys(HIGHLIGHT_COLORS).sort(),
    );
    for (const [id, color] of cases) {
      const { deps } = await run(id, {}, { editable: false });
      expect(deps.applyHighlight).toHaveBeenCalledExactlyOnceWith(color);
      const destroyed = await run(id, {}, { destroyed: true });
      expect(destroyed.deps.applyHighlight).not.toHaveBeenCalled();
      const moved = await run(id, { isTargetCurrent: vi.fn(() => false) });
      expect(moved.deps.applyHighlight).not.toHaveBeenCalled();
    }
  });

  it("link:open resolves the live href and funnels it through openHref", async () => {
    const { deps } = await run("ctx:link:open");
    expect(deps.openHref).toHaveBeenCalledWith("https://example.com/page");
  });

  it("link:copy writes the validated href to the clipboard", async () => {
    const { deps } = await run("ctx:link:copy");
    expect(deps.writeClipboardText).toHaveBeenCalledWith("https://example.com/page");
  });

  it("link:copy silently drops dangerous schemes (javascript:, file://)", async () => {
    for (const dangerous of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x"]) {
      const { deps } = await run("ctx:link:copy", {}, { href: dangerous });
      expect(deps.writeClipboardText).not.toHaveBeenCalled();
    }
  });

  it("link:copy allows relative paths and fragments", async () => {
    for (const safe of ["./other.md", "#section", "../dir/file.md"]) {
      const writeClipboardText = vi.fn(async () => {});
      await run("ctx:link:copy", { writeClipboardText }, { href: safe });
      expect(writeClipboardText).toHaveBeenCalledWith(safe);
    }
  });

  it("link actions no-op for a destroyed editor, changed target, or missing live link mark", async () => {
    const destroyed = await run("ctx:link:open", {}, { destroyed: true });
    expect(destroyed.deps.openHref).not.toHaveBeenCalled();

    const changed = await run("ctx:link:copy", { isTargetCurrent: vi.fn(() => false) });
    expect(changed.deps.writeClipboardText).not.toHaveBeenCalled();

    const notLink = await run("ctx:link:edit", {}, { linkActive: false });
    expect(notLink.deps.editLink).not.toHaveBeenCalled();
  });

  it("link:remove extends to the mark range before unsetting", async () => {
    const { chainCalls } = await run("ctx:link:remove");
    expect(chainCalls).toEqual(expect.arrayContaining(["extendMarkRange", "unsetLink"]));
  });

  it("routes collaboration actions as intent-only callbacks", async () => {
    const ask = await run("ctx:selection:askAi");
    expect(ask.deps.focusChat).toHaveBeenCalledTimes(1);
    const comment = await run("ctx:selection:comment");
    expect(comment.deps.composeAnnotation).toHaveBeenCalledWith("comment");
    const note = await run("ctx:selection:privateNote");
    expect(note.deps.composeAnnotation).toHaveBeenCalledWith("note");
  });

  it("refuses the two AI intents while the AI is off, and keeps the private note (#1521)", async () => {
    const off = { isAiDisabled: vi.fn(() => true) };
    const ask = await run("ctx:selection:askAi", off);
    expect(ask.deps.focusChat).not.toHaveBeenCalled();
    const comment = await run("ctx:selection:comment", off);
    expect(comment.deps.composeAnnotation).not.toHaveBeenCalled();
    const note = await run("ctx:selection:privateNote", off);
    expect(note.deps.composeAnnotation).toHaveBeenCalledWith("note");
  });

  it("revalidates the selection when collaboration events fire", async () => {
    const { editor } = makeEditor();
    (editor as { state: { selection: { empty: boolean } } }).state.selection.empty = true;
    const deps = baseDeps(editor);
    await dispatchContextAction("ctx:selection:comment", deps);
    expect(deps.composeAnnotation).not.toHaveBeenCalled();
  });

  // #1798. This assertion used to be its inverse: a non-editable editor made all
  // three arms no-op. `.html` now opens read-only for the express purpose of
  // being annotated (decision 2), so a read-only editor must still reach the
  // composer — and a destroyed one still must not. `isEditable` stays on the
  // arms that mutate (`ctx:pastePlain`, `ctx:link:edit`, `ctx:link:remove`),
  // which the neighbouring cases pin.
  it("still routes annotation actions on a READ-ONLY editor", async () => {
    const readOnly = { editable: false };
    const comment = await run("ctx:selection:comment", {}, readOnly);
    expect(comment.deps.composeAnnotation).toHaveBeenCalledWith("comment");
    const note = await run("ctx:selection:privateNote", {}, readOnly);
    expect(note.deps.composeAnnotation).toHaveBeenCalledWith("note");
    const ask = await run("ctx:selection:askAi", {}, readOnly);
    expect(ask.deps.focusChat).toHaveBeenCalledTimes(1);
  });

  it("still refuses annotation actions on a DESTROYED editor", async () => {
    const { deps } = await run("ctx:selection:comment", {}, { destroyed: true });
    expect(deps.composeAnnotation).not.toHaveBeenCalled();
  });

  it("requests the shared link editor only for a live editable link", async () => {
    const edit = await run("ctx:link:edit");
    expect(edit.deps.editLink).toHaveBeenCalledTimes(1);
    const readOnly = await run("ctx:link:edit", {}, { editable: false });
    expect(readOnly.deps.editLink).not.toHaveBeenCalled();
  });

  it("pastePlain reads the clipboard and pastes it the way Ctrl+Shift+V does", async () => {
    const { pasteText, deps } = await run("ctx:pastePlain");
    expect(deps.readClipboardText).toHaveBeenCalled();
    expect(pasteText).toHaveBeenCalledExactlyOnceWith(
      "pasted text",
      // With the text on it, or `handlePaste` never sees it.
      expect.objectContaining({ clipboardData: expect.anything() }),
    );
  });

  it("pastePlain is a no-op on empty/denied clipboard", async () => {
    const { pasteText } = await run("ctx:pastePlain", {
      readClipboardText: vi.fn(async () => null),
    });
    expect(pasteText).not.toHaveBeenCalled();
  });
});
