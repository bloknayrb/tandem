import { describe, expect, it } from "vitest";
import {
  type CommentsExportOptions,
  type CommentsExportSnapshot,
  commentsExportStem,
  countExportItems,
  defaultExportOptions,
  type ExportItem,
  renderCommentsExport,
  selectExportItems,
} from "../../src/client/panels/comments-export.js";
import { decideQuote, type ExportQuote } from "../../src/client/panels/comments-export-quote.js";
import type { Annotation, AnnotationReply } from "../../src/shared/types.js";
import { makeAnnotation } from "../helpers/ydoc-factory.js";

const ALL: CommentsExportOptions = {
  includeNotes: true,
  includeHighlights: true,
  includeResolved: true,
};
const COMMENTS_ONLY: CommentsExportOptions = {
  includeNotes: false,
  includeHighlights: false,
  includeResolved: true,
};

const comment = (over: Partial<Annotation> = {}) =>
  makeAnnotation({ author: "user", audience: "outbound", ...over } as Partial<Annotation>);
const note = (over: Partial<Annotation> = {}) =>
  makeAnnotation({
    author: "user",
    audience: "private",
    ...over,
    type: "note",
  } as Partial<Annotation>);

function reply(over: Partial<AnnotationReply> = {}): AnnotationReply {
  return {
    id: "r1",
    annotationId: "a1",
    author: "claude",
    text: "A reply",
    timestamp: 1,
    ...over,
  } as AnnotationReply;
}

const item = (
  annotation: Annotation,
  replies: AnnotationReply[] = [],
  quote: ExportQuote = { live: "quoted words", original: null },
): ExportItem => ({ annotation, replies, quote });

function render(items: ExportItem[], options = ALL, over: Partial<CommentsExportSnapshot> = {}) {
  return renderCommentsExport(
    {
      fileName: "Plan.md",
      items,
      userName: "Dana",
      agentFamily: "Claude",
      date: "2026-12-24",
      ...over,
    },
    options,
  );
}

describe("what is included", () => {
  it("leaves notes, private replies and highlights out until they are ticked", () => {
    const items = [
      item(comment({ content: "PUBLIC" }), [
        reply({ id: "r1", text: "FINAL" }),
        reply({ id: "r2", author: "user", text: "PRIVATE-REPLY", private: true }),
      ]),
      item(note({ content: "SECRET-NOTE" }), [reply({ author: "user", text: "NOTE-REPLY" })]),
      item(makeAnnotation({ type: "highlight", author: "user", content: "", color: "yellow" })),
    ];
    const out = render(items, COMMENTS_ONLY);
    expect(out).toContain("PUBLIC");
    expect(out).toContain("FINAL");
    expect(out).toContain("1 item.");
    for (const secret of ["PRIVATE-REPLY", "SECRET-NOTE", "NOTE-REPLY", "Highlight"]) {
      expect(out).not.toContain(secret);
    }
    const all = render(items);
    for (const shown of ["PRIVATE-REPLY", "SECRET-NOTE", "Highlight, yellow", "3 items."]) {
      expect(all).toContain(shown);
    }
  });

  it.each([
    ["true", "true"],
    ["1", 1],
    ["null", null],
  ])("treats a malformed private marker (%s) as private", (_name, value) => {
    const items = [
      item(comment({ content: "C" }), [
        reply({ author: "user", text: "HIDDEN", private: value as unknown as boolean }),
      ]),
    ];
    expect(countExportItems(items).repliesOnlyForUser).toBe(1);
    expect(render(items, COMMENTS_ONLY)).not.toContain("HIDDEN");
  });

  it("holds back an imported reply that lost its private marker", () => {
    const items = [item(comment({ content: "C" }), [reply({ author: "import", text: "WORD" })])];
    expect(countExportItems(items).repliesOnlyForUser).toBe(1);
    expect(render(items, COMMENTS_ONLY)).not.toContain("WORD");
  });

  it("counts a comment stored as private as a note", () => {
    const items = [item(comment({ content: "LEGACY", audience: "private" }))];
    expect(countExportItems(items)).toMatchObject({ notes: 1, comments: 0 });
    expect(render(items, COMMENTS_ONLY)).not.toContain("LEGACY");
  });

  it("drops an I'm-on-it acknowledgement", () => {
    const items = [item(comment({ content: "C" }), [reply({ text: "ON-IT", inProgress: true })])];
    expect(render(items)).not.toContain("ON-IT");
  });

  it("can leave out what is already settled", () => {
    const items = [
      item(comment({ content: "OPEN" })),
      item(comment({ content: "DONE", status: "dismissed" })),
    ];
    expect(countExportItems(items).resolved).toBe(1);
    expect(selectExportItems(items, { ...ALL, includeResolved: false })).toHaveLength(1);
  });
});

