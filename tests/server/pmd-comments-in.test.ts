/**
 * A `.pmd`'s own comments as private notes in the margin (SPEC 2.4).
 *
 * The first half reads and places them without a file; the second goes through
 * the real open, reload and save. What must hold throughout: the file owns
 * them, so the user's own records are never written; Claude never sees one
 * that wasn't sent; and no text of theirs reaches a notice.
 */
import type { Client } from "@modelcontextprotocol/client";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock(import("../../src/server/platform"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("os");
  const pathMod = await import("path");
  const cryptoMod = await import("crypto");
  const appDataDir = pathMod.join(osMod.tmpdir(), `tandem-test-pmd-in-${cryptoMod.randomUUID()}`);
  process.env.TANDEM_APP_DATA_DIR = appDataDir;
  return { ...original, SESSION_DIR: pathMod.join(appDataDir, "sessions") };
});

// The real watcher would leave fs handles open across the suite.
vi.mock(import("../../src/server/file-watcher"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
  suppressNextChange: vi.fn(),
}));

import { openFromDisk } from "../../src/server/documents/open.js";
import { fileCommentsSettled, importComments } from "../../src/server/documents/pmd-comments-in.js";
import { reloadFromDisk } from "../../src/server/documents/watcher.js";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import {
  type FileComments,
  listComments,
  MAX_COMMENT_CHARS,
  MAX_LISTED_COMMENTS,
} from "../../src/server/file-io/pmd/comment-list.js";
import { parseContainer } from "../../src/server/file-io/pmd/container.js";
import { loadPmd } from "../../src/server/file-io/pmd/file.js";
import { registerAnnotationTools } from "../../src/server/mcp/annotations.js";
import { registerDocumentTools } from "../../src/server/mcp/document.js";
import { extractText } from "../../src/server/mcp/document-model.js";
import { closeDocumentById, saveDocumentToDisk } from "../../src/server/mcp/document-service.js";
import { getBuffer, resetForTesting } from "../../src/server/notifications.js";
import { SESSION_DIR } from "../../src/server/platform.js";
import { refreshRange } from "../../src/server/positions.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { Y_MAP_ANNOTATION_REPLIES, Y_MAP_ANNOTATIONS } from "../../src/shared/constants.js";
import { withInternal } from "../../src/shared/origins.js";
import { type Annotation, type AnnotationReply, toFlatOffset } from "../../src/shared/types.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";
import { clearOpenDocs } from "../helpers/doc-service.js";
import { parseResult, setupMcpServer } from "../helpers/mcp-harness.js";
import { ownershipTestDispatch } from "../helpers/ownership-caller.js";
import { SRC_FILES, stripComments } from "../helpers/src-tree.js";
import { expectWithinMs } from "../helpers/timing.js";

const pmd = (body: string, comments: string) =>
  `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n${comments === "" ? "" : `%PMD:comments\n${comments}\n`}%PMD:end\n`;
const comment = (attrs: string, text = "Why?") => `::: comment {${attrs}}\n${text}\n:::`;

const notesOf = (doc: Y.Doc) =>
  [...doc.getMap<Annotation>(Y_MAP_ANNOTATIONS).values()].sort((a, b) =>
    a.content < b.content ? -1 : 1,
  );
const repliesOf = (doc: Y.Doc) => [
  ...doc.getMap<AnnotationReply>(Y_MAP_ANNOTATION_REPLIES).values(),
];
const textAt = (doc: Y.Doc, a: Annotation) => {
  const { from, to } = refreshRange(a, doc).annotation.range;
  return extractText(doc).slice(from, to);
};

function load(file: string): Y.Doc {
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(file).tree);
  return doc;
}

function list(file: string, doc: Y.Doc): FileComments {
  const parsed = parseContainer(file);
  if (!parsed.ok) throw new Error("not a .pmd");
  return listComments(parsed.container, yDocToMdast(doc));
}

const sync = (doc: Y.Doc, file: string) => importComments(doc, "/t/a.pmd", list(file, doc), true);

