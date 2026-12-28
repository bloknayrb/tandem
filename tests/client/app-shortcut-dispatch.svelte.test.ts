// @vitest-environment happy-dom

import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Annotation } from "../../src/shared/types";

/**
 * The app-level shortcut table (`hooks/useAppShortcutDispatch.svelte.ts`), run
 * with real `keydown` events on `window` against recording stand-ins.
 *
 * Until tech-debt step D3.4 the table lived in `App.svelte`, where only E2E and
 * text pins reached it. What this file sees: each handler's guards, whether it
 * claims the key (`preventDefault`), and which intent it asks for. What it
 * cannot see: whether `App.svelte` wires each intent to the right state. That
 * half is `tests/client/app-mount.svelte.test.ts` (real keys on a mounted App)
 * and these E2E specs (`keyboard-shortcuts`, `source-view`,
 * `document-rename`, `shortcut-customization`).
 *
 * Which chord means which shortcut is `matchShortcut`'s job and has its own
 * tests, so most cases here force the match and send a bare key.
 */

const forced = vi.hoisted(() => ({ id: null as string | null, context: undefined as unknown }));
const find = vi.hoisted(() => ({ state: undefined as { query: string } | undefined }));
const calls = vi.hoisted(() => [] as string[]);

vi.mock("../../src/client/hooks/useAppShortcuts.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/client/hooks/useAppShortcuts.js")>();
  return {
    ...actual,
    matchShortcut: (e: KeyboardEvent, overrides?: never) =>
      forced.id === null
        ? actual.matchShortcut(e, overrides)
        : { id: forced.id, context: forced.context },
  };
});
vi.mock("../../src/client/actions/builtin.svelte.js", () => ({
  createScratchpad: (opts?: { announceBusy?: boolean }) => {
    calls.push(`createScratchpad:${JSON.stringify(opts)}`);
    return Promise.resolve();
  },
}));
vi.mock("../../src/client/editor/extensions/find-replace.js", () => ({
  getFindState: () => find.state,
}));
vi.mock("../../src/client/utils/pmd-pages-mode.svelte.js", () => ({
  showPmdForFind: (id: string, leftVisible: boolean) => {
    calls.push(`showPmdForFind:${id}:${leftVisible}`);
  },
}));

const { createAppShortcutDispatch } = await import(
  "../../src/client/hooks/useAppShortcutDispatch.svelte.js"
);
type Deps = Parameters<typeof createAppShortcutDispatch>[0];

let dispose: (() => void) | null = null;
const nodes: Element[] = [];

beforeEach(() => {
  forced.id = null;
  forced.context = undefined;
  find.state = undefined;
  calls.length = 0;
});

afterEach(() => {
  dispose?.();
  dispose = null;
  for (const n of nodes.splice(0)) n.remove();
});

function ann(id: string, from: number, author: Annotation["author"] = "claude"): Annotation {
  return { id, author, range: { from, to: from + 1 } } as unknown as Annotation;
}

