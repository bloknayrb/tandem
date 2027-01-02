/**
 * #2802: the editor's own shortcuts and the app's both hear a keystroke while
 * the caret is in the document, so a chord both claim does two things at once.
 * `Ctrl+,` opened Settings and made the selection subscript; `Ctrl+Shift+8`
 * made a list and switched to tab 8.
 *
 * The editor half is read from the extensions themselves, inherited shortcuts
 * included, so a Tiptap upgrade or a new extension that adds a clash fails here.
 *
 * Limits: a US layout, and only shortcuts declared through
 * `addKeyboardShortcuts`. A plugin's own `handleKeyDown` (the slash menu, the
 * raw-join guard) is not seen, nor is a chord the user remapped.
 */
import { type AnyExtension, Editor, getExtensionField } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  chordsEqual,
  isBindableChord,
  RESERVED_CHORDS,
} from "../../src/client/actions/keybindings";
import { claimedByFixedShortcut } from "../../src/client/actions/shortcut-conflicts";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { editorCollaboration } from "../../src/client/editor/extensions/collaboration";
import { FindReplaceExtension } from "../../src/client/editor/extensions/find-replace";
import { HighlightViewExtension } from "../../src/client/editor/extensions/highlight-view";
import { MathInputExtension } from "../../src/client/editor/extensions/math-input";
import { PlaintextBreaksExtension } from "../../src/client/editor/extensions/plaintext-breaks";
import { PmdMarksExtension } from "../../src/client/editor/extensions/pmd-marks";
import { SoftWrapExtension } from "../../src/client/editor/extensions/soft-wrap";
import { WikilinkViewExtension } from "../../src/client/editor/extensions/wikilink-view";
import { type KeyboardEventLike, matchShortcut } from "../../src/client/hooks/useAppShortcuts";
import { SRC_FILES } from "../helpers/src-tree.js";

/** Chords both sides claim on purpose, each with why one press is still right. */
const BOTH_ON_PURPOSE: Record<string, string> = {
  "Ctrl+Enter":
    "the app shortcut table's accept returns when the editor already handled the key (#1777)",
  "Ctrl+KeyA": "the app's Select all runs the editor's own command",
};

const NAMED_KEYS = new Set([
  "Enter",
  "Tab",
  "Backspace",
  "Delete",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
]);
const PUNCTUATION: Record<string, string> = { ",": "Comma", ".": "Period", "/": "Slash" };

/** The physical key a ProseMirror key name means on a US keyboard. */
function codeFor(key: string): string {
  if (/^[a-z]$/i.test(key)) return `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  if (NAMED_KEYS.has(key)) return key;
  if (Object.hasOwn(PUNCTUATION, key)) return PUNCTUATION[key];
  throw new Error(`no key code known for "${key}": add it, or this test cannot see its clash`);
}

function eventFor(binding: string): KeyboardEventLike {
  const parts = binding.split(/-(?!$)/);
  const key = parts.pop() as string;
  for (const mod of parts) expect(["Mod", "Ctrl", "Alt", "Shift"], binding).toContain(mod);
  return {
    key,
    code: codeFor(key),
    ctrlKey: parts.includes("Mod") || parts.includes("Ctrl"),
    metaKey: false,
    altKey: parts.includes("Alt"),
    // An upper-case letter is the Caps Lock spelling of the same chord, not Shift.
    shiftKey: parts.includes("Shift"),
  };
}

function chordName(e: KeyboardEventLike): string {
  const mods = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift"].filter(Boolean);
  return [...mods, e.code].join("+");
}

let editor: Editor | undefined;
afterEach(() => {
  editor?.destroy();
  editor = undefined;
});

/** Every binding of every extension, as `[extension, binding]`. */
function editorBindings(extra: AnyExtension[] = []): [string, string][] {
  const live = new Editor({
    element: document.createElement("div"),
    extensions: [
      ...buildSchemaExtensions(),
      editorCollaboration(new Y.Doc()),
      FindReplaceExtension,
      HighlightViewExtension.configure({ getFormat: () => "md" }),
      MathInputExtension.configure({ getFormat: () => "md" }),
      PlaintextBreaksExtension.configure({ getFormat: () => "md" }),
      PmdMarksExtension.configure({ getFormat: () => "md" }),
      SoftWrapExtension.configure({ getFormat: () => "md" }),
      WikilinkViewExtension.configure({ getFormat: () => "md" }),
      ...extra,
    ],
  });
  editor = live;
  return live.extensionManager.extensions.flatMap((ext) => {
    // Resolves an inherited declaration through `.parent`, as Tiptap does.
    const declare = getExtensionField<(() => Record<string, unknown>) | undefined>(
      ext,
      "addKeyboardShortcuts",
      { name: ext.name, options: ext.options, storage: ext.storage, editor: live, type: null },
    );
    return Object.keys(declare?.() ?? {}).map((binding): [string, string] => [ext.name, binding]);
  });
}

function clashes(bindings: [string, string][]): Map<string, string> {
  const found = new Map<string, string>();
  for (const [ext, binding] of bindings) {
    const event = eventFor(binding);
    const app = matchShortcut(event);
    if (app) found.set(chordName(event), `${ext} ${binding} and the app's ${app.id}`);
  }
  return found;
}

