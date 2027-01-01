/**
 * A `.pmd` table's cell is trimmed of spaces and tabs only (SPEC 3.1, and the
 * reference parser's `a_line_is_trimmed_of_spaces_and_tabs_and_of_nothing_else`).
 * JavaScript's `trim()` takes more, so a save that changed one cell took the
 * no-break spaces and U+FEFF from the edges of all of them, and said nothing.
 *
 * A save can't be trusted to notice: its own check reads a no-break space as a
 * space. So these compare the bytes.
 */

import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PhrasingContent, Root, Table } from "mdast";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock("../../src/server/file-watcher", async (original) => ({
  ...(await original<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
  unwatchFile: vi.fn(),
}));
vi.mock("../../src/server/file-io/regular-file", async (original) => {
  const real = await original<typeof import("../../src/server/file-io/regular-file")>();
  return { ...real, readRegularFile: vi.fn(real.readRegularFile) };
});

import { docHash } from "../../src/server/annotations/doc-hash.js";
import { closeStore, getAnnotationsDir } from "../../src/server/annotations/store.js";
import { openFromDisk } from "../../src/server/documents/open.js";
import { getOpenDocs, type OpenDoc } from "../../src/server/documents/registry.js";
import { addDoc, removeDoc } from "../../src/server/documents/registry-testing.js";
import { resolveExternalConflict } from "../../src/server/documents/reload-family.js";
import { clearFileSyncContext } from "../../src/server/events/queue.js";
import { loadMarkdown, saveMarkdown } from "../../src/server/file-io/markdown.js";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { loadPmd, savePmd } from "../../src/server/file-io/pmd/file.js";
import { readRegularFile } from "../../src/server/file-io/regular-file.js";
import { docIdFromPath, extractText } from "../../src/server/mcp/document-model.js";
import { closeDocumentById, saveDocumentToDisk } from "../../src/server/mcp/document-service.js";
import { resetForTesting } from "../../src/server/notifications.js";
import { SESSION_DIR } from "../../src/server/platform.js";
import { rangeReader } from "../../src/server/positions.js";
import { saveSession, sessionKey } from "../../src/server/session/manager.js";
import { beginStartupRestore, endStartupRestore } from "../../src/server/startup-notices.js";
import { getOrCreateDocument, removeDocument } from "../../src/server/yjs/provider.js";
import { DOCUMENT_MODEL_REVISION, Y_MAP_ANNOTATIONS } from "../../src/shared/constants.js";
import { withBrowser } from "../../src/shared/origins.js";
import { readTableBlock } from "../../src/shared/pmd/table-view.js";
import { toFlatOffset } from "../../src/shared/positions/types.js";
import { anchorFlatRange } from "../../src/shared/positions/ydoc.js";
import type { Annotation } from "../../src/shared/types.js";

const NBSP = "\u00A0";
const BOM = "\uFEFF";

/** Every character `trim()` takes, but for the space, the tab and the line ends. */
const UNICODE_SPACES = Array.from({ length: 0x10000 }, (_, c) => String.fromCharCode(c)).filter(
  (c) => c.trim() === "" && !/[ \t\r\n]/.test(c),
);

const file = (body: string) =>
  `%PMD-0.1\n%PMD:meta\ntitle: T\nlang: en\n%PMD:body\n${body}\n%PMD:end\n`;
const bodyOf = (text: string) => text.split("%PMD:body\n")[1].split("\n%PMD:end")[0];

/** The tree the editor holds for `text`. */
function editorTree(text: string): Root {
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(text).tree as Root);
  return yDocToMdast(doc) as Root;
}

/** Save `body` with cell `[row, col]` of its first table set to `cell`. */
function withCell(body: string, [row, col]: [number, number], cell: string | PhrasingContent[]) {
  const text = file(body);
  const tree = editorTree(text);
  const table = tree.children.find((n): n is Table => n.type === "table") as Table;
  table.children[row].children[col].children =
    typeof cell === "string" ? [{ type: "text", value: cell }] : cell;
  return bodyOf(savePmd(text, tree).text);
}