function setup() {
  const rec = (name: string) => () => {
    calls.push(name);
  };
  const world = {
    editor: null as unknown,
    tabs: [
      { id: "a", source: "file", readOnly: false },
      { id: "b", source: "file", readOnly: true },
      { id: "c", source: "upload", readOnly: false },
    ],
    activeTabId: "a" as string | null,
    mode: "tandem" as "solo" | "tandem",
    activeAnnotationId: null as string | null,
    pending: null as Annotation | null,
    sourceCommands: null as null | {
      save: (k: string) => Promise<void>;
      exit: () => Promise<void>;
    },
    settings: { selectionToolbar: true, showAuthorship: false },
    annotations: [] as Annotation[],
    overrides: new Map() as ReturnType<Deps["shortcutOverrides"]>,
    pmdRailId: null as string | null,
    leftVisible: false,
    open: {
      help: false,
      slashMenu: false,
      findBar: false,
      palette: false,
      settings: false,
      wizard: false,
      fileDialog: false,
      modelPicker: false,
      docModal: false,
    },
  };
  const openGetters = Object.fromEntries(
    Object.keys(world.open).map((k) => [k, () => world.open[k as keyof typeof world.open]]),
  ) as Deps["open"];
  const deps: Deps = {
    editor: () => world.editor as ReturnType<Deps["editor"]>,
    yjsSync: {
      get tabs() {
        return world.tabs as unknown as Deps["yjsSync"]["tabs"];
      },
      get activeTabId() {
        return world.activeTabId;
      },
      setActiveTabId: (id: string) => {
        calls.push(`setActiveTabId:${id}`);
      },
    } as Deps["yjsSync"],
    modeState: {
      get tandemMode() {
        return world.mode;
      },
      setTandemMode: (m) => {
        calls.push(`setTandemMode:${m}`);
      },
    },
    railContent: {
      activeOrFirstPending: () => world.pending,
      get activeAnnotationId() {
        return world.activeAnnotationId;
      },
      setActiveAnnotationId: (id: string | null) => {
        calls.push(`setActiveAnnotationId:${id}`);
      },
    } as Deps["railContent"],
    workspace: () =>
      ({
        sourceCommandsForEvent: () => world.sourceCommands,
        saveDocumentTarget: (id: string | null, kind: string) => {
          calls.push(`saveDocumentTarget:${id}:${kind}`);
          return Promise.resolve();
        },
        requestToggleSourceView: () => {
          calls.push("requestToggleSourceView");
          return Promise.resolve();
        },
        closeTabAndRecord: (id: string) => {
          calls.push(`closeTabAndRecord:${id}`);
          return Promise.resolve();
        },
        reopenClosedTab: () => {
          calls.push("reopenClosedTab");
          return Promise.resolve();
        },
      }) as unknown as ReturnType<Deps["workspace"]>,
    review: () =>
      ({
        handleAccept: (id: string) => calls.push(`accept:${id}`),
        handleDismiss: (id: string) => calls.push(`dismiss:${id}`),
        scrollToAnnotation: (a: Annotation) => calls.push(`scrollTo:${a.id}`),
      }) as unknown as ReturnType<Deps["review"]>,
    settings: () => world.settings,
    visibleAnnotations: () => world.annotations,
    shortcutOverrides: () => world.overrides,
    pmdRailId: () => world.pmdRailId,
    leftRailVisible: () => world.leftVisible,
    notify: (n) => {
      calls.push(`notify:${n.dedupKey}`);
    },
    open: openGetters,
    intents: {
      toggleHelp: rec("toggleHelp"),
      openFindBar: (scope) => {
        calls.push(`openFindBar:${scope}`);
      },
      focusOutline: rec("focusOutline"),
      focusCommentComposer: rec("focusCommentComposer"),
      openNewTabMenu: rec("openNewTabMenu"),
      startRenameTab: rec("startRenameTab"),
      focusChat: rec("focusChat"),
      openSettings: rec("openSettings"),
      togglePalette: rec("togglePalette"),
      requestOpenFile: rec("requestOpenFile"),
      setAuthorshipVisible: (v) => {
        calls.push(`setAuthorshipVisible:${v}`);
      },
      toggleFormattingBar: rec("toggleFormattingBar"),
      toggleLeftPanel: rec("toggleLeftPanel"),
      toggleRightPanel: rec("toggleRightPanel"),
    },
  };
  dispose = $effect.root(() => {
    createAppShortcutDispatch(deps);
  });
  // The listener is added by an effect.
  flushSync();
  return world;
}

function el(tag: string, attrs: Record<string, string> = {}): HTMLElement {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  document.body.appendChild(node);
  nodes.push(node);
  return node;
}

/** Send one key from `target` and say whether the handler claimed it. */
function press(
  id: string | null,
  opts: { target?: EventTarget; context?: unknown; init?: KeyboardEventInit } = {},
): { claimed: boolean } {
  forced.id = id;
  forced.context = opts.context;
  const e = new KeyboardEvent("keydown", {
    key: "x",
    bubbles: true,
    cancelable: true,
    ...opts.init,
  });
  (opts.target ?? document.body).dispatchEvent(e);
  return { claimed: e.defaultPrevented };
}

function fakeEditor(selection = { from: 1, to: 1 }) {
  const chain = {
    focus: () => chain,
    selectParentNode: () => chain,
    run: () => {
      calls.push("selectParentNode");
      return true;
    },
  };
  return {
    state: { selection },
    commands: {
      selectAll: () => calls.push("selectAll"),
      findNext: () => calls.push("findNext"),
      findPrev: () => calls.push("findPrev"),
    },
    chain: () => chain,
  };
}

