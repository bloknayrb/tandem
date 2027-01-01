/**
 * Unsaved `.pmd` edits from before spec 73abfee. What those sessions hold was
 * read by older rules, so a save that took them as they are would write every
 * block that reads differently now anew, with its marks escaped. The trees here
 * are what version 1.6.1 read from the same files.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Root, RootContent } from "mdast";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock("../../src/server/file-watcher", async (original) => ({
  ...(await original<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
  unwatchFile: vi.fn(),
}));

import { docHash } from "../../src/server/annotations/doc-hash.js";
import { closeStore } from "../../src/server/annotations/store.js";
import { openFromDisk } from "../../src/server/documents/open.js";
import { removeDoc } from "../../src/server/documents/registry-testing.js";
import { resolveExternalConflict } from "../../src/server/documents/reload-family.js";
import { clearFileSyncContext } from "../../src/server/events/queue.js";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { comparableTexts } from "../../src/server/file-io/pmd/compare.js";
import { loadPmd, savePmd } from "../../src/server/file-io/pmd/file.js";
import { docIdFromPath } from "../../src/server/mcp/document-model.js";
import { saveDocumentToDisk } from "../../src/server/mcp/document-service.js";
import { SESSION_DIR } from "../../src/server/platform.js";
import { saveSession, sessionKey } from "../../src/server/session/manager.js";
import { getOrCreateDocument, removeDocument } from "../../src/server/yjs/provider.js";
import {
  DOCUMENT_MODEL_REVISION,
  Y_MAP_DOCUMENT_META,
  Y_MAP_PMD_OLDER_FORMS,
} from "../../src/shared/constants.js";
import { withBrowser, withInternal } from "../../src/shared/origins.js";

const file = (body: string) => `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n%PMD:end\n`;
const text = (value: string) => ({ type: "text" as const, value });
const raw = (value: string) => ({ type: "html" as const, value });
const para = (...children: (ReturnType<typeof text | typeof raw> | { type: "break" })[]) =>
  ({ type: "paragraph", children }) as RootContent;

/** The tree of a session from before, as the editor holds it. */
function held(children: RootContent[], older = true): Root {
  const doc = new Y.Doc();
  withInternal(doc, () => {
    mdastToYDoc(doc, { type: "root", children });
    if (older) doc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_PMD_OLDER_FORMS, 10);
  });
  return yDocToMdast(doc);
}

const NOTE = ":::note\nText one.\n:::";
const FORMS: [string, string, RootContent[]][] = [
  ["a box line with no space", NOTE, [para(text(":::note\nText one.")), raw(":::")]],
  [
    "a box line under a paragraph",
    "Intro\n:::note\n\nIn.\n\n:::",
    [para(text("Intro\n:::note")), para(text("In.")), raw(":::")],
  ],
  [
    "a box name of other letters",
    "::: größe\nText.\n:::",
    [para(text("::: größe\nText.")), raw(":::")],
  ],
  ["spaces after a box line", ":::  \nText", [para(text(":::"), { type: "break" }, text("Text"))]],
  ["a page break", "::page-break", [para(text("::page-break"))]],
  [
    "a box in a quote",
    `> ${NOTE.replaceAll("\n", "\n> ")}`,
    [
      {
        type: "blockquote",
        children: [para(text(":::note\nText one.")), raw(":::")],
      } as RootContent,
    ],
  ],
  [
    "a quote sign in a value",
    "See :a[b]{a=b'c} x",
    [para(text("See "), raw(":a[b]"), text("{a=b'c} x"))],
  ],
  ["two classes in one", "See :a[b]{.a.b} x", [para(text("See "), raw(":a[b]{.a.b}"), text(" x"))]],
  ["a raw table that is none now", "| a |\n|---|\n| `p\\|q` |", [raw("| a |\n|---|\n| `p\\|q` |")]],
];