describe("a save that changes another cell", () => {
  it("knows which characters it is about", () => {
    expect(UNICODE_SPACES).toEqual(expect.arrayContaining([NBSP, BOM, "\u3000", "\u202F", "\v"]));
  });

  it.each(UNICODE_SPACES.map((c) => [c.charCodeAt(0).toString(16), c]))(
    "keeps U+%s at the edges of a cell and alone in one",
    (_hex, c) => {
      const row = `| ${c}a${c} | ${c} | end |`;
      const saved = withCell(`${row}\n|--|--|--|\n${row}`, [1, 2], "new");
      expect(saved).toBe(`${row}\n|--|--|--|\n| ${c}a${c} | ${c} | new |`);
    },
  );

  it("keeps one written by its name", () => {
    expect(withCell("| h | i |\n|--|--|\n| &nbsp;2 | x |", [1, 1], "y")).toBe(
      `| h | i |\n|--|--|\n| ${NBSP}2 | y |`,
    );
  });

  it("still drops spaces and tabs", () => {
    expect(withCell("|\t a \t| b |\n|--|--|\n| 1 | 2 |", [1, 1], " \tx\t ")).toBe(
      "| a | b |\n|--|--|\n| 1 | x |",
    );
  });
});

describe("what is typed into a cell", () => {
  const table = "| h |\n|--|\n| 1 |";
  const saved = (cell: string | PhrasingContent[]) => withCell(table, [1, 0], cell).split("\n")[2];

  it("keeps a no-break space at its edges and beside a line end", () => {
    expect(saved(`${NBSP}x${NBSP}`)).toBe(`| ${NBSP}x${NBSP} |`);
    expect(saved(`x${NBSP}\n${NBSP}y`)).toBe(`| x${NBSP} ${NBSP}y |`);
  });

  it("is no delimiter row when it is dashes beside one", () => {
    expect(saved(`${NBSP}--`)).toBe(`| ${NBSP}\\-- |`);
    expect(saved(`:-${NBSP}`)).toBe(`| \\:-${NBSP} |`);
  });
});

describe("beside bold text", () => {
  // White space to JavaScript but not to the format, so a mark does not open or
  // close between one and punctuation. `trim()` used to take it off a cell's edge;
  // in a paragraph the save was refused.
  const N = (c: string) => `&#x${c.charCodeAt(0).toString(16).toUpperCase()};`;

  it.each([BOM, "\v", "\u2028", "\u2029"].map((c) => [c.charCodeAt(0).toString(16), c]))(
    "U+%s is written by its number where the bold needs it",
    (_hex, c) => {
      const cell = (written: string) =>
        withCell(`| ${written} | b |\n|--|--|\n| 1 | 2 |`, [1, 1], "x").split("\n")[0];
      expect(cell(`**${c}(a)**`)).toBe(`| ${N(c)}**(a)** | b |`);
      expect(cell(`**Total:${c}**`)).toBe(`| **Total:**${N(c)} | b |`);
      expect(cell(`${N(c)}**(a)**${N(c)}`)).toBe(`| ${N(c)}**(a)**${N(c)} | b |`);
      // Where it does not, it stays as it is.
      expect(cell(`${c}**a**`)).toBe(`| ${c}**a** | b |`);
    },
  );

  const A: PhrasingContent = { type: "strong", children: [{ type: "text", value: "(a)" }] };
  it.each<[string, PhrasingContent[], string]>([
    ["", [A], "x&#xFEFF;**(a)**"],
    [
      ", with a mark that touches it",
      [A, { type: "emphasis", children: [{ type: "text", value: "(b)" }] }],
      "x&#xFEFF;**(a)***(b)*",
    ],
  ])("saves such a paragraph too%s", (_name, marks, written) => {
    const text = file("One.");
    const tree = editorTree(text);
    tree.children = [
      { type: "paragraph", children: [{ type: "text", value: `x${BOM}` }, ...marks] },
    ];
    const saved = savePmd(text, tree);
    expect(bodyOf(saved.text)).toBe(written);
    expect(saved.notices).toEqual([]);
  });
});