/** The shortcuts that stand down in a form field, and what each asks for. */
const FIELD_GUARDED: Array<[id: string, expected: string, context?: unknown]> = [
  ["focus-chat", "focusChat"],
  ["toggle-source-view", "requestToggleSourceView"],
  ["close-tab", "closeTabAndRecord:a"],
  ["open-file", "requestOpenFile"],
  ["pick-tab", "setActiveTabId:b", { tabIndex: 2 }],
  ["toggle-mode", "setTandemMode:solo"],
  ["reopen-closed-tab", "reopenClosedTab"],
  ["new-tab-menu", "openNewTabMenu"],
  ["toggle-formatting-bar", "toggleFormattingBar"],
  ["toggle-left-panel", "toggleLeftPanel"],
  ["toggle-right-panel", "toggleRightPanel"],
];

describe("shortcuts that stand down in a form field", () => {
  for (const [id, expected, context] of FIELD_GUARDED) {
    it(`${id}: runs and claims the key from the page`, () => {
      setup();
      expect(press(id, { context })).toEqual({ claimed: true });
      expect(calls).toEqual([expected]);
    });
    it(`${id}: leaves the key alone in an input and a textarea`, () => {
      setup();
      for (const tag of ["input", "textarea"]) {
        expect(press(id, { context, target: el(tag) })).toEqual({ claimed: false });
      }
      expect(calls).toEqual([]);
    });
  }

  it("the others in that group: find-nav, annotation keys, select-block", () => {
    const world = setup();
    world.editor = fakeEditor();
    world.annotations = [ann("x", 1)];
    world.pending = ann("x", 1);
    for (const id of [
      "find-nav",
      "annotation-accept-or-dismiss",
      "annotation-next",
      "annotation-prev",
      "select-block",
    ]) {
      expect(press(id, { target: el("input") }), id).toEqual({ claimed: false });
    }
    expect(calls).toEqual([]);
  });
});

describe("shortcuts that always claim the key, even in a form field", () => {
  it("settings, palette, authorship", () => {
    setup();
    const input = el("input");
    expect(press("settings", { target: input }).claimed).toBe(true);
    expect(press("toggle-palette", { target: input }).claimed).toBe(true);
    expect(press("toggle-authorship", { target: input }).claimed).toBe(true);
    expect(calls).toEqual(["openSettings", "togglePalette", "setAuthorshipVisible:true"]);
  });

  it("authorship turns off when it is on", () => {
    const world = setup();
    world.settings.showAuthorship = true;
    press("toggle-authorship");
    expect(calls).toEqual(["setAuthorshipVisible:false"]);
  });
});