describe("editor and app shortcuts (#2802)", () => {
  it("no chord does two things, but for the listed ones", () => {
    const unlisted = [...clashes(editorBindings())].filter(([c]) => !(c in BOTH_ON_PURPOSE));
    expect(unlisted).toEqual([]);
  });

  it("has no stale entry in its list", () => {
    const found = clashes(editorBindings());
    for (const c of Object.keys(BOTH_ON_PURPOSE)) expect([...found.keys()], c).toContain(c);
  });

  it("keeps a custom shortcut off every editor chord it could be set to", () => {
    // `RESERVED_CHORDS` is written by hand; this is what keeps it complete.
    const open = editorBindings()
      .map(([ext, binding]) => ({ ext, binding, event: eventFor(binding) }))
      .filter(({ event }) => !(chordName(event) in BOTH_ON_PURPOSE))
      .filter(({ event }) => {
        const chord = {
          ctrlOrMeta: event.ctrlKey,
          alt: event.altKey,
          shift: event.shiftKey,
          code: event.code,
        };
        return (
          isBindableChord(chord) &&
          claimedByFixedShortcut(chord) === null &&
          !RESERVED_CHORDS.some((reserved) => chordsEqual(reserved.chord, chord))
        );
      })
      .map(({ ext, binding }) => `${ext} ${binding}`);
    expect([...new Set(open)]).toEqual([]);
  });

  it("reads declared, inherited and collaboration shortcuts", () => {
    const names = editorBindings().map(([ext, binding]) => `${ext} ${binding}`);
    expect(names).toContain("bold Mod-b");
    expect(names).toContain("listItem Enter"); // ListItemCheckbox extends the stock list item
    expect(names).toContain("bulletList Mod-Shift-8");
    expect(names).toContain("collaboration Mod-z");
  });

  it("covers every src/client extension that declares shortcuts", () => {
    // A new one must join `editorBindings`, or its clashes go unseen.
    const declaring = [...SRC_FILES]
      .filter(([rel, text]) => rel.startsWith("src/client/") && /addKeyboardShortcuts\b/.test(text))
      .map(([rel]) => rel.replace("src/client/editor/", ""))
      .sort();
    expect(declaring).toEqual([
      "editor-extensions.ts",
      "extensions/collaboration.ts",
      "extensions/find-replace.ts",
      "extensions/highlight-view.ts",
      "extensions/list-item-checkbox.ts",
      "extensions/math-input.ts",
      "extensions/plaintext-breaks.ts",
      "extensions/pmd-marks.ts",
      "extensions/soft-wrap.ts",
      "extensions/wikilink-view.ts",
    ]);
  });
});