/** The passage one comment lands on; "" for the whole document. */
function landsOn(body: string, attrs: string): string {
  const file = pmd(body, comment(`${attrs} by="Sam"`));
  const doc = load(file);
  sync(doc, file);
  const [note, ...rest] = notesOf(doc);
  expect(rest).toEqual([]);
  expect(note).toMatchObject({ author: "import", type: "note", audience: "private" });
  return textAt(doc, note);
}

describe("where a comment lands", () => {
  const cases: [string, string, string, string][] = [
    ["a paragraph's passage", "# Hi\n\nOne two three.", 'at=3 quote="two"', "two"],
    ["a whole paragraph", "# Hi\n\nOne two three.", "at=3", "One two three."],
    ["a heading's passage", "# Big news\n\nx", 'at=1 quote="news"', "news"],
    ["a passage across marks", "a **bold *in* word** z", 'at=1 quote="in word z"', "in word z"],
    ["a passage in code", "a `co de` z", 'at=1 quote="co de"', "co de"],
    ["the first of two alike", "go go", 'at=1 quote="go"', "go"],
    ["after an emoji", "😀 ok 👍🏽 yes", 'at=1 quote="yes"', "yes"],
    ["after a hard break", "one\\\ntwo three", 'at=1 quote="three"', "three"],
    ["a list item", "- a\n- b c\n  - d", 'at=2 quote="c"', "c"],
    ["a nested item", "- a\n- b c\n  - d e", 'at=3 quote="e"', "e"],
    ["a quote's paragraph", "> a\n>\n> b c", 'at=3 quote="c"', "c"],
    ["a cell", "| h | i |\n|---|---|\n| a b | c d |", 'at=1 quote="d"', "d"],
    ["a cell with a pipe", "| h |\n|---|\n| a \\| b |", 'at=1 quote="| b"', "| b"],
    ["a line of a directive", "::: note\nHello you.\n:::", 'at=2 quote="you"', "you"],
    ["a passage that isn't there", "One two.", 'at=1 quote="four"', "One two."],
    ["a line no block starts on", "One\ntwo.", "at=2", ""],
    ["never snapped onto the block around its line", "One\ntwo three.", 'at=2 quote="three"', ""],
    ["a line past the end", "One.", "at=99", ""],
    ["the whole document", "One.", "#x", ""],
    // A stale `at` (lines added above it outside Tandem) follows its quote's one holder.
    [
      "a stale line, to the quote's one holder",
      "New.\n\nNewer.\n\nOne.\n\nTwo three.",
      'at=3 quote="three"',
      "three",
    ],
    [
      "a line past the end, to the quote's one holder",
      "One two three.",
      'at=99 quote="three"',
      "three",
    ],
    [
      "a line inside another block, to the quote's one holder",
      "One\nmore.\n\nTwo three.",
      'at=2 quote="three"',
      "three",
    ],
    ["a quote too short to follow", "Ab cd.\n\nXy zz.", 'at=1 quote="zz"', "Ab cd."],
    [
      "a quote two other blocks hold",
      "One.\n\nTwo three.\n\nFour three.",
      'at=1 quote="three"',
      "One.",
    ],
    [
      "a quote held by a raw table's cells",
      "One.\n\n::: table\n:: column {name=a}\n| a |\n|---|\n| cell words |\n:::",
      'at=1 quote="cell words"',
      "cell words",
    ],
  ];
  for (const [name, body, attrs, want] of cases) {
    it(name, () => expect(landsOn(body, attrs)).toBe(want));
  }

  it("the first 'go' is the first one, not a later one", () => {
    const file = pmd("go go", comment('at=1 quote="go" by="Sam"'));
    const doc = load(file);
    sync(doc, file);
    expect(notesOf(doc)[0].range).toEqual({ from: 0, to: 2 });
  });

  it("keeps to the text when paragraphs were added above it unsaved", () => {
    const file = pmd("One.\n\nTwo three.", comment('at=3 quote="three" by="Sam"'));
    const doc = load(pmd("New.\n\nNewer.\n\nOne.\n\nTwo three.", ""));
    sync(doc, file);
    expect(textAt(doc, notesOf(doc)[0])).toBe("three");
  });

  it("an unsaved change to the block itself makes it a whole-document one", () => {
    const file = pmd("One.\n\nTwo three.\n\nEnd.", comment('at=3 quote="three" by="Sam"'));
    const doc = load(pmd("One.\n\nTwo changed three.\n\nEnd.", ""));
    sync(doc, file);
    const [note] = notesOf(doc);
    expect(note.range.from).toBe(note.range.to);
  });
});