describe("defaults", () => {
  const counts = { notes: 2, repliesOnlyForUser: 0, highlights: 1, resolved: 0, comments: 3 };
  it("keeps notes out while there are comments and an AI", () => {
    expect(defaultExportOptions(counts, false)).toEqual(COMMENTS_ONLY);
  });
  it("includes notes without a licence, where every new record is a note", () => {
    expect(defaultExportOptions(counts, true).includeNotes).toBe(true);
  });
  it("includes notes when there is nothing else", () => {
    expect(defaultExportOptions({ ...counts, comments: 0 }, false).includeNotes).toBe(true);
  });
});

describe("rendering", () => {
  it("reads as a review to someone who has never seen Tandem", () => {
    const out = render([
      item(comment({ content: "Too long?" }), [reply({ text: "Shortened.", suggestedText: "Hi" })]),
    ]);
    expect(out).toBe(
      [
        "# Comments on Plan.md",
        "",
        "2026-12-24, 1 item.",
        "",
        "## 1. Comment (open)",
        "",
        "> quoted words",
        "",
        "- **Dana:** Too long?",
        "- **Claude:** Shortened.",
        "- **Claude suggests:**",
        "",
        "  ```text",
        "  Hi",
        "  ```",
        "",
      ].join("\n"),
    );
  });

  it("signs unnamed users as Reviewer and escapes names", () => {
    expect(render([item(comment({ content: "C" }))], ALL, { userName: null })).toContain(
      "- **Reviewer:** C",
    );
    expect(render([item(comment({ content: "C" }))], ALL, { userName: "**x**\n# y" })).toContain(
      "- **\\*\\*x\\*\\* \\# y:** C",
    );
  });

  it("keeps quoted document text from becoming structure", () => {
    const out = render([
      item(comment({ content: "C" }), [], {
        live: "# Not a heading\n- nor a list\n1. nor this\n<script>x",
        original: null,
      }),
    ]);
    expect(out).toContain("> \\# Not a heading\n> \\- nor a list\n> 1\\. nor this\n> \\<script>x");
  });

  it("holds a multi-line comment and an unclosed fence inside their own entry", () => {
    const out = render([item(comment({ content: "# big\n```\nopen fence" })), item(comment())]);
    expect(out).toContain("- **Dana:**\n\n  # big\n  ```\n  open fence");
    expect(out).toContain("\n## 2. ");
  });

  it("stops raw HTML from swallowing later items, but leaves code and links alone", () => {
    const out = render([
      item(comment({ content: "<!-- todo\n`<b>` and <https://x.y> <textarea>" })),
    ]);
    expect(out).toContain("\\<!-- todo");
    expect(out).toContain("`<b>` and <https://x.y> \\<textarea>");
  });

  it("uses a longer fence than any in the suggestion", () => {
    const out = render([
      item(comment({ author: "claude", content: "", suggestedText: "````\ncode\n````" })),
    ]);
    expect(out).toContain("  `````text\n  ````\n  code\n  ````\n  `````");
  });

  it("names a suggested deletion", () => {
    expect(render([item(comment({ author: "claude", content: "", suggestedText: "" }))])).toContain(
      "- **Claude suggests:** (delete this text)",
    );
  });

  it("credits an accepted reply rewrite to the reply, not to the comment's author", () => {
    const parent = comment({
      content: "Reword?",
      status: "accepted",
      suggestedText: "NEW",
      acceptedReplyId: "r1",
      priorSuggestedText: null,
    });
    const out = render([item(parent, [reply({ text: "", suggestedText: "NEW" })])]);
    expect(out).toContain("- **Claude suggests (accepted):**");
    expect(out).not.toContain("Dana suggests");
    expect(out.match(/NEW/g)).toHaveLength(1);
  });

  it("does not sign the rewrite as the parent's when the record forgot what it replaced", () => {
    const parent = comment({ status: "accepted", suggestedText: "NEW", acceptedReplyId: "r1" });
    const out = render([item(parent, [reply({ text: "", suggestedText: "NEW" })])]);
    expect(out).toContain("## 1. Comment (accepted)");
    expect(out.match(/NEW/g)).toHaveLength(1);
  });

  it("says what was applied, but not by whom, when that reply is gone", () => {
    const parent = comment({
      content: "Reword?",
      status: "accepted",
      suggestedText: "NEW",
      acceptedReplyId: "gone",
      priorSuggestedText: null,
    });
    const out = render([item(parent)]);
    expect(out).toContain("- **Changed to:**");
    expect(out).not.toContain("Dana suggests");
  });

  it.each([
    [{ status: "accepted" }, "(accepted)"],
    [{ status: "dismissed" }, "(resolved)"],
    [{ status: "dismissed", author: "claude" }, "(declined)"],
    [{ status: "dismissed", dismissReason: "text-deleted" }, "(its text was deleted)"],
  ] as [Partial<Annotation>, string][])("words the state %j", (over, word) => {
    expect(render([item(comment({ content: "C", ...over }))])).toContain(word);
  });

  it("does not present a missing quote as text", () => {
    const gone: ExportQuote = { live: null, original: null };
    expect(render([item(comment(), [], gone)])).toContain("can't tell which text");
    expect(render([item(comment({ status: "accepted", suggestedText: "x" }), [], gone)])).toContain(
      "was replaced by the accepted change",
    );
  });

  it.each([
    ["Report v2.md", "Report v2"],
    ["C:\\docs\\a.b.md", "a.b"],
    ["noext", "noext"],
    [".md", "document"],
  ])("names the file after %s", (name, stem) => {
    expect(commentsExportStem(name)).toBe(stem);
  });
});

