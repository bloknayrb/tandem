import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { stampClaudeAuthorshipWholeDoc } from "../../src/server/mcp/authorship-stamp.js";
import { extractText } from "../../src/server/mcp/document-model.js";
import { Y_MAP_AUTHORSHIP } from "../../src/shared/constants.js";
import type { AuthorshipRange } from "../../src/shared/types.js";
import { makeMarkdownDoc } from "../helpers/ydoc-factory.js";

/**
 * Issue #937: tandem_open's `authoredBy: "claude"` affordance stamps Claude
 * authorship across a freshly-loaded, wholesale-written document.
 */
describe("stampClaudeAuthorshipWholeDoc — whole-document authorship (#937)", () => {
  const MULTI_BLOCK_MD = "# Heading One\n\nFirst body paragraph.\n\nSecond body paragraph.";

  /** Collect Claude authorship entries sorted by their flat range start. */
  function claudeEntries(doc: Y.Doc): AuthorshipRange[] {
    const map = doc.getMap(Y_MAP_AUTHORSHIP);
    const out: AuthorshipRange[] = [];
    map.forEach((value) => {
      const e = value as AuthorshipRange;
      if (e.author === "claude") out.push(e);
    });
    return out.sort((a, b) => a.range.from - b.range.from);
  }

  it("stamps one Claude entry per top-level element, each with a non-undefined relRange", () => {
    const doc = makeMarkdownDoc(MULTI_BLOCK_MD);
    stampClaudeAuthorshipWholeDoc(doc);

    const entries = claudeEntries(doc);
    // 3 top-level elements: heading + 2 paragraphs.
    expect(entries).toHaveLength(3);

    // Every entry must carry a CRDT anchor — proves the heading-prefix
    // anchoring bug (whole-doc [0, len] range degrading to flat-only) is avoided.
    for (const e of entries) {
      expect(e.relRange).toBeDefined();
    }

    // Each range must cover the element's POST-PREFIX text content.
    const flat = extractText(doc);
    expect(flat.slice(entries[0].range.from, entries[0].range.to)).toBe("Heading One");
    expect(flat.slice(entries[1].range.from, entries[1].range.to)).toBe("First body paragraph.");
    expect(flat.slice(entries[2].range.from, entries[2].range.to)).toBe("Second body paragraph.");
  });

  it("is idempotent — re-stamping yields the same entry count and IDs (no duplicates)", () => {
    const doc = makeMarkdownDoc(MULTI_BLOCK_MD);
    stampClaudeAuthorshipWholeDoc(doc);
    const first = claudeEntries(doc).map((e) => e.id);

    // Re-open / force-reload simulation: re-run the stamp on the same content.
    stampClaudeAuthorshipWholeDoc(doc);
    const second = claudeEntries(doc).map((e) => e.id);

    expect(second).toEqual(first);
    expect(second).toHaveLength(3);
  });

  it("drops split siblings, so re-stamping after a client split stays idempotent", () => {
    // THE OTHER HALF OF THE `claude-block-{i}` CONTRACT, and the test above
    // cannot see it: it re-stamps an UNMODIFIED document, where no split has
    // happened, so it stays green while the mechanism it names is half broken.
    //
    // When an insertion lands inside a stamped block the client splits that
    // entry into `{id}`, `{id}#1`, ... (#1471 gap 3). Re-setting `claude-block-1`
    // alone would restore the whole-block range ON TOP of pieces that are
    // still in the map, painting the same characters twice and silently
    // undoing the split — durably, since the authorship map is persisted
    // wholesale into the session file. The derived ids exist precisely so this
    // pass can find the family it no longer fully owns.
    const doc = makeMarkdownDoc(MULTI_BLOCK_MD);
    stampClaudeAuthorshipWholeDoc(doc);
    const map = doc.getMap(Y_MAP_AUTHORSHIP);

    const base = claudeEntries(doc).find((e) => e.id === "claude-block-1") as AuthorshipRange;
    expect(base, "the fixture depends on this key existing").toBeDefined();

    // Stand in for the client split: the base entry shrinks and two siblings
    // appear, one of them itself split again.
    map.set("claude-block-1#1", { ...base, id: "claude-block-1#1" });
    map.set("claude-block-1#1#2", { ...base, id: "claude-block-1#1#2" });
    // A same-prefix key that is NOT a sibling — `claude-block-10` must survive,
    // which is what forces the `#` in the prefix test rather than a bare
    // `startsWith(base)`.
    map.set("claude-block-10", { ...base, id: "claude-block-10" });
    expect(map.size).toBe(6);

    // From block 1, as an append does: a whole-document stamp (index 0) sweeps
    // every colour of Claude's, since it covers them all (#1517).
    stampClaudeAuthorshipWholeDoc(doc, 1);

    expect([...map.keys()].sort()).toEqual(
      ["claude-block-0", "claude-block-1", "claude-block-10", "claude-block-2"].sort(),
    );
  });

  it("preserves pre-existing user authorship ranges (never bulk-clears the map)", () => {
    const doc = makeMarkdownDoc(MULTI_BLOCK_MD);
    const map = doc.getMap(Y_MAP_AUTHORSHIP);

    // A user reclaimed a block by editing it (browser-added entry).
    const userEntry: AuthorshipRange = {
      id: "user-reclaimed",
      author: "user",
      range: { from: 0 as any, to: 5 as any },
      timestamp: Date.now(),
    };
    map.set(userEntry.id, userEntry);

    stampClaudeAuthorshipWholeDoc(doc);

    expect(map.get("user-reclaimed")).toBeDefined();
    expect((map.get("user-reclaimed") as AuthorshipRange).author).toBe("user");
    expect(claudeEntries(doc)).toHaveLength(3);
  });

  it("keeps stamped ranges resolvable after a subsequent edit (CRDT survival)", () => {
    const doc = makeMarkdownDoc(MULTI_BLOCK_MD);
    stampClaudeAuthorshipWholeDoc(doc);
    const before = claudeEntries(doc);

    // Edit the first paragraph's text — CRDT relRange should track it.
    const fragment = doc.getXmlFragment("default");
    const para = fragment.get(1) as Y.XmlElement;
    const textNode = para.get(0) as Y.XmlText;
    textNode.insert(0, "Edited ");

    // relRanges resolve to live items (createAbsolutePositionFromRelativePosition
    // returns non-null), proving the anchors survived the edit.
    for (const e of before) {
      if (!e.relRange) continue;
      const fromRel = Y.createRelativePositionFromJSON(e.relRange.fromRel);
      const toRel = Y.createRelativePositionFromJSON(e.relRange.toRel);
      expect(Y.createAbsolutePositionFromRelativePosition(fromRel, doc)).not.toBeNull();
      expect(Y.createAbsolutePositionFromRelativePosition(toRel, doc)).not.toBeNull();
    }
  });

  it("stamps nothing on an empty document", () => {
    const doc = new Y.Doc();
    stampClaudeAuthorshipWholeDoc(doc);
    expect(doc.getMap(Y_MAP_AUTHORSHIP).size).toBe(0);
  });
});
