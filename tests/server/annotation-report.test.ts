/**
 * The Markdown report behind `tandem_exportAnnotations`
 * (`src/server/file-io/annotation-report.ts`), including the ADR-027 checks it
 * repeats for itself.
 */
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { exportAnnotations } from "../../src/server/file-io/annotation-report.js";
import { extractText } from "../../src/server/mcp/document.js";
import type { Annotation, AnnotationReply } from "../../src/shared/types.js";
import { range } from "../helpers/positions.js";
import { makeAnnotation, makeDoc } from "../helpers/ydoc-factory.js";

let doc: Y.Doc;

afterEach(() => {
  doc?.destroy();
});

describe("exportAnnotations", () => {
  it('returns "no annotations" for empty list', () => {
    doc = new Y.Doc();
    const result = exportAnnotations(doc, []);
    expect(result).toContain("No annotations available for export");
  });

  it("excludes notes entirely (ADR-027 defense-in-depth)", () => {
    doc = makeDoc("Hello world test content");

    const annotations: Annotation[] = [
      makeAnnotation({
        id: "n1",
        type: "note",
        range: range(0, 5),
        content: "Personal reminder",
      }),
    ];

    // A list of only notes is treated as empty — notes are user-private and
    // must never appear in an export, regardless of the caller.
    const result = exportAnnotations(doc, annotations);
    expect(result).not.toContain("## Notes");
    expect(result).not.toContain("Personal reminder");
    expect(result).toContain("No annotations available for export");
  });

  it("filters out notes even when mixed with visible annotations", () => {
    doc = makeDoc("Hello world test content");

    const annotations: Annotation[] = [
      makeAnnotation({
        id: "c1",
        type: "comment",
        range: range(0, 5),
        content: "Public comment",
      }),
      makeAnnotation({
        id: "n1",
        type: "note",
        range: range(6, 11),
        content: "Private reminder",
      }),
    ];

    const result = exportAnnotations(doc, annotations);
    expect(result).toContain("Public comment");
    expect(result).not.toContain("Private reminder");
    expect(result).not.toContain("## Notes");
  });

  // #1823 item 4: the caller's refresh verdict renders as one `Anchor:` line
  // under its own item, and an absent verdict renders nothing.
  it("renders an Anchor line only for items the caller marked degraded or failed", () => {
    doc = makeDoc("Hello world test content");

    const result = exportAnnotations(doc, [
      makeAnnotation({ id: "h", type: "comment", range: range(0, 5), content: "healthy" }),
      {
        ...makeAnnotation({ id: "d", type: "comment", range: range(6, 11), content: "drifted" }),
        anchor: "degraded",
      },
      {
        ...makeAnnotation({ id: "f", type: "comment", range: range(12, 16), content: "inverted" }),
        anchor: "failed",
      },
    ]);

    const lines = result.split("\n");
    const anchorLines = lines.filter((l) => l.includes("Anchor:"));
    expect(anchorLines).toHaveLength(2);
    expect(anchorLines[0]).toMatch(/^ {2}- Anchor: Degraded — /);
    expect(anchorLines[1]).toMatch(/^ {2}- Anchor: Failed — .*inverted/);
    // Each line sits directly under its own item's Status line.
    const itemOf = (needle: string) => lines.findIndex((l) => l.startsWith(`- **"${needle}"**`));
    expect(lines[itemOf("world") + 2]).toBe(anchorLines[0]);
    expect(lines[itemOf("test") + 2]).toBe(anchorLines[1]);
    expect(lines[itemOf("Hello") + 2]).not.toContain("Anchor:");
  });

  it("generates markdown grouped by type", () => {
    doc = makeDoc("Hello world test content");

    const annotations: Annotation[] = [
      makeAnnotation({
        id: "h1",
        type: "highlight",
        range: range(0, 5),
        content: "",
        color: "yellow",
      }),
      makeAnnotation({
        id: "c1",
        type: "comment",
        range: range(6, 11),
        content: "Nice word",
      }),
      makeAnnotation({
        id: "s1",
        type: "comment",
        range: range(0, 5),
        content: "More casual",
        suggestedText: "Hi",
      }),
    ];

    const result = exportAnnotations(doc, annotations);
    expect(result).toContain("## Highlights");
    expect(result).toContain("## Comments");
    expect(result).toContain("## Suggestions");
    expect(result).toContain("Nice word");
    expect(result).toContain('Replace with: "Hi"');
    expect(result).toContain("More casual");
    expect(result).toContain("Color: yellow");
  });

  it("includes text snippet from document", () => {
    doc = makeDoc("The quick brown fox");
    const annotations = [makeAnnotation({ range: range(4, 9), content: "fast animal" })];
    const result = exportAnnotations(doc, annotations);
    expect(result).toContain("quick");
  });

  function reply(overrides: Partial<AnnotationReply>): AnnotationReply {
    return {
      id: "r",
      annotationId: "c1",
      author: "user",
      text: "",
      timestamp: 0,
      ...overrides,
    };
  }

  it("quotes the annotated text below headings (#2112)", () => {
    doc = makeDoc("# Title\n## Section\nHello world");
    // Flat offsets include heading prefixes: "world" sits at 25..30.
    expect(extractText(doc).slice(25, 30)).toBe("world");
    const result = exportAnnotations(doc, [
      makeAnnotation({ range: range(25, 30), content: "noun" }),
    ]);
    expect(result).toContain('**"world"**');
  });

  it("an excerpt spanning into a heading stays inside its list item", () => {
    doc = makeDoc("Hello world\n\n## Section\n\nMore text");
    const text = extractText(doc);
    const from = text.indexOf("world");
    const to = text.indexOf("Sect") + "Sect".length;
    // The raw flat slice carries the block separator and the heading prefix.
    expect(text.slice(from, to)).toMatch(/\n## Sect$/);
    const result = exportAnnotations(doc, [
      makeAnnotation({ range: range(from, to), content: "first line\nsecond line" }),
    ]);
    expect(result).toContain('**"world ## Sect"**');
    // No stray heading or blank line inside the item, and multi-line content
    // stays nested under it.
    expect(result).not.toMatch(/^## Sect/m);
    expect(result).toContain("  - first line\n    second line");
  });

  it("a single heading does not shift the excerpt (#2112)", () => {
    doc = makeDoc("# Title\nHello world");
    const result = exportAnnotations(doc, [
      makeAnnotation({ range: range(8, 13), content: "greeting" }),
    ]);
    expect(result).toContain('**"Hello"**');
    expect(result).not.toContain('"llo w"');
  });

  it("renders each item's status under its own headline (#2113)", () => {
    doc = makeDoc("alpha beta gamma delta");
    const result = exportAnnotations(doc, [
      makeAnnotation({ id: "a", range: range(0, 5), content: "c-pending", status: "pending" }),
      makeAnnotation({ id: "b", range: range(6, 10), content: "c-accepted", status: "accepted" }),
      makeAnnotation({
        id: "c",
        range: range(11, 16),
        content: "c-dismissed",
        status: "dismissed",
      }),
    ]);
    const items = result.split("\n- ").slice(1);
    expect(items).toHaveLength(3);
    const byContent = (needle: string) => items.find((i) => i.includes(needle)) ?? "";
    expect(byContent("c-pending")).toContain("  - Status: Pending");
    expect(byContent("c-accepted")).toContain("  - Status: Accepted");
    expect(byContent("c-dismissed")).toContain("  - Status: Dismissed");
    // The status line directly follows the headline.
    for (const item of items) expect(item.split("\n")[1]).toMatch(/^ {2}- Status: /);
  });

  it("renders attached replies nested under their comment (#2113)", () => {
    doc = makeDoc("Hello world");
    const result = exportAnnotations(doc, [
      {
        ...makeAnnotation({ id: "c1", range: range(0, 5), content: "greeting" }),
        audience: "outbound",
        replies: [
          reply({ id: "r1", author: "user", text: "first" }),
          reply({
            id: "r2",
            author: "claude",
            text: "second\nline two",
            suggestedText: "Hi\nthere",
          }),
        ],
      },
    ]);
    expect(result).toContain("  - Replies:");
    expect(result).toContain("    - You: first");
    expect(result).toContain("    - Assistant: second\n      line two");
    expect(result).toContain('      - Proposes: "Hi\n        there"');
  });

  it("re-checks private replies, the comment parent and the audience (defence in depth)", () => {
    doc = makeDoc("Hello world test content");
    const replies = [
      reply({ id: "rp", text: "secret private reply", private: true }),
      reply({ id: "rv", text: "visible sibling" }),
      reply({ id: "ri", author: "import", text: "word reply", importAuthor: "Jane Reviewer" }),
    ];
    const result = exportAnnotations(doc, [
      {
        ...makeAnnotation({ id: "c1", range: range(0, 5), content: "outbound" }),
        audience: "outbound",
        replies,
      },
      {
        ...makeAnnotation({ id: "c2", range: range(6, 11), content: "no-audience" }),
        replies: [reply({ id: "rx", text: "reply on unscoped comment" })],
      },
      {
        ...makeAnnotation({
          id: "h1",
          type: "highlight",
          range: range(12, 16),
          content: "",
          color: "yellow",
        }),
        audience: "outbound",
        replies: [reply({ id: "rh", text: "reply on highlight" })],
      },
    ]);
    expect(result).toContain("    - You: visible sibling");
    expect(result).not.toContain("secret private reply");
    expect(result).toContain("    - Imported: word reply");
    expect(result).not.toContain("Jane Reviewer");
    expect(result).not.toContain("reply on unscoped comment");
    expect(result).not.toContain("reply on highlight");
  });

  // #2460: the export filter restates the privacy half itself, so it needs a
  // case of its own — the tool-level export rows pass once the gate alone is
  // fixed. Same call: the bad USER reply (isolating the privacy half from the
  // author rule, which lives only in `channelVisibleReplies`), a visible
  // sibling, an explicit-false sibling, and an import reply with no `private`
  // that must still print on this direct call.
  it.each([["true"], [1], ["yes"], [{}], [null], [0], [""]])(
    "drops a reply whose private flag is the non-boolean %o (#2460)",
    (value) => {
      doc = makeDoc("Hello world test content");
      const result = exportAnnotations(doc, [
        {
          ...makeAnnotation({ id: "c1", range: range(0, 5), content: "outbound" }),
          audience: "outbound",
          replies: [
            reply({ id: "rb", text: "non-boolean private reply", private: value as boolean }),
            reply({ id: "ra", text: "absent sibling" }),
            reply({ id: "rf", text: "false sibling", private: false }),
            reply({ id: "ri", author: "import", text: "word reply" }),
          ],
        },
      ]);
      expect(result).not.toContain("non-boolean private reply");
      expect(result).toContain("    - You: absent sibling");
      expect(result).toContain("    - You: false sibling");
      expect(result).toContain("    - Imported: word reply");
    },
  );

  it("emits no Replies line when there are none", () => {
    doc = makeDoc("Hello world");
    const result = exportAnnotations(doc, [
      { ...makeAnnotation({ range: range(0, 5) }), audience: "outbound", replies: [] },
    ]);
    expect(result).not.toContain("Replies:");
  });
});