describe("decideQuote", () => {
  const rel = (text: string) => ({ text, method: "rel" as const });
  const flat = (text: string) => ({ text, method: "flat" as const });
  const relRange = {} as NonNullable<Annotation["relRange"]>;

  it("quotes the live text under a sound anchor", () => {
    expect(decideQuote(comment({ textSnapshot: "a b" }), rel("a b"))).toEqual({
      live: "a b",
      original: null,
    });
  });
  it("gives both when the text has changed since", () => {
    expect(decideQuote(comment({ textSnapshot: "old" }), rel("new"))).toEqual({
      live: "new",
      original: "old",
    });
  });
  it("never quotes other words a stale offset now covers", () => {
    expect(decideQuote(comment({ textSnapshot: "old" }), flat("unrelated"))).toEqual({
      live: null,
      original: "old",
    });
    expect(decideQuote(comment({ relRange }), flat("unrelated"))).toEqual({
      live: null,
      original: null,
    });
  });
  it("does not trust an offset nothing can confirm", () => {
    expect(decideQuote(comment({ textSnapshot: undefined }), flat("other words"))).toEqual({
      live: null,
      original: null,
    });
  });
  it("accepts a flat offset the snapshot confirms", () => {
    expect(decideQuote(comment({ textSnapshot: "same", relRange }), flat("same")).live).toBe(
      "same",
    );
  });
  it("quotes the original for an accepted change, not the replacement", () => {
    const ann = comment({ status: "accepted", suggestedText: "new", textSnapshot: "old" });
    expect(decideQuote(ann, rel("new"))).toEqual({ live: null, original: "old" });
  });
  it("quotes the original when the text was deleted or can't be placed", () => {
    expect(decideQuote(comment({ textSnapshot: "old" }), null).original).toBe("old");
    expect(
      decideQuote(
        comment({ textSnapshot: "old", status: "dismissed", dismissReason: "text-deleted" }),
        rel("x"),
      ),
    ).toEqual({ live: null, original: "old" });
  });
  it("caps a long quote without splitting a character", () => {
    const live = decideQuote(comment(), rel("😀".repeat(400))).live ?? "";
    expect(live.endsWith("…")).toBe(true);
    expect(live.length).toBeLessThanOrEqual(501);
    // An unpaired surrogate would not survive UTF-8.
    expect(new TextDecoder().decode(new TextEncoder().encode(live))).toBe(live);
  });
});