describe("a stranger's section", () => {
  it("answers to a loop, to nothing and to each other all come in once", () => {
    const file = pmd(
      "One.",
      [
        comment('#a re=b by="A"', "loop a"),
        comment('#b re=a by="B"', "loop b"),
        comment('#c re=nobody by="C"', "orphan"),
        comment('#d re=c by="D"', "answer"),
        comment('#e re=d by="E"', "answer to the answer"),
        comment('#s re=s by="S"', "self"),
      ].join("\n\n"),
    );
    const doc = load(file);
    sync(doc, file);
    const all = [...notesOf(doc).map((n) => n.content), ...repliesOf(doc).map((r) => r.text)];
    expect(all.sort()).toEqual([
      "answer",
      "answer to the answer",
      "loop a",
      "loop b",
      "orphan",
      "self",
    ]);
    const ids = new Set(notesOf(doc).map((n) => n.id));
    for (const r of repliesOf(doc)) {
      expect(ids.has(r.annotationId)).toBe(true);
      expect(r).toMatchObject({ author: "import", private: true });
    }
  });

  it("a comment hanging off a loop is in its thread, whatever the order", () => {
    const file = pmd(
      "One.",
      [
        comment('#c re=a by="C"', "off"),
        comment('#b re=a by="B"', "b"),
        comment('#a re=b by="A"', "a"),
      ].join("\n\n"),
    );
    const doc = load(file);
    sync(doc, file);
    expect(notesOf(doc).map((n) => n.content)).toEqual(["b"]);
    expect(
      repliesOf(doc)
        .map((r) => r.text)
        .sort(),
    ).toEqual(["a", "off"]);
  });

  it("a comment is read or counted, never passed over", () => {
    const lines = [
      '::: comment {#a by="A"} \nspace after\n:::',
      "::: comment {#b by=}\nbad list\n:::",
      "::: comment\nno list\n:::",
      '::: comment {#d by="D"}\nnever closed',
    ];
    for (const one of lines) {
      const file = pmd("One.", one);
      const { comments, skipped } = list(file, load(file));
      expect([one, comments.length + skipped]).toEqual([one, 1]);
    }
  });

  it("a thousand comments on a long document take no long time", () => {
    const n = MAX_LISTED_COMMENTS;
    const file = pmd(
      Array.from({ length: 3 * n }, (_, i) => `Paragraph ${i} here.`).join("\n\n"),
      Array.from({ length: n }, (_, i) =>
        comment(`#c${i} at=${6 * i + 1} quote="here" by="A"`, `text ${i}`),
      ).join("\n\n"),
    );
    const doc = load(file);
    const listed = list(file, doc);
    const start = performance.now();
    importComments(doc, "/t/a.pmd", listed, true);
    importComments(doc, "/t/a.pmd", listed, true);
    // About 1 s here; walking the whole document for each comment took 20 s.
    // Under coverage it measured 6 to 9 s, the profiler and not the code.
    expectWithinMs(performance.now() - start, 8000, "importComments walks the document once");
    expect(textAt(doc, notesOf(doc)[n - 1])).toBe("here");
  });

  it("repeats of one id, and comments alike, are each their own", () => {
    const file = pmd(
      "One.",
      [
        comment('#a by="A"', "1"),
        comment('#a by="A"', "2"),
        comment('by="A"'),
        comment('by="A"'),
      ].join("\n\n"),
    );
    const doc = load(file);
    sync(doc, file);
    expect(notesOf(doc)).toHaveLength(4);
    sync(doc, file);
    expect(notesOf(doc)).toHaveLength(4);
  });

  it("past the caps, comments are counted and nothing is taken for gone", () => {
    const many = Array.from({ length: MAX_LISTED_COMMENTS + 5 }, (_, i) =>
      comment(`#c${i} by="A"`),
    );
    const file = pmd(
      "One.",
      [comment('#big by="A"', "x".repeat(MAX_COMMENT_CHARS + 1)), ...many].join("\n"),
    );
    const doc = load(file);
    const listed = list(file, doc);
    expect(listed.comments).toHaveLength(MAX_LISTED_COMMENTS);
    expect(listed.skipped).toBe(6);
    const small = pmd("One.", comment('#kept by="A"'));
    sync(doc, small);
    expect(importComments(doc, "/t/a.pmd", listed, true).left).toBe(0);
    expect(notesOf(doc).some((n) => n.importSource?.commentId === "kept")).toBe(true);
  });

  it("a highlight has no text of its own", () => {
    const file = pmd("One two.", ':: comment {at=1 quote="two" by="Sam"}');
    const doc = load(file);
    sync(doc, file);
    expect(notesOf(doc)[0].content).toBe("Highlighted");
    expect(textAt(doc, notesOf(doc)[0])).toBe("two");
  });
});

