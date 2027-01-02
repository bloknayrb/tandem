import { describe, expect, it } from "vitest";
import { stripAppComments } from "../helpers/app-source";
import { cssRulesBySelector } from "../helpers/css-source";
import { SRC_FILES } from "../helpers/src-tree";

/**
 * Every window and menu has a Console look.
 *
 * The Console theme draws a window from a hook class on its card
 * (`console-window`, `console-menu`, `console-bar`; see console-windows.css). A
 * surface without one keeps the default rounded card, white hairline and small
 * grey buttons, which is how the connect-your-AI window, the find bar, and six
 * other surfaces came to look like a different program in that theme. Nothing else
 * notices: the markup is valid and the other themes are unaffected.
 *
 * Limits. It counts per file, so a second surface added to a file whose first
 * has a class is caught only because the counts differ, and a class put on the
 * wrong element, or missing from one of two cards that share a dialog, is not
 * caught at all. It sees literal roles only, not a role
 * built from an expression. How the surfaces look is for the E2E specs.
 */

const SURFACE =
  /<dialog\b|(?<!\[)\brole="(?:dialog|alertdialog|menu|listbox)"|setAttribute\("role", "(?:dialog|menu|listbox)"\)/g;
const HOOK = /\bconsole-(?:window|menu|bar)\b/g;

/** Drawn by name in a Console sheet instead, with the class whose rule draws or colors the edge. */
const BY_NAME: Record<string, string> = {
  "components/CommandPalette.svelte": ".palette-modal",
  "components/HelpModal.svelte": ".shortcut-modal",
  "components/SettingsModal.svelte": ".settings-modal",
  "shell/DecorationsMenu.svelte": ".menu-wrap .menu",
  "shell/DisplayMenu.svelte": ".dm-menu",
  "shell/InsertMenu.svelte": ".dm-menu",
  "shell/TitleBar.svelte": ".brand-menu",
  "tabs/NewTabMenu.svelte": ".nt-morph",
};

const surfaces = [...SRC_FILES]
  .filter(([file]) => /^src\/client\/.*\.(?:svelte|ts)$/.test(file))
  .map(([file, source]) => {
    const text = stripAppComments(source);
    return {
      file: file.slice("src/client/".length),
      count: text.match(SURFACE)?.length ?? 0,
      hooks: text.match(HOOK)?.length ?? 0,
    };
  })
  .filter(({ count }) => count > 0);

/** Selector text of every Console rule that draws an edge. */
const framed = [...SRC_FILES]
  .filter(([file]) => /^src\/client\/shell\/console-.*\.css$/.test(file))
  .flatMap(([, source]) => cssRulesBySelector(source))
  .filter(({ body }) => /(?:^|;)\s*border(?:-width|-color|-left|-block)?\s*:/.test(body))
  .flatMap(({ fullSelectors }) => fullSelectors);

describe("Console windows and menus", () => {
  it("finds the surfaces it is about", () => {
    const files = surfaces.map(({ file }) => file);
    expect(files).toContain("components/IntegrationWizardModal.svelte");
    expect(files).toContain("editor/find-replace/FindReplaceBar.svelte");
    expect(files).toContain("editor/slash-menu/extension.ts");
  });

  it.each(surfaces.filter(({ file }) => !(file in BY_NAME)))(
    "$file marks each window or menu with a console class",
    ({ count, hooks }) => {
      expect(hooks).toBeGreaterThanOrEqual(count);
    },
  );

  it.each(Object.entries(BY_NAME))("%s is still drawn by %s", (file, selector) => {
    expect(surfaces.map((s) => s.file)).toContain(file);
    expect(framed.filter((rule) => rule.includes(selector))).not.toEqual([]);
  });

  it.each(["console-window", "console-menu", "console-bar"])("%s has a frame", (name) => {
    expect(framed).toContain(`:root[data-theme="console"] .${name}`);
  });
});
