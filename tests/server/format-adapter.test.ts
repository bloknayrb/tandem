import { describe, expect, it } from "vitest";
import * as Y from "yjs";

import { getAdapter } from "../../src/server/file-io/index.js";
import { extractText } from "../../src/server/mcp/document-model.js";

describe("FormatAdapter registry (ADR-036)", () => {
  it("returns markdown adapter for 'md' — save is defined", () => {
    const adapter = getAdapter("md");
    expect(adapter.save).toBeDefined();
  });

  it("returns plaintext adapter for 'txt' — save is defined", () => {
    const adapter = getAdapter("txt");
    expect(adapter.save).toBeDefined();
  });

  it("returns pmd adapter for 'pmd' — save is omitted, the file is merged by pmd-save", () => {
    expect(getAdapter("pmd").save).toBeUndefined();
  });

  it("falls back to plaintext for unknown formats — save is defined", () => {
    const adapter = getAdapter("xyz");
    expect(adapter.save).toBeDefined();
  });
});

describe("PlaintextAdapter — two-phase parse/apply", () => {
  it("parse returns { format: 'other' }; apply round-trips through save", async () => {
    const adapter = getAdapter("txt");
    const doc = new Y.Doc();
    const prepared = await adapter.parse("Hello\nWorld");
    expect(prepared.format).toBe("other");
    expect(prepared.issues).toEqual([]);
    const applyIssues = adapter.apply(doc, prepared);
    expect(applyIssues).toEqual([]);
    const output = adapter.save?.(doc);
    expect(output).toBe("Hello\nWorld");
  });
});

describe("MarkdownAdapter — two-phase parse/apply", () => {
  it("round-trips basic markdown via parse + apply", async () => {
    const adapter = getAdapter("md");
    const doc = new Y.Doc();
    const prepared = await adapter.parse("# Title\n\nA paragraph.");
    expect(prepared.format).toBe("md");
    expect(prepared.issues).toEqual([]);
    expect(adapter.apply(doc, prepared)).toEqual([]);
    const output = adapter.save?.(doc);
    expect(output).toContain("# Title");
    expect(output).toContain("A paragraph.");
  });

  it("preserves heading structure", async () => {
    const adapter = getAdapter("md");
    const doc = new Y.Doc();
    adapter.apply(doc, await adapter.parse("## Sub\n\nText"));
    const text = extractText(doc);
    expect(text).toBe("## Sub\nText");
  });

  it("preserves GFM tables through the adapter path", async () => {
    const adapter = getAdapter("md");
    const doc = new Y.Doc();
    const prepared = await adapter.parse(
      ["| Name | Score |", "| :--- | ---: |", "| Ada | **99** |", "| Empty |  |"].join("\n"),
    );
    adapter.apply(doc, prepared);

    const output = adapter.save?.(doc);
    // Unpadded since #1448 (`tablePipeAlign: false`): cell width no longer
    // depends on the widest value in the column, so editing one cell stops
    // reflowing every other row.
    expect(output).toContain("| Name | Score |");
    expect(output).toContain("| :- | -: |");
    expect(output).toContain("| Ada | **99** |");
    expect(output).toContain("| Empty | |");
  });

  it("apply runs inside an externally-provided transact (single-transact invariant)", async () => {
    const adapter = getAdapter("md");
    const doc = new Y.Doc();
    const prepared = await adapter.parse("# Heading");

    let transactCount = 0;
    doc.on("afterTransaction", () => {
      transactCount += 1;
    });

    // biome-ignore lint/suspicious/noExplicitAny: Y.Doc.transact second arg.
    (doc as any).transact(() => {
      adapter.apply(doc, prepared);
    }, "test");

    // Apply must NOT open its own transact — the populate should be one
    // atomic update (load-bearing for #609 large-doc client freeze).
    expect(transactCount).toBe(1);
  });

  it("keeps a [[link]] and an embed as text, and says nothing of them", async () => {
    // The editor draws the link over this text (`wikilink-view.ts`).
    const adapter = getAdapter("md");
    const doc = new Y.Doc();
    const source = "See [[Note|it]] and ![[image.png]]\n";
    expect(adapter.apply(doc, await adapter.parse(source))).toEqual([]);
    expect(doc.getXmlFragment("default").toString()).toBe(
      "<paragraph>See [[Note|it]] and ![[image.png]]</paragraph>",
    );
    expect(adapter.save?.(doc)).toBe(source);
  });
});