describe("toggle-help", () => {
  it("toggles and claims the key", () => {
    setup();
    expect(press("toggle-help").claimed).toBe(true);
    expect(calls).toEqual(["toggleHelp"]);
  });

  it("stays typable in an input, a textarea and editable content", () => {
    setup();
    const editable = el("div");
    // happy-dom does not derive isContentEditable from the attribute.
    Object.defineProperty(editable, "isContentEditable", { value: true });
    for (const target of [el("input"), el("textarea"), editable]) {
      expect(press("toggle-help", { target }).claimed).toBe(false);
    }
    expect(calls).toEqual([]);
  });

  it("does nothing, and does not claim the key, over the first-run model window", () => {
    const world = setup();
    world.open.modelPicker = true;
    expect(press("toggle-help").claimed).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("select-all and select-block", () => {
  it("select-all selects the document from the page", () => {
    const world = setup();
    world.editor = fakeEditor();
    expect(press("select-all").claimed).toBe(true);
    expect(calls).toEqual(["selectAll"]);
  });

  it("select-all leaves a focused field and the editor's own handling alone", () => {
    const world = setup();
    world.editor = fakeEditor();
    const input = el("input");
    input.focus();
    expect(press("select-all").claimed).toBe(false);
    input.blur();
    const pm = el("div", { class: "ProseMirror", tabindex: "0" });
    pm.focus();
    expect(press("select-all").claimed).toBe(false);
    expect(calls).toEqual([]);
  });

  it("select-all with no editor claims the key and does nothing", () => {
    setup();
    expect(press("select-all").claimed).toBe(true);
    expect(calls).toEqual([]);
  });

  it("select-block selects the block, or nothing without an editor", () => {
    const world = setup();
    expect(press("select-block").claimed).toBe(true);
    expect(calls).toEqual([]);
    world.editor = fakeEditor();
    press("select-block");
    expect(calls).toEqual(["selectParentNode"]);
  });
});

describe("save and save-as", () => {
  it("save goes to the active tab's save funnel", () => {
    setup();
    expect(press("save").claimed).toBe(true);
    expect(calls).toEqual(["saveDocumentTarget:a:save"]);
  });

  it("save from inside the source pane goes to the source commands", () => {
    const world = setup();
    world.sourceCommands = {
      save: (k) => {
        calls.push(`source.save:${k}`);
        return Promise.resolve();
      },
      exit: () => Promise.resolve(),
    };
    expect(press("save").claimed).toBe(true);
    expect(calls).toEqual(["source.save:save"]);
  });

  it("save is never a dead key: with no source commands for the event it still saves (#1708)", () => {
    // Source view open but focus elsewhere: `sourceCommandsForEvent` answers
    // null, and the handler has nothing else to ask about source view.
    setup();
    expect(press("save", { target: el("input") }).claimed).toBe(true);
    expect(calls).toEqual(["saveDocumentTarget:a:save"]);
  });

  it("save-as saves from the page, the editor and source view, not from a form field", () => {
    setup();
    expect(press("save-as").claimed).toBe(true);
    const pm = el("div", { class: "ProseMirror" });
    expect(press("save-as", { target: pm.appendChild(document.createElement("p")) }).claimed).toBe(
      true,
    );
    expect(calls).toEqual(["saveDocumentTarget:a:save-as", "saveDocumentTarget:a:save-as"]);
    calls.length = 0;
    expect(press("save-as", { target: el("input") }).claimed).toBe(false);
    expect(press("save-as", { target: el("select") }).claimed).toBe(false);
    expect(calls).toEqual([]);
  });

  it("save-as with source commands uses them, even from a field inside the pane", () => {
    const world = setup();
    world.sourceCommands = {
      save: (k) => {
        calls.push(`source.save:${k}`);
        return Promise.resolve();
      },
      exit: () => Promise.resolve(),
    };
    expect(press("save-as", { target: el("textarea") }).claimed).toBe(true);
    expect(calls).toEqual(["source.save:save-as"]);
  });
});

describe("source view, tabs, scratchpad", () => {
  it("toggle-source-view inside the pane exits through the source commands, field or not", () => {
    const world = setup();
    world.sourceCommands = {
      save: () => Promise.resolve(),
      exit: () => {
        calls.push("source.exit");
        return Promise.resolve();
      },
    };
    expect(press("toggle-source-view", { target: el("textarea") }).claimed).toBe(true);
    expect(calls).toEqual(["source.exit"]);
  });

  it("new-scratchpad announces a busy create, and stands down in a field but not in the editor", () => {
    setup();
    const editable = el("div", { contenteditable: "true" });
    expect(press("new-scratchpad").claimed).toBe(true);
    expect(press("new-scratchpad", { target: editable }).claimed).toBe(true);
    expect(calls).toEqual([
      'createScratchpad:{"announceBusy":true}',
      'createScratchpad:{"announceBusy":true}',
    ]);
    calls.length = 0;
    expect(press("new-scratchpad", { target: el("input") }).claimed).toBe(false);
    expect(press("new-scratchpad", { target: el("textarea") }).claimed).toBe(false);
    expect(calls).toEqual([]);
  });

  it("close-tab with no active tab claims the key and closes nothing", () => {
    const world = setup();
    world.activeTabId = null;
    expect(press("close-tab").claimed).toBe(true);
    expect(calls).toEqual([]);
  });

  it("pick-tab: the last tab for a digit past the end; nothing claimed with no tabs or no digit", () => {
    const world = setup();
    expect(press("pick-tab", { context: { tabIndex: 9 } }).claimed).toBe(true);
    expect(calls).toEqual(["setActiveTabId:c"]);
    calls.length = 0;
    expect(press("pick-tab", { context: {} }).claimed).toBe(false);
    world.tabs = [];
    expect(press("pick-tab", { context: { tabIndex: 1 } }).claimed).toBe(false);
    expect(calls).toEqual([]);
  });

  it("toggle-mode goes the other way from solo", () => {
    const world = setup();
    world.mode = "solo";
    press("toggle-mode");
    expect(calls).toEqual(["setTandemMode:tandem"]);
  });

  it("toggle-formatting-bar ignores AltGr, but not a real Meta chord", () => {
    setup();
    const altGr = { getModifierState: (k: string) => k === "AltGraph" };
    const e = new KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true });
    Object.assign(e, altGr);
    forced.id = "toggle-formatting-bar";
    document.body.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
    expect(calls).toEqual([]);

    const meta = new KeyboardEvent("keydown", {
      key: "x",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.assign(meta, altGr);
    document.body.dispatchEvent(meta);
    expect(meta.defaultPrevented).toBe(true);
    expect(calls).toEqual(["toggleFormattingBar"]);
  });
});

describe("find", () => {
  it("with shift opens the bar across tabs, whatever the rail shows", () => {
    const world = setup();
    world.leftVisible = true;
    world.pmdRailId = "a";
    expect(press("find", { context: { shift: true }, target: el("input") }).claimed).toBe(true);
    expect(calls).toEqual(["openFindBar:tabs"]);
  });

  it("with the left rail open focuses the outline's search", () => {
    const world = setup();
    world.leftVisible = true;
    press("find", { context: { shift: false } });
    expect(calls).toEqual(["focusOutline"]);
  });

  it("with the left rail closed opens the bar for this document", () => {
    setup();
    press("find", { context: { shift: false } });
    expect(calls).toEqual(["openFindBar:doc"]);
  });

  it("on a .pmd tab tells the pages mode first, with the rail's state", () => {
    const world = setup();
    world.pmdRailId = "a";
    press("find", { context: { shift: false } });
    world.leftVisible = true;
    press("find", { context: { shift: false } });
    expect(calls).toEqual([
      "showPmdForFind:a:false",
      "openFindBar:doc",
      "showPmdForFind:a:true",
      "focusOutline",
    ]);
  });

  it("find-nav steps through an active query, back with shift", () => {
    const world = setup();
    world.editor = fakeEditor();
    find.state = { query: "fox" };
    expect(press("find-nav", { context: { shift: false } }).claimed).toBe(true);
    press("find-nav", { context: { shift: true } });
    expect(calls).toEqual(["findNext", "findPrev"]);
  });

  it("find-nav with no query, or no editor, opens the bar for this document", () => {
    const world = setup();
    press("find-nav", { context: { shift: false } });
    world.editor = fakeEditor();
    find.state = { query: "" };
    press("find-nav", { context: { shift: false } });
    expect(calls).toEqual(["openFindBar:doc", "openFindBar:doc"]);
  });
});

describe("annotation keys", () => {
  it("accepts the active or first pending note from Claude, dismisses with shift", () => {
    const world = setup();
    world.pending = ann("n1", 4);
    expect(press("annotation-accept-or-dismiss", { context: { shift: false } }).claimed).toBe(true);
    press("annotation-accept-or-dismiss", { context: { shift: true } });
    expect(calls).toEqual(["accept:n1", "dismiss:n1"]);
  });

  it("claims the key but decides nothing on the user's own note, or with none", () => {
    const world = setup();
    expect(press("annotation-accept-or-dismiss", { context: {} }).claimed).toBe(true);
    world.pending = ann("mine", 4, "user");
    press("annotation-accept-or-dismiss", { context: {} });
    expect(calls).toEqual([]);
  });

  it("stands down when something nearer already handled the key", () => {
    const world = setup();
    world.pending = ann("n1", 4);
    const inner = el("div");
    inner.addEventListener("keydown", (e) => e.preventDefault());
    press("annotation-accept-or-dismiss", { context: {}, target: inner });
    expect(calls).toEqual([]);
  });

  it("next and prev walk by position, wrap, and scroll to the one they pick", () => {
    const world = setup();
    world.annotations = [ann("late", 30), ann("early", 5), ann("mid", 12)];
    expect(press("annotation-next").claimed).toBe(true);
    world.activeAnnotationId = "late";
    press("annotation-next");
    world.activeAnnotationId = "mid";
    press("annotation-prev");
    world.activeAnnotationId = "early";
    press("annotation-prev");
    expect(calls).toEqual([
      "setActiveAnnotationId:early",
      "scrollTo:early",
      "setActiveAnnotationId:early",
      "scrollTo:early",
      "setActiveAnnotationId:early",
      "scrollTo:early",
      "setActiveAnnotationId:late",
      "scrollTo:late",
    ]);
  });

  it("next and prev with no annotations claim the key and pick nothing", () => {
    setup();
    expect(press("annotation-next").claimed).toBe(true);
    expect(press("annotation-prev").claimed).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe("comment-on-selection", () => {
  it("opens the composer for a selection, claiming the key even from a field", () => {
    const world = setup();
    world.editor = fakeEditor({ from: 3, to: 9 });
    expect(press("comment-on-selection", { target: el("input") }).claimed).toBe(true);
    expect(calls).toEqual(["focusCommentComposer"]);
  });

  it("says so when nothing is selected, or there is no editor", () => {
    const world = setup();
    press("comment-on-selection");
    world.editor = fakeEditor({ from: 3, to: 3 });
    press("comment-on-selection");
    expect(calls).toEqual([
      "notify:comment-shortcut-no-selection",
      "notify:comment-shortcut-no-selection",
    ]);
  });

  it("says so when the selection toolbar is off", () => {
    const world = setup();
    world.editor = fakeEditor({ from: 3, to: 9 });
    world.settings.selectionToolbar = false;
    press("comment-on-selection");
    expect(calls).toEqual(["notify:comment-shortcut-toolbar-off"]);
  });

  for (const surface of [
    "slashMenu",
    "findBar",
    "palette",
    "settings",
    "help",
    "wizard",
    "fileDialog",
    "modelPicker",
    "docModal",
  ] as const) {
    it(`is silent behind an open ${surface}, with the key still claimed`, () => {
      const world = setup();
      world.open[surface] = true;
      // No selection: the toast must not show behind the surface either.
      expect(press("comment-on-selection").claimed).toBe(true);
      world.editor = fakeEditor({ from: 3, to: 9 });
      press("comment-on-selection");
      expect(calls).toEqual([]);
    });
  }
});

describe("the listener itself", () => {
  it("F2 renames the active tab when it is a writable file", () => {
    const world = setup();
    expect(press(null, { init: { key: "F2" } }).claimed).toBe(true);
    expect(calls).toEqual(["startRenameTab"]);
    calls.length = 0;
    for (const id of ["b", "c", null]) {
      world.activeTabId = id;
      expect(press(null, { init: { key: "F2" } }).claimed, String(id)).toBe(false);
    }
    world.activeTabId = "a";
    expect(press(null, { init: { key: "F2" }, target: el("input") }).claimed).toBe(false);
    expect(calls).toEqual([]);
  });

  it("F2 with a modifier is not the rename key, and F2 never reaches the table", () => {
    setup();
    for (const mod of ["ctrlKey", "metaKey", "altKey", "shiftKey"] as const) {
      press(null, { init: { key: "F2", [mod]: true } });
    }
    // A forced match would run if the F2 branch fell through.
    press("settings", { init: { key: "F2" } });
    expect(calls).toEqual(["startRenameTab"]);
  });

  it("uses the real matcher and reads the overrides at key-press time", () => {
    const world = setup();
    // Default: Ctrl+, opens Settings.
    expect(press(null, { init: { key: ",", code: "Comma", ctrlKey: true } }).claimed).toBe(true);
    expect(calls).toEqual(["openSettings"]);
    calls.length = 0;
    // Remapped after the listener was added: the old chord is dead, the new one live.
    world.overrides = new Map([
      ["settings", { code: "KeyK", ctrlOrMeta: true, shift: false, alt: false }],
    ]);
    press(null, { init: { key: ",", code: "Comma", ctrlKey: true } });
    expect(calls).toEqual([]);
    press(null, { init: { key: "k", code: "KeyK", ctrlKey: true } });
    expect(calls).toEqual(["openSettings"]);
  });

  it("a key that matches nothing, or an id with no handler, does nothing", () => {
    setup();
    expect(press(null, { init: { key: "q" } }).claimed).toBe(false);
    expect(press("no-such-shortcut").claimed).toBe(false);
    expect(calls).toEqual([]);
  });

  it("is one listener, removed on teardown", () => {
    const add = vi.spyOn(window, "addEventListener");
    setup();
    expect(add.mock.calls.filter(([type]) => type === "keydown")).toHaveLength(1);
    add.mockRestore();
    dispose?.();
    dispose = null;
    expect(press("settings").claimed).toBe(false);
    expect(calls).toEqual([]);
  });
});