describe("reading the file again", () => {
  const body = "One two three.";
  const one = (text: string) =>
    pmd(body, comment('#a at=1 quote="two" by="Sam" date=2026-10-06', text));

  it("writes nothing when nothing changed", () => {
    const doc = load(one("Why?"));
    sync(doc, one("Why?"));
    const before = Y.encodeStateVector(doc);
    sync(doc, one("Why?"));
    expect(Y.encodeStateVector(doc)).toEqual(before);
  });

  it("a changed text changes the note, and its thread stays with it", () => {
    const answer = comment('#r re=a by="Jane"', "Because.");
    const file = (text: string) => pmd(body, `${comment('#a at=1 by="Sam"', text)}\n\n${answer}`);
    const doc = load(file("Why?"));
    sync(doc, file("Why?"));
    const replies = doc.getMap<AnnotationReply>(Y_MAP_ANNOTATION_REPLIES);
    replies.set("mine", {
      id: "mine",
      annotationId: notesOf(doc)[0].id,
      author: "user",
      private: true,
      text: "Mine",
      timestamp: 1,
    });
    sync(doc, file("Why not?"));
    const [note, ...rest] = notesOf(doc);
    expect(rest).toEqual([]);
    expect(note.content).toBe("Why not?");
    expect(
      repliesOf(doc)
        .map((r) => r.text)
        .sort(),
    ).toEqual(["Because.", "Mine"]);
    expect(repliesOf(doc).every((r) => r.annotationId === note.id)).toBe(true);
  });

  it("a comment gone from the file goes, unless the user has a stake in it", () => {
    const doc = load(one("Why?"));
    sync(doc, one("Why?"));
    expect(sync(doc, pmd(body, "")).left).toBe(1);
    expect(notesOf(doc)).toEqual([]);

    sync(doc, one("Why?"));
    const [note] = notesOf(doc);
    doc.getMap(Y_MAP_ANNOTATION_REPLIES).set("mine", {
      id: "mine",
      annotationId: note.id,
      author: "user",
      private: true,
      text: "Mine",
      timestamp: 1,
    });
    expect(sync(doc, pmd(body, "")).left).toBe(0);
    expect(notesOf(doc)).toHaveLength(1);
  });

  it("one sent to Claude is never written; a new text comes in beside it, private", () => {
    const doc = load(one("Why?"));
    sync(doc, one("Why?"));
    const map = doc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
    const [note] = notesOf(doc);
    const sent = {
      ...note,
      author: "user",
      type: "comment",
      audience: "outbound",
      promotedFrom: "note",
    } as Annotation;
    map.set(note.id, sent);
    sync(doc, one("Why?"));
    expect(notesOf(doc)).toEqual([sent]);
    sync(doc, one("Changed later"));
    sync(doc, one("Changed later"));
    expect(map.get(note.id)).toEqual(sent);
    const added = notesOf(doc).filter((n) => n.id !== note.id);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ author: "import", audience: "private", type: "note" });
    sync(doc, pmd(body, ""));
    expect(notesOf(doc)).toEqual([sent]);
  });

  it("a sent one is never written when the file goes back to its text", () => {
    const doc = load(one("Why?"));
    sync(doc, one("Why?"));
    const map = doc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
    const [note] = notesOf(doc);
    const sent = { ...note, author: "user", type: "comment", audience: "outbound" } as Annotation;
    map.set(note.id, sent);
    sync(doc, one("Changed"));
    expect(notesOf(doc)).toHaveLength(2);
    sync(doc, one("Why?"));
    expect(notesOf(doc)).toEqual([sent]);
  });

  it("an answer stays in the thread that was sent when the comment's text changes", () => {
    const file = (text: string) =>
      pmd(body, `${comment('#a at=1 by="Sam"', text)}\n\n${comment('#r re=a by="J"', "Because.")}`);
    const doc = load(file("Why?"));
    sync(doc, file("Why?"));
    const map = doc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
    const [note] = notesOf(doc);
    map.set(note.id, { ...note, author: "user", type: "comment" } as Annotation);
    sync(doc, file("Changed"));
    expect(repliesOf(doc).map((r) => r.annotationId)).toEqual([note.id]);
    sync(doc, pmd(body, ""));
    expect(repliesOf(doc).map((r) => r.annotationId)).toEqual([note.id]);
  });

  it("two notes of one comment become one, and the one with your words stays", () => {
    const doc = load(one("Why?"));
    sync(doc, one("Why?"));
    const map = doc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
    const [note] = notesOf(doc);
    for (const id of ["import-x", "import-y"]) map.set(id, { ...note, id, content: id });
    doc.getMap(Y_MAP_ANNOTATION_REPLIES).set("mine", {
      id: "mine",
      annotationId: "import-y",
      author: "user",
      private: true,
      text: "Mine",
      timestamp: 1,
    });
    sync(doc, one("Why?"));
    expect(
      notesOf(doc)
        .map((n) => n.id)
        .sort(),
    ).toEqual([note.id, "import-y"].sort());
    sync(doc, one("Changed"));
    expect(repliesOf(doc)[0].annotationId).toBe(
      notesOf(doc).find((n) => n.content === "Changed")?.id,
    );
  });

  it("hidden stays hidden; closed only because its text went comes back", () => {
    const doc = load(one("Why?"));
    sync(doc, one("Why?"));
    const map = doc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
    const [note] = notesOf(doc);
    map.set(note.id, { ...note, status: "dismissed" });
    sync(doc, one("Why?"));
    expect(notesOf(doc)[0].status).toBe("dismissed");
    map.set(note.id, { ...note, status: "dismissed", dismissReason: "text-deleted" });
    sync(doc, one("Why?"));
    expect(notesOf(doc)[0].status).toBe("pending");
    expect(notesOf(doc)[0].dismissReason).toBeUndefined();
  });

  it("a stale line's guess never moves a note that has a place of its own", () => {
    const doc = load(one("Why?"));
    sync(doc, one("Why?"));
    // "three" stands once, but not in the block line 1 now names: a guess.
    const stale = pmd(
      `Lead.\n\n${body}`,
      comment('#a at=1 quote="three" by="Sam" date=2026-10-06'),
    );
    sync(doc, stale);
    expect(textAt(doc, notesOf(doc)[0])).toBe("two");
    // A save writes the guess into the file: the read after it is still the guess.
    const healed = (quote: string) =>
      pmd(`Lead.\n\n${body}`, comment(`#a at=3 quote="${quote}" by="Sam" date=2026-10-06`));
    sync(doc, healed("three"));
    expect(textAt(doc, notesOf(doc)[0])).toBe("two");
    // A real change of place in the file still moves it.
    sync(doc, healed("One"));
    expect(textAt(doc, notesOf(doc)[0])).toBe("One");
  });

  it("a lost note is re-made where the file says, as a new one would be", () => {
    const led = pmd(`Lead.\n\n${body}`, comment('#a at=3 quote="two" by="Sam" date=2026-10-06'));
    const doc = load(led);
    sync(doc, led);
    expect(textAt(doc, notesOf(doc)[0])).toBe("two");
    const map = doc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
    const [key, note] = [...map.entries()][0];
    // Its text gone from where it was: the anchor can't be checked.
    const { relRange: _r, ...rest } = note as Annotation & { relRange?: unknown };
    withInternal(doc, () =>
      map.set(key, {
        ...rest,
        range: { from: toFlatOffset(4), to: toFlatOffset(7) },
        textSnapshot: "gone",
      }),
    );
    sync(doc, pmd(`Lead.\n\n${body}`, comment('#a at=1 quote="zz" by="Sam" date=2026-10-06')));
    // Block 1, "Lead.", which the file names: the place a first import gives.
    expect(textAt(doc, notesOf(doc)[0])).toBe("Lead.");
  });

  it("moves with the file's passage, and keeps its own when the file only names the block", () => {
    const doc = load(one("Why?"));
    sync(doc, one("Why?"));
    sync(doc, pmd(body, comment('#a at=1 by="Sam" date=2026-10-06')));
    expect(textAt(doc, notesOf(doc)[0])).toBe("two");
    sync(doc, pmd(body, comment('#a at=1 quote="three" by="Sam" date=2026-10-06')));
    expect(textAt(doc, notesOf(doc)[0])).toBe("three");
  });
});