describe("a table the editor draws from its source", () => {
  const drawn = (rows: string, caption = "") => readTableBlock(`::: table\n${rows}${caption}\n:::`);

  it("has the characters in its cells, and the right place for each", () => {
    const text = `| ${NBSP}a |\n|--|\n| ${BOM}1 |`;
    const view = readTableBlock(text);
    expect(view?.head[0].cells[0]).toMatchObject({ text: `${NBSP}a`, at: text.indexOf(NBSP) });
    expect(view?.body[0].cells[0]).toMatchObject({ text: `${BOM}1`, at: text.indexOf(BOM) });
  });

  it("joins no cell that holds more than the sign", () => {
    expect(drawn("| a | < |\n|--|--|\n| 1 | 2 |")?.head[0].cells).toHaveLength(1);
    expect(drawn(`| a | ${NBSP}< |\n|--|--|\n| 1 | 2 |`)?.head[0].cells).toHaveLength(2);
  });

  it("keeps them in its caption", () => {
    expect(drawn("| a |\n|--|\n| 1 |", `\n\n${NBSP}About.`)?.caption).toBe(`${NBSP}About.`);
  });
});

it("a Markdown table keeps a cell of only a no-break space", () => {
  const doc = new Y.Doc();
  loadMarkdown(doc, "| a | &nbsp; |\n| - | - |\n| 1 | 2 |\n");
  const cells = saveMarkdown(doc).split("\n")[0].split("|");
  expect(cells[2]).toContain(NBSP);
});

it("the files that read a cell call no trim() but the delimiter row's", () => {
  const calls = ["src/shared/pmd/table.ts", "src/shared/pmd/table-view.ts"]
    .concat("src/server/file-io/pmd/table.ts")
    .flatMap((f) =>
      readFileSync(path.join(__dirname, "../..", f), "utf8")
        .split("\n")
        .filter((l) => /\.trim(Start|End)?\(\)/.test(l) && !/^\s*(\*|\/\/)/.test(l)),
    );
  expect(calls.map((l) => l.trim())).toEqual(["const t = cell.trim();"]);
});

