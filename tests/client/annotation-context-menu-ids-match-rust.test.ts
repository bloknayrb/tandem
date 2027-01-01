import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTEXT_MENU_ACTION_IDS } from "../../src/client/editor/context-menu/types.js";
import { ANNOTATION_CONTEXT_MENU_ACTION_IDS } from "../../src/client/panels/annotation-context-menu.js";
import { rustSources } from "../docs/rust-sources.js";

const rust = readFileSync(join(__dirname, "../../src-tauri/src/context_menu.rs"), "utf8");
// Only the production spec builders, not the test modules' fixtures.
const production = rust.slice(0, rust.indexOf("#[cfg(test)]"));

/**
 * The closed `ctx:annotation:*` id set exists twice: Rust emits the ids and the
 * webview validates them. An id Rust emits that the TS set lacks is dropped by
 * `isAnnotationContextMenuActionId`, giving a menu item that does nothing and a
 * test suite that stays green. Compare the two sets from source (#2360 added
 * `resolve` on both sides).
 */
describe("annotation context-menu action ids: Rust and TS agree", () => {
  const rustIds = [...new Set(production.match(/"ctx:annotation:[A-Za-z]+"/g) ?? [])]
    .map((s) => s.slice(1, -1))
    .sort();

  it("finds the ids at all (a zero-length set would satisfy the comparison)", () => {
    expect(rustIds.length).toBeGreaterThanOrEqual(7);
    expect(rustIds).toContain("ctx:annotation:resolve");
  });

  it("emits exactly the ids the webview accepts", () => {
    expect(rustIds).toEqual([...ANNOTATION_CONTEXT_MENU_ACTION_IDS].sort());
  });
});

/** The same hazard for the editor's own menu, whose ids share the file. */
describe("editor context-menu action ids: Rust and TS agree", () => {
  it("emits exactly the ids the webview accepts", () => {
    const rustIds = [...new Set(production.match(/"ctx:[A-Za-z:]+"/g) ?? [])]
      .map((s) => s.slice(1, -1))
      .filter((id) => !/^ctx:(annotation|tab):/.test(id))
      .sort();
    expect(rustIds).toEqual([...CONTEXT_MENU_ACTION_IDS].sort());
  });
});

/**
 * The OS's own Undo and Redo run the webview's history, which would take back an
 * accepted suggestion or a remote edit behind Tandem's, and its Select All leaves
 * out an image or a table at the edge of the document. Not seen here: the macOS menu
 * bar, where `Menu::default` brings its own Edit menu.
 */
describe("no menu we build uses the OS's own Undo, Redo or Select All", () => {
  const sources = rustSources();
  it("reads the file that builds the menus", () => {
    expect(sources.map((s) => s.rel)).toContain("src-tauri/src/context_menu.rs");
  });
  it.each(sources)("$rel", ({ code }) => {
    expect(code).not.toMatch(
      /PredefinedMenuItem::(undo|redo|select_all)\(|\.(undo|redo|select_all)\(\)/,
    );
  });
});