describe("the writers", () => {
  it("write only private imported records, and nothing else writes", () => {
    const src = stripComments(SRC_FILES.get("src/server/documents/pmd-comments-in.ts") as string);
    expect(src.match(/\bnotes\.set\(.*/g)).toEqual([
      'notes.set(key, { ...rec, id: key, type: "note", audience: "private", author: "import" });',
    ]);
    // The second moves a thread, the user's own replies too, to its note's new key.
    expect(src.match(/\breplies\.set\(.*/g)).toEqual([
      'replies.set(key, { ...rec, id: key, private: true, author: "import" });',
      "replies.set(rkey, { ...r, annotationId: key, rev: nextRev(r) });",
    ]);
    expect(src.match(/\.getMap[<(]/g)).toHaveLength(4);
  });
});

describe("through open, reload and save", () => {
  let tmpDir: string;
  let client: Client;
  let close: (() => Promise<void>) | undefined;

  const call = async (name: string, args: Record<string, unknown> = {}) =>
    parseResult(await client.callTool({ name, arguments: args }));

  beforeEach(async () => {
    clearOpenDocs();
    resetForTesting();
    await fs.mkdir(SESSION_DIR, { recursive: true });
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-pmd-in-"));
    ({ client, close } = await setupMcpServer([registerDocumentTools, registerAnnotationTools], {
      dispatch: ownershipTestDispatch,
    }));
  });
  afterEach(async () => {
    await close?.();
    clearOpenDocs();
    await fs.rm(SESSION_DIR, { recursive: true, force: true }).catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });
  afterAll(async () => {
    await teardownFileAppDataDir();
  });

  const SECRET = "Zanzibar budget";
  const FILE = pmd(
    "# Hello\n\nA single paragraph.",
    [
      comment('#q at=3 quote="single" by="Sam Quill" date=2026-10-06', SECRET),
      comment('re=q by="Jane Doe"', "Yes, Zanzibar"),
    ].join("\n\n"),
  );

  let nth = 0;
  async function open() {
    // Its own title each time, or it is taken for the last test's file, renamed.
    const file = FILE.replace("# Hello", `# Hello ${++nth}`);
    const p = path.join(tmpDir, "note.pmd");
    await fs.writeFile(p, file, "utf-8");
    const { documentId: id } = await openFromDisk(p);
    await fileCommentsSettled(id);
    return { p, id, doc: getOrCreateDocument(id), file };
  }

  it("shows them on open, and Claude sees nothing of them", async () => {
    const { id, doc } = await open();
    const [note] = notesOf(doc);
    expect(note).toMatchObject({
      content: SECRET,
      importSource: { author: "Sam Quill", file: "note.pmd", commentId: "q" },
    });
    expect(note.id).toMatch(/^import-[0-9a-f]{12}$/);
    expect(textAt(doc, note)).toBe("single");
    expect(repliesOf(doc)).toHaveLength(1);

    const seen = JSON.stringify([
      await call("tandem_getAnnotations"),
      await call("tandem_exportAnnotations"),
      await call("tandem_status"),
      await saveDocumentToDisk(id, "mcp"),
    ]);
    expect(seen).not.toMatch(/Zanzibar|Quill|Jane/);
  });

  it("still has them, and what the user hid, after closing and opening again", async () => {
    const { p, id, doc } = await open();
    const [note] = notesOf(doc);
    doc.transact(
      () => doc.getMap(Y_MAP_ANNOTATIONS).set(note.id, { ...note, status: "dismissed", rev: 9 }),
      "mcp",
    );
    await closeDocumentById(id);
    await openFromDisk(p);
    await fileCommentsSettled(id);
    const again = notesOf(getOrCreateDocument(id));
    expect(again).toHaveLength(1);
    expect(again[0].status).toBe("dismissed");
  });

  it("follows the file on a reload, says how many left, and brings one back", async () => {
    const { p, id, doc, file } = await open();
    await fs.writeFile(p, file.replace(/%PMD:comments[^]*(?=%PMD:end)/, ""), "utf-8");
    await reloadFromDisk(id, p, "pmd");
    await fileCommentsSettled(id);
    expect(notesOf(doc)).toEqual([]);
    expect(repliesOf(doc)).toEqual([]);
    const said = getBuffer().map((n) => n.message);
    expect(said).toContain(
      "1 comment is no longer in note.pmd, so its note was taken out of the margin.",
    );
    expect(said.join()).not.toMatch(/Zanzibar|Quill/);

    // Back again, and it survives a close: its removal no longer outranks it.
    await fs.writeFile(p, file, "utf-8");
    await reloadFromDisk(id, p, "pmd");
    await fileCommentsSettled(id);
    expect(notesOf(doc)).toHaveLength(1);
    await closeDocumentById(id);
    await openFromDisk(p);
    await fileCommentsSettled(id);
    expect(notesOf(getOrCreateDocument(id))).toHaveLength(1);
    expect(repliesOf(getOrCreateDocument(id))).toHaveLength(1);
  });

  it("one the user removed stays out, until its text changes", async () => {
    const { p, id, doc, file } = await open();
    const [note] = notesOf(doc);
    // Sent to Claude, then removed: the way a stranger's words would come back.
    doc.transact(() => {
      doc.getMap(Y_MAP_ANNOTATIONS).delete(note.id);
      for (const r of repliesOf(doc)) doc.getMap(Y_MAP_ANNOTATION_REPLIES).delete(r.id);
    }, "mcp");
    await reloadFromDisk(id, p, "pmd");
    await fileCommentsSettled(id);
    expect([notesOf(doc), repliesOf(doc)]).toEqual([[], []]);
    await closeDocumentById(id);
    await openFromDisk(p);
    await fileCommentsSettled(id);
    const again = getOrCreateDocument(id);
    expect([notesOf(again), repliesOf(again)]).toEqual([[], []]);

    await fs.writeFile(p, file.replace(SECRET, "Something new"), "utf-8");
    await reloadFromDisk(id, p, "pmd");
    await fileCommentsSettled(id);
    expect(notesOf(again).map((n) => n.content)).toEqual(["Something new"]);
  });

  it("says once that some can't be shown, not at every save", async () => {
    const { p, id, file } = await open();
    const long = comment('#z by="Z"', "x".repeat(MAX_COMMENT_CHARS + 1));
    await fs.writeFile(p, file.replace("%PMD:comments", `%PMD:comments\n${long}\n`), "utf-8");
    const said = () => getBuffer().filter((n) => n.message.includes("can't be shown")).length;
    await reloadFromDisk(id, p, "pmd");
    await fileCommentsSettled(id);
    expect(said()).toBe(1);
    resetForTesting();
    await reloadFromDisk(id, p, "pmd");
    await fileCommentsSettled(id);
    expect(said()).toBe(0);
  });

  it("stays on its words through an edit and a save, and the file keeps it", async () => {
    const { p, id, doc } = await open();
    const at = extractText(doc).indexOf("A single");
    const edit = await call("tandem_edit", { from: at, to: at, newText: "Here is it. " });
    expect(edit.error, JSON.stringify(edit)).toBeFalsy();
    expect((await saveDocumentToDisk(id, "mcp")).status).toBe("saved");
    await fileCommentsSettled(id);
    const [note, ...rest] = notesOf(doc);
    expect(rest).toEqual([]);
    expect(textAt(doc, note)).toBe("single");
    const disk = await fs.readFile(p, "utf-8");
    expect(disk).toContain(SECRET);
    expect(disk).toContain('quote="single"');
  });
});
