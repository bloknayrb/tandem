import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The editor's scroller is inert while a `.pmd`'s pages cover it, so a banner
 * mounted straight in it can't be answered there. Nothing mounts App in tests,
 * so its source is read; tests/e2e/pmd-pages-banners.spec.ts clicks one.
 */
const app = readFileSync(join(process.cwd(), "src/client/App.svelte"), "utf8");

describe("the document's banners", () => {
  it("are mounted by App only through DocumentBanners, in the text or on the pages", () => {
    const column = app.slice(app.indexOf("{#snippet editorColumn()}"));
    expect(column.match(/<\w*Banner\w*/g)).toEqual(["<DocumentBanners"]);
    expect(column).toMatch(/<DocumentBanners\b[^>]*over=\{pagesOverText\}/);
    expect(column).toMatch(/<PmdPages\b[^\n]*bind:overText=\{pagesOverText\}/);
  });

  it("share one sticky box if they stick, so none lies over another's buttons", () => {
    const dir = join(process.cwd(), "src/client/components");
    const source = (name: string) => readFileSync(join(dir, `${name}.svelte`), "utf8");
    const all = source("DocumentBanners");
    const box = all.slice(all.indexOf('<div class="tandem-sticky-banners">'));
    const mounted = (part: string) => [...part.matchAll(/<(\w+Banner)\b/g)].map((m) => m[1]);
    const sticky = mounted(all).filter((name) => source(name).includes("tandem-banner--sticky"));
    expect(sticky.length).toBeGreaterThan(1);
    expect(mounted(box.slice(0, box.indexOf("</div>")))).toEqual(sticky);
  });
});
