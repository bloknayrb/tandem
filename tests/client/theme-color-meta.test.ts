import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { THEMES } from "../../src/client/hooks/useTandemSettings.js";
import { THEME_COLOR_META } from "../../src/client/hooks/useTheme.svelte.js";

vi.mock(import("../../src/client/cowork/cowork-helpers.js"), () => ({
  isTauriRuntime: vi.fn(() => false),
}));

// The pre-paint script in index.html sets <meta name="theme-color"> before
// Svelte mounts; syncThemeColorMeta sets it afterwards. Nothing else couples
// the two copies of each colour, so a drift would flash the browser chrome.
describe("theme-color meta values", () => {
  const html = readFileSync("index.html", "utf-8");
  const script = html.slice(html.lastIndexOf("<script>"));

  for (const [theme, hex] of Object.entries(THEME_COLOR_META)) {
    it(`${theme} uses ${hex} in the pre-paint script too`, () => {
      expect(script).toContain(hex);
    });
  }

  it("the pre-paint script accepts every explicit theme", () => {
    for (const theme of THEMES.filter((t) => t !== "system")) {
      expect(script).toContain(`pref === "${theme}"`);
    }
  });
});