describe("unsaved edits from before spec 73abfee", () => {
  it.each(FORMS)("keep %s as the file has it", (_, body, nodes) => {
    const edited = held([para(text("Changed.")), ...nodes]);
    const saved = savePmd(file(`Start.\n\n${body}`), edited);
    expect(saved.text).toBe(file(`Changed.\n\n${body}`));
  });

  it("keep a run of the file in the block that was edited", () => {
    const edited = held([para(text("See it "), raw(":a[b]"), text("{a=b'c} now"))]);
    expect(savePmd(file("See :a[b]{a=b'c} x"), edited).text).toBe(file("See it :a[b]{a=b'c} now"));
  });

  it("write such a run as the file has it, not as it read as text", () => {
    const edited = held([para(text("See it "), raw(":a[b]"), text("{t='it's'} now"))]);
    const back = savePmd(file("See :a[b]{t='it\\'s'} x"), edited).text;
    expect(back).toBe(file("See it :a[b]{t='it\\'s'} now"));
  });

  it("lose no edit that only adds a mark", () => {
    const strong = { type: "strong", children: [text("Text one.")] };
    const edited = held([para(text(":::note\n"), strong as never), raw(":::")]);
    expect(savePmd(file(NOTE), edited).text).toContain("**Text one.**");
  });

  it("are compared with the file by what they say", () => {
    const { current, other } = comparableTexts(file(NOTE), held(FORMS[0][2]));
    expect(current).toBe(other);
  });

  it("are the only ones read so: a box line typed today is text", () => {
    const edited = held([para(text("Changed.")), ...FORMS[0][2]], false);
    expect(savePmd(file(`Start.\n\n${NOTE}`), edited).text).toContain("\\:::note");
  });

  // Every version took these for what they are, so as text they were typed.
  it.each(["::: note", ":::", ":kbd[x] is a key", "## A {#b}"])(
    "leave %s typed as text",
    (typed) => {
      const edited = held([para(text("Changed.")), para(text(typed))]);
      const body = "Start.\n\n::: note\nOne.\n:::\n\n:kbd[x] is so\n\n## B {#b}";
      const back = savePmd(file(body), edited).text;
      expect(back).toMatch(/Changed\.\n\n\\?[:#]/);
      expect(JSON.stringify(loadPmd(back).tree)).toContain(JSON.stringify(text(typed)));
    },
  );

  // The same, where only the session tells: it holds the run of the file as one.
  it.each([
    ':abbr[HTML]{title="Hyper Text"}',
    ":a[b [c]]{.x}",
    ':a[b]{t="c \\"d\\""}',
    "::: note {#n .wide}",
  ])("leave %s typed as text, in a file that has one", (run) => {
    const block = run.startsWith(":::");
    const body = block ? `Start.\n\n${run}\nOne.\n:::` : `Start.\n\nSee ${run}.`;
    const own = block
      ? [raw(run) as RootContent, para(text("One.")), raw(":::") as RootContent]
      : [para(text("See "), raw(run), text("."))];
    for (const typed of [run, `So ${run} it is`]) {
      const back = savePmd(
        file(body),
        held([para(text("Start.")), para(text(typed)), ...own]),
      ).text;
      expect(back).toContain(body.slice("Start.\n\n".length));
      expect(loadPmd(back).tree.children[1]).toMatchObject(para(text(typed)));
    }
  });

  it("leave plain markup typed as text when the run of the file is gone", () => {
    const run = ':abbr[HTML]{title="Hyper Text"}';
    const back = savePmd(file(`See ${run}.`), held([para(text(`Typed ${run}.`))])).text;
    expect(loadPmd(back).tree.children).toMatchObject([para(text(`Typed ${run}.`))]);
  });

  it("find the line that a hard break ended, in however many texts", () => {
    const bits = Array.from({ length: 4000 }, () => [text("a"), { type: "break" } as const]).flat();
    const from = performance.now();
    savePmd(file("x"), held([para(...bits, text("b"))]));
    expect(performance.now() - from).toBeLessThan(5000);
  });

  it("are looked through in little time", () => {
    const lines = Array.from({ length: 3000 }, () => ":::note");
    const edited = held([para(text(`${lines.join("\n")}\nx`)), para(text("y"))]);
    const from = performance.now();
    savePmd(file(`${lines.join("\n")}\n\ny\n\n${lines.map(() => ":::").join("\n")}`), edited);
    expect(performance.now() - from).toBeLessThan(5000);
  });
});

describe("a session from before spec 73abfee", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tandem-older-")));
  });
  afterAll(() => fs.rm(dir, { recursive: true, force: true }));

  it("says so itself until the file is read again", async () => {
    const at = path.join(dir, "doc.pmd");
    const id = docIdFromPath(at);
    const doc = () => getOrCreateDocument(id);
    const forget = async () => {
      await closeStore(docHash(at));
      clearFileSyncContext(id);
      removeDoc(id);
      removeDocument(id);
    };
    const sessionFile = path.join(SESSION_DIR, `${sessionKey(at)}.json`);
    const session = async () => JSON.parse(await fs.readFile(sessionFile, "utf-8"));
    const marked = () => doc().getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_PMD_OLDER_FORMS);

    // As the older version left it: the text of the box line in a paragraph, and an edit.
    await fs.writeFile(at, file("Start.\n\nplain\nText one.\n\n:::"));
    await openFromDisk(at);
    expect(marked()).toBeUndefined();
    withBrowser(doc(), () => {
      const body = doc().getXmlFragment("default");
      const line = (k: number) => (body.get(k) as Y.XmlElement).get(0) as Y.XmlText;
      line(0).insert(5, " now");
      line(1).delete(0, 5);
      line(1).insert(0, ":::note");
    });
    await saveSession(at, "pmd", doc(), { dirty: true });
    await forget();
    await fs.writeFile(at, file(`Start.\n\n${NOTE.replace("\n:::", "\n\n:::")}`));
    const { mtimeMs } = await fs.stat(at);
    await fs.writeFile(
      sessionFile,
      JSON.stringify({ ...(await session()), modelRevision: 10, sourceFileMtime: mtimeMs }),
    );

    await openFromDisk(at);
    expect(marked()).toBe(10);
    await resolveExternalConflict(id, "keep");
    expect((await saveDocumentToDisk(id, "manual")).status).toBe("saved");
    expect(await fs.readFile(at, "utf-8")).toBe(
      file(`Start now.\n\n${NOTE.replace("\n:::", "\n\n:::")}`),
    );

    // Saved, so the next start reads the file, by today's rules.
    await saveSession(at, "pmd", doc());
    expect((await session()).modelRevision).toBe(10);
    await forget();
    await openFromDisk(at);
    expect(marked()).toBeUndefined();
    await saveSession(at, "pmd", doc());
    expect((await session()).modelRevision).toBe(DOCUMENT_MODEL_REVISION);
    await forget();
  });
});
