/**
 * Every colour rule that can reach the editor's text, with what it does on the
 * white pages of the page-editing mode (plan 4.4 §3).
 *
 * The bug this closes: the dark theme's `--tandem-fg` (near-white) reached text
 * the colour sheet gives no run colour (typed at a block's start, after Enter,
 * inside a link), so it was drawn white on a white page. A new colour rule on
 * editor content must take one of the verdicts below, or this test fails:
 *
 *   excluded     its editor root is `:where(:not(.pmd-pe-on))`, so it never
 *                applies in the mode (`:where` keeps its specificity unchanged);
 *   transparent  it only sets `transparent` / `inherit`, which hides or follows;
 *   overridden   MODE_CSS has the same selector under `.pmd-pe-on`, black, and
 *                is adopted after every document sheet, so it wins the tie;
 *   scoped       a Svelte component's own rule, scoped to that component;
 *   widget       it styles a widget, and the mode hides other plugins' widgets;
 *   animates     it only animates a colour MODE_CSS sets black on that element.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MODE_CSS } from "../../../src/client/editor/pmd-page-edit/mode-css.js";
import { bundledCssFiles, cssRulesBySelector, styleBlocks } from "../../helpers/css-source.js";

const EDITOR = /\.tandem-editor|\.ProseMirror|\.tiptap|\[data-tandem-author/;
const COLOUR = /(?:^|[;\s])((?:caret-)?color)\s*:\s*([^;]+)/g;
const EXCLUDED = /\.(?:tandem-editor|ProseMirror):where\(:not\(\.pmd-pe-on\)\)/;

/** Rules MODE_CSS answers, as the selector each has there under `.pmd-pe-on`. */
const OVERRIDDEN: Record<string, string> = {
  ".tandem-editor": ".pmd-pe-on",
  ".tandem-editor a[href]:not([data-tandem-link-blocked])":
    ".pmd-pe-on a[href]:not([data-tandem-link-blocked])",
  ".tandem-editor a[data-tandem-link-blocked]": ".pmd-pe-on a[data-tandem-link-blocked]",
  // The page body's colour reaches the editor only by inheritance from its root.
  body: ".pmd-pe-on",
};

/** Widgets the mode hides (`.ProseMirror-widget:not([class*="pmd-pe-"])`). */
const WIDGETS = new Set([
  ".tandem-editor .tandem-heading-chevron",
  ".tandem-editor .tandem-heading-chevron:hover",
  ".tandem-editor .pmd-id-tag",
]);

/** Transitions only, on elements whose colour MODE_CSS sets (`.pmd-pe-on [data-tandem-author]`). */
const ANIMATES = new Set([".ProseMirror [data-tandem-author]"]);

function sources(): Array<[string, string]> {
  const out: Array<[string, string]> = bundledCssFiles("src/client").map((f) => [
    f,
    styleBlocks(f),
  ]);
  const html = readFileSync("index.html", "utf8");
  const inline = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
  out.push(["index.html", inline.join("\n")]);
  return out;
}

/** A selector with no class, id or attribute: it can match editor content. */
function classless(selector: string): boolean {
  return !/[.#[]/.test(selector.replace(/:[a-z-]+(\([^)]*\))?/g, ""));
}

function verdict(file: string, selector: string, values: string[]): string | null {
  if (EXCLUDED.test(selector)) return "excluded";
  if (values.every((v) => /^(transparent|inherit)$/.test(v))) return "transparent";
  if (selector in OVERRIDDEN) return "overridden";
  if (WIDGETS.has(selector)) return "widget";
  if (ANIMATES.has(selector) && values.every((v) => v === "animated")) return "animates";
  if (file.endsWith(".svelte") && !selector.includes(":global")) return "scoped";
  return null;
}

describe("colour rules on editor text in the page-editing mode", () => {
  const found: Array<{ file: string; selector: string; verdict: string | null }> = [];
  for (const [file, css] of sources()) {
    for (const rule of cssRulesBySelector(css)) {
      const values = [...rule.body.matchAll(COLOUR)].map((m) =>
        m[2].replace(/\s*!important$/, "").trim(),
      );
      // A transition on colour is a colour rule too: it animates the ink in.
      // (`color` itself, not `border-color` or `background-color`).
      const animates = /(?:^|[;\s])transition(?:-property)?\s*:[^;]*(?:^|[\s:,])color\b/.test(
        rule.body,
      );
      if (values.length === 0 && !animates) continue;
      for (const selector of rule.fullSelectors) {
        if (!EDITOR.test(selector) && !classless(selector)) continue;
        found.push({
          file,
          selector,
          verdict: verdict(file, selector, animates ? [...values, "animated"] : values),
        });
      }
    }
  }

  it("finds the rules it is about", () => {
    expect(found.length).toBeGreaterThan(30);
    expect(found.filter((f) => f.verdict === "excluded").length).toBeGreaterThan(20);
  });

  it("gives every rule a verdict", () => {
    expect(found.filter((f) => f.verdict === null)).toEqual([]);
  });

  it("answers every overridden rule in MODE_CSS, in black", () => {
    const bare = MODE_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = cssRulesBySelector(bare);
    for (const [from, to] of Object.entries(OVERRIDDEN)) {
      const body = rules
        .filter((r) => r.selectors.includes(to))
        .map((r) => r.body)
        .join("; ");
      expect(body, `${from} -> ${to}`).toMatch(/(?:^|; )color: #000000/);
      expect(body, `${from} -> ${to}`).toMatch(/(?:^|; )caret-color: #000000/);
    }
    // The widget and animates verdicts rest on these two MODE_CSS rules.
    expect(bare).toContain(
      '.pmd-pe-on .ProseMirror-widget:not([class*="pmd-pe-"]) { display: none !important; }',
    );
    expect(rules.some((r) => r.selectors.includes(".pmd-pe-on [data-tandem-author]"))).toBe(true);
    // Each overridden rule really exists, so a renamed one cannot leave a stale row.
    for (const from of Object.keys(OVERRIDDEN))
      expect(
        found.some((f) => f.selector === from && f.verdict === "overridden"),
        from,
      ).toBe(true);
  });
});
