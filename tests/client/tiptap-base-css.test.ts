/**
 * `tiptap-base.css` stands in for the <style> element Tiptap adds at run time,
 * which the desktop app's CSP blocks. It must say what the installed Tiptap
 * says, and the editor must not add the blocked one as well.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { stripCssComments } from "../helpers/css-source";

const ROOT = path.resolve(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf-8");

/** One declaration or brace per entry, without comments or spacing. */
function parts(css: string): string[] {
  return stripCssComments(css)
    .split(/(?<=[{};])/)
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

describe("tiptap-base.css", () => {
  it("matches the stylesheet in the installed Tiptap", () => {
    const entry = createRequire(import.meta.url).resolve("@tiptap/core");
    const source = readFileSync(path.join(path.dirname(entry), "../src/style.ts"), "utf-8");
    const upstream = parts(source.slice(source.indexOf("`") + 1, source.lastIndexOf("`")));
    // Tiptap writes a fallback first; every engine Tandem supports has `break-spaces`.
    const fallback = upstream.indexOf("white-space: pre-wrap;");
    expect(upstream[fallback + 1]).toBe("white-space: break-spaces;");
    upstream.splice(fallback, 1);
    const [copy, own] = read("src/client/editor/tiptap-base.css").split(
      "/* Tandem's own from here",
    );
    expect(own, "the marker that ends the copied part").toBeDefined();
    expect(parts(copy)).toEqual(upstream);
  });

  it("is loaded before editor.css, with Tiptap's own injection off", () => {
    const editor = read("src/client/editor/Editor.svelte");
    const base = editor.indexOf('import "./tiptap-base.css";');
    expect(base).toBeGreaterThan(-1);
    expect(editor.indexOf('import "./editor.css";')).toBeGreaterThan(base);
    expect(editor).toContain("injectCSS: false");
  });
});
