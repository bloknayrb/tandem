import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { loadMarkdown } from "../../src/server/file-io/markdown.js";

/**
 * `docs/lessons-learned.md` §33 states WHERE a hostile hyperlink is stopped,
 * and the point of #1409 is that it once named the wrong layer. That defect was
 * invisible for as long as it existed because nothing connected the prose to
 * the code.
 *
 * The bullet deliberately does NOT transcribe the editor's `isAllowedUri`
 * expression: a copied expression is a second source of truth that goes stale
 * the moment the real one is edited (#1537 / PR #1568 rewrite that exact line).
 * What it does assert is that `.md` import (`mdast-ydoc.ts`) writes `node.url`
 * verbatim, so the render-time guard is the ONLY layer.
 *
 * Add an import-time layer and the lesson becomes false again, silently. These
 * assertions describe layers, not safety: whether the render-time guard is
 * adequate is tracked in `docs/security.md#open-findings` (#1420), and nothing
 * here should be read as answering that.
 */

const repoRoot = path.resolve(__dirname, "../..");

/** The href on the first inline segment of the first block, or `undefined`. */
function firstLinkHref(doc: Y.Doc): string | undefined {
  const block = doc.getXmlFragment("default").get(0) as Y.XmlElement;
  const delta = (block.get(0) as Y.XmlText).toDelta() as Array<{
    attributes?: { link?: { href?: string } };
  }>;
  return delta[0]?.attributes?.link?.href;
}

function markdownHref(url: string): string | undefined {
  const doc = new Y.Doc();
  try {
    loadMarkdown(doc, `[click](${url})\n`);
    return firstLinkHref(doc);
  } finally {
    doc.destroy();
  }
}

describe("lessons-learned §33 — .md import has no href layer at all", () => {
  it.each(["https://example.com/x", "javascript:alert(1)", "ms-msdt:/id", "docs/spec.md"])(
    "writes %s verbatim",
    (url) => {
      expect(markdownHref(url)).toBe(url);
    },
  );
});

describe("lessons-learned §33 — the bullet names the layers, not an expression", () => {
  const bullet = (() => {
    const md = readFileSync(path.join(repoRoot, "docs/lessons-learned.md"), "utf-8");
    const found = md
      .split("\n")
      .find((l) => l.startsWith("- Imported Markdown can contain `javascript:` URLs"));
    expect(found, "the §33 hyperlink bullet moved or was reworded away").toBeDefined();
    return found as string;
  })();

  it("names mdast-ydoc.ts as the importer that does not sanitize", () => {
    expect(bullet).toContain("mdast-ydoc.ts");
  });

  it("does not transcribe the isAllowedUri expression (that is #1537's moving target)", () => {
    // The composed expression is the part that goes stale — PR #1568 rewrites
    // this exact line. Naming a symbol in passing is fine; copying the union
    // is not.
    expect(bullet).not.toContain("isAllowedUri:");
    expect(bullet).not.toContain("defaultValidate(url)");
    expect(bullet).not.toContain("isSchemelessPathHref(url)");
  });

  it("defers the safety question to the open-findings register", () => {
    expect(bullet).toContain("security.md#open-findings");
    const security = readFileSync(path.join(repoRoot, "docs/security.md"), "utf-8");
    expect(security).toMatch(/^## Open findings$/m);
  });
});