describe("a file last read by an older version", () => {
  let dir: string;
  let at: string;
  let count = 0;
  beforeAll(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tandem-cells-")));
  });
  afterAll(() => fs.rm(dir, { recursive: true, force: true }));
  beforeEach(() => {
    at = path.join(dir, `doc-${count++}.pmd`);
    resetForTesting();
  });

  const TABLE = `| ${NBSP}a${NBSP} | ${BOM}b |\n|:-|-:|\n| 1${NBSP} | &nbsp;2 |\n| ${NBSP} | ${NBSP}**c** |`;
  const SOURCE = file(`Start.\n\n${TABLE}\n\nThe target is here.`);

  const id = () => docIdFromPath(at);
  const doc = () => getOrCreateDocument(id());
  const forget = () => {
    clearFileSyncContext(id());
    removeDoc(id());
    removeDocument(id());
  };

  /** Open the file as the older version read it: its rows (each starts with a pipe) trimmed. */
  async function openAsBefore(source: string): Promise<void> {
    const older = source.replace(/^(> )?\|.*\|$/gm, (row) =>
      row
        .split("|")
        .map((c, k) => (k === 0 ? c : ` ${c.trim()} `))
        .join("|")
        .trimEnd(),
    );
    expect(older).not.toBe(source);
    await fs.writeFile(at, older);
    await openFromDisk(at);
  }

  function comment(words: string): void {
    const from = extractText(doc()).indexOf(words);
    expect(from).toBeGreaterThan(0);
    const to = from + words.length;
    withBrowser(doc(), () =>
      doc()
        .getMap(Y_MAP_ANNOTATIONS)
        .set("c", {
          id: "c",
          author: "user",
          type: "comment",
          audience: "outbound",
          status: "pending",
          content: "mine",
          timestamp: 1,
          rev: 1,
          range: { from, to },
          relRange: anchorFlatRange(doc(), toFlatOffset(from), toFlatOffset(to)),
        }),
    );
  }

  function commentIsOn(): string {
    const text = extractText(doc());
    const record = doc().getMap<Annotation>(Y_MAP_ANNOTATIONS).get("c") as Annotation;
    const { range } = rangeReader(doc(), text)(record).annotation;
    return text.slice(range.from, range.to);
  }

  /** Close Tandem with the session of an older version left behind, then write the real file. */
  async function quitBefore8(change: Record<string, unknown>, source = SOURCE): Promise<void> {
    await saveSession(at, "pmd", doc());
    await closeStore(docHash(at));
    forget();
    await fs.writeFile(at, source);
    const { mtimeMs } = await fs.stat(at);
    const p = path.join(SESSION_DIR, `${sessionKey(at)}.json`);
    const session = JSON.parse(await fs.readFile(p, "utf-8"));
    Object.assign(session, { modelRevision: 7, sourceFileMtime: mtimeMs }, change);
    await fs.writeFile(p, JSON.stringify(session));
  }

  it("is read again, with its comments on their words", async () => {
    await openAsBefore(SOURCE);
    comment("target");
    await quitBefore8({});
    await openFromDisk(at);
    expect(extractText(doc())).toContain(`${NBSP}a${NBSP}`);
    expect(commentIsOn()).toBe("target");
  });

  it.each([
    ["", SOURCE],
    [", in a quote", file(`> Start.\n>\n${TABLE.replace(/^/gm, "> ")}\n\nThe target is here.`)],
    [
      ", with such a character beside a pipe that splits no cell",
      file(`a | ${NBSP}b |\n\n\`\`\`\nx | ${NBSP}y | z\n\`\`\`\n\n${TABLE}\n\nThe target is here.`),
    ],
  ])("has comments on their words after it was closed%s", async (_name, source) => {
    await openAsBefore(source);
    comment("target");
    await closeDocumentById(id());
    forget();
    // As a version before 1.5.1 wrote it: without the text its offsets count.
    const envelope = path.join(getAnnotationsDir(), `${docHash(at)}.json`);
    const { anchors, ...stored } = JSON.parse(await fs.readFile(envelope, "utf-8"));
    expect(anchors).toBeDefined();
    await fs.writeFile(envelope, JSON.stringify(stored));
    await fs.writeFile(at, source);
    await openFromDisk(at);
    expect(commentIsOn()).toBe("target");
  });

  async function saveUnsavedEdit(edit: () => void, source = SOURCE): Promise<string> {
    await openAsBefore(source);
    withBrowser(doc(), edit);
    await quitBefore8({ dirty: true }, source);
    await openFromDisk(at);
    await resolveExternalConflict(id(), "keep");
    expect((await saveDocumentToDisk(id(), "manual")).status).toBe("saved");
    return fs.readFile(at, "utf-8");
  }
  const element = (...at: number[]) =>
    at.reduce<Y.XmlFragment>((el, k) => el.get(k) as Y.XmlElement, doc().getXmlFragment("default"));

  it("with unsaved edits keeps a table they did not touch", async () => {
    const saved = await saveUnsavedEdit(() => (element(0).get(0) as Y.XmlText).insert(5, " now"));
    expect(saved).toBe(SOURCE.replace("Start.", "Start now."));
  });

  it("with unsaved edits in the table keeps them", async () => {
    const saved = await saveUnsavedEdit(() =>
      (element(1, 1, 0, 0).get(0) as Y.XmlText).insert(1, "23"),
    );
    expect(saved).toContain(`| 123 | ${NBSP}2 |`);
  });

  it("with unsaved edits keeps the other cells beside one whose bold read another way", async () => {
    const table = (first: string) => `| ${first} | ${BOM}b |\n|--|--|\n| 1 | 2 |`;
    const saved = await saveUnsavedEdit(
      () => (element(1).get(0) as Y.XmlText).insert(3, " now"),
      file(`${table(`${BOM}**(a)**`)}\n\nEnd.`),
    );
    expect(bodyOf(saved)).toBe(`${table("**(a)**")}\n\nEnd now.`);
  });

  it("with unsaved edits is compared again when the file was held", async () => {
    await openAsBefore(SOURCE);
    withBrowser(doc(), () => (element(0).get(0) as Y.XmlText).insert(5, " now"));
    await quitBefore8({ dirty: true });
    const held = Object.assign(new Error("held"), { code: "EBUSY" });
    vi.mocked(readRegularFile).mockRejectedValueOnce(held);
    await openFromDisk(at);
    // As when the rest of the open takes longer than the first wait.
    const entry = getOpenDocs().get(id()) as OpenDoc;
    removeDoc(id());
    await new Promise((r) => setTimeout(r, 1300));
    addDoc(id(), entry);
    // As when a window connects while the file is read.
    const real = vi.mocked(readRegularFile).getMockImplementation() as typeof readRegularFile;
    vi.mocked(readRegularFile).mockImplementationOnce(async (p) => {
      swapDocument();
      return real(p);
    });
    await isPutBackLater();
  });

  it("with unsaved edits is put right in the document a window brought meanwhile", async () => {
    await openAsBefore(SOURCE);
    withBrowser(doc(), () => (element(0).get(0) as Y.XmlText).insert(5, " now"));
    await quitBefore8({ dirty: true });
    const real = vi.mocked(readRegularFile).getMockImplementation() as typeof readRegularFile;
    vi.mocked(readRegularFile).mockImplementationOnce(async (p) => {
      swapDocument();
      return real(p);
    });
    await openFromDisk(at);
    await isPutBackLater();
  });

  it("with unsaved edits is compared once start-up is done", async () => {
    await openAsBefore(SOURCE);
    withBrowser(doc(), () => (element(0).get(0) as Y.XmlText).insert(5, " now"));
    comment("target");
    await quitBefore8({ dirty: true });
    beginStartupRestore();
    await openFromDisk(at);
    endStartupRestore();
    // Until then a save would lose them, and so would a restart that did not ask again.
    await resolveExternalConflict(id(), "keep");
    expect((await saveDocumentToDisk(id(), "manual")).skipCode).toBe("SAVE_IN_PROGRESS");
    const stamp = async () => {
      await saveSession(at, "pmd", doc(), { dirty: true });
      const p = path.join(SESSION_DIR, `${sessionKey(at)}.json`);
      return JSON.parse(await fs.readFile(p, "utf-8")).modelRevision;
    };
    expect(await stamp()).toBe(7);
    await isPutBackLater();
    expect(await stamp()).toBe(DOCUMENT_MODEL_REVISION);
    expect((await saveDocumentToDisk(id(), "manual")).status).toBe("saved");
    expect(commentIsOn()).toBe("target");
  });

  it("with unsaved edits keeps a table whose empty cell lost its text node", async () => {
    const saved = await saveUnsavedEdit(() => {
      (element(0).get(0) as Y.XmlText).insert(5, " now");
      element(1, 2, 0, 0).delete(0, 1);
    });
    expect(saved).toBe(SOURCE.replace("Start.", "Start now."));
  });

  /** As Hocuspocus does for the first window that connects. */
  function swapDocument(): void {
    const replaced = doc();
    removeDocument(id());
    Y.applyUpdate(doc(), Y.encodeStateAsUpdate(replaced));
    replaced.destroy();
  }

  async function isPutBackLater(): Promise<void> {
    expect(extractText(doc())).not.toContain(`${NBSP}a`);
    await vi.waitFor(() => expect(extractText(doc())).toContain(`${NBSP}a${NBSP}`), 5000);
  }

  it("with unsaved edits has a comment on its words that holds offsets alone", async () => {
    await openAsBefore(SOURCE);
    comment("target");
    withBrowser(doc(), () => {
      const map = doc().getMap<Annotation>(Y_MAP_ANNOTATIONS);
      const { relRange: _, ...record } = map.get("c") as Annotation;
      map.set("c", record as Annotation);
    });
    await quitBefore8({ dirty: true });
    await openFromDisk(at);
    expect(extractText(doc())).toContain(`${NBSP}a${NBSP}`);
    expect(commentIsOn()).toBe("target");
  });

  it("with one of two tables that read alike deleted, leaves the other as it was", async () => {
    const [a, b] = [`| h |\n|--|\n| ${NBSP}x |`, "| h |\n|--|\n| x |"];
    const saved = await saveUnsavedEdit(
      () => doc().getXmlFragment("default").delete(0, 1),
      file(`${a}\n\nBetween.\n\n${b}`),
    );
    expect(bodyOf(saved)).toBe(`Between.\n\n${b}`);
  });
});
