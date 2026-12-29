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
    expect(column.match(/<\w*Banner\w*/g)).toBeNull();
    expect(app.match(/<DocumentBanners\b/g)).toHaveLength(1);
    expect(column).toContain("{#if !pagesCover}{@render documentBanners()}{/if}");
    expect(column).toMatch(/<PmdPages\b[^\n]*banners=\{documentBanners\}/);
  });
});
