/**
 * A `.pmd` save keeps the file's recorded page layout (LAYOUT 10.3).
 *
 * The recorded fixtures are made by the engine here and checked before the
 * edit, so a test can't pass on a file whose layout was never good. What is
 * asserted of a save is the engine's own verdict on the bytes on disk.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock(import("../../src/server/file-watcher"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
  suppressNextChange: vi.fn(),
}));
vi.mock(import("../../src/server/file-io/pmd-record.js"), { spy: true });

import { openFromDisk } from "../../src/server/documents/open.js";
import { layoutSpan, withoutLayout as without } from "../../src/server/file-io/pmd/container.js";
import { PmdLayout, type WasmModule } from "../../src/server/file-io/pmd/layout-engine.js";
import { isLayoutRecord, recordLayout } from "../../src/server/file-io/pmd/record-layout.js";
import { engineModule, layoutKey, shutdownPmdPages } from "../../src/server/file-io/pmd-pages.js";
import { type RecordOutcome, recordPmdLayout } from "../../src/server/file-io/pmd-record.js";
import { saveDocumentToDisk } from "../../src/server/mcp/document-service.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { clearOpenDocs } from "../helpers/doc-service.js";

const fixtures = path.resolve(import.meta.dirname, "../fixtures/pmd");
const record = vi.mocked(recordPmdLayout);

let engine: WasmModule;
let dir: string;
const recorded: Record<string, string> = {};

beforeAll(async () => {
  engine = (await engineModule()).module;
  for (const name of ["article", "report", "invoice", "form"]) {
    const text = recordLayout(
      engine,
      await fs.readFile(path.join(fixtures, `${name}.pmd`), "utf8"),
    );
    if (!text) throw new Error(`${name} could not be recorded`);
    recorded[name] = text;
  }
});
beforeEach(async () => {
  clearOpenDocs();
  record.mockClear();
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "pmd-layout-"));
});
afterEach(async () => {
  clearOpenDocs();
  await fs.rm(dir, { recursive: true, force: true });
});
afterAll(shutdownPmdPages);

const verdict = (text: string) => new PmdLayout(engine, text).verdict;
const GOOD = { valid: true, recorded: true, stale: false };

/** Open `text` as a file; `edit` adds a word to its first paragraph, `save` saves it. */
async function open(text: string) {
  const file = path.join(dir, "doc.pmd");
  await fs.writeFile(file, text);
  const { documentId } = await openFromDisk(file);
  const doc = getOrCreateDocument(documentId);
  const first = () =>
    doc
      .getXmlFragment("default")
      .toArray()
      .find(
        (n): n is Y.XmlElement =>
          n instanceof Y.XmlElement && n.nodeName === "paragraph" && !n.getAttribute("markdownRaw"),
      )
      ?.get(0) as Y.XmlText;
  return {
    file,
    edit: (word: string) => first().insert(0, `${word} `, {}),
    save: async () => {
      const r = await saveDocumentToDisk(documentId, "manual");
      expect(r.status, r.reason).toBe("saved");
      return { notices: (r.pmdNotices ?? []).join(" "), text: await fs.readFile(file, "utf8") };
    },
  };
}

const PLAIN = ["%PMD-0.1", "%PMD:body", "One paragraph.", "%PMD:end", ""].join("\n");
const fail = (reason: Extract<RecordOutcome, { ok: false }>["reason"]) =>
  record.mockResolvedValueOnce({ ok: false, reason });

describe("a save of a file with a recorded layout", () => {
  it.each(["article", "report", "invoice", "form"])(
    "records %s.pmd's layout again",
    async (name) => {
      expect(verdict(recorded[name])).toEqual(GOOD);
      const doc = await open(recorded[name]);
      doc.edit("Reworded");
      const { text, notices } = await doc.save();
      expect(text).toContain("Reworded");
      expect(verdict(text)).toEqual(GOOD);
      expect(notices).not.toContain("layout");
      // Its pages are the ones the view already laid out.
      expect(await layoutKey(text)).toBe(await layoutKey(without(text)));
      // A second save finds a layout to keep again.
      doc.edit("Twice");
      expect(verdict((await doc.save()).text)).toEqual(GOOD);
    },
  );

  it("never lays out a file that had none", async () => {
    const doc = await open(await fs.readFile(path.join(fixtures, "article.pmd"), "utf8"));
    doc.edit("Reworded");
    const { text } = await doc.save();
    expect(layoutSpan(text)).toBeUndefined();
    expect(record).not.toHaveBeenCalled();
  });

  it("saves without the layout when it can't be made, and puts it back on the next save", async () => {
    const doc = await open(recorded.invoice);
    fail("crashed");
    doc.edit("One");
    const lost = await doc.save();
    expect(layoutSpan(lost.text)).toBeUndefined();
    expect(lost.notices).toContain("The next save with a change tries again");
    doc.edit("Two");
    const back = await doc.save();
    expect(verdict(back.text)).toEqual(GOOD);
    expect(back.notices).not.toContain("layout");
  });

  it("does not add a layout to a file another program changed since", async () => {
    const doc = await open(recorded.invoice);
    fail("invalid");
    doc.edit("One");
    const { text } = await doc.save();
    record.mockClear();
    clearOpenDocs();
    const theirs = text.replace("One ", "Uno ");
    expect(theirs).not.toBe(text);
    const again = await open(theirs);
    again.edit("Two");
    await again.save();
    expect(record).not.toHaveBeenCalled();
  });

  it.each(["time", "trap", "too-large"] as const)("gives up for good after %s", async (reason) => {
    const doc = await open(recorded.invoice);
    fail(reason);
    doc.edit("One");
    expect((await doc.save()).notices).toContain("too large or complex");
    record.mockClear();
    doc.edit("Two");
    await doc.save();
    expect(record).not.toHaveBeenCalled();
  });

  it("does not replace a layout made for another version of the rules", async () => {
    const doc = await open(
      recorded.invoice.replace("%PMD:layout\nversion 1\n", "%PMD:layout\nversion 2\n"),
    );
    doc.edit("One");
    const { text, notices } = await doc.save();
    expect(layoutSpan(text)).toBeUndefined();
    expect(notices).toContain("another version of the layout rules");
    expect(record).not.toHaveBeenCalled();
  });
});

describe("recordPmdLayout", () => {
  it("runs saves one at a time and answers each its own", async () => {
    const texts = [without(recorded.invoice), without(recorded.form)];
    const got = await Promise.all(texts.map((t) => recordPmdLayout(t)));
    expect(got).toEqual([
      { ok: true, text: recorded.invoice },
      { ok: true, text: recorded.form },
    ]);
  });

  it("answers for a file with nothing to lay it out in, or that is no .pmd", async () => {
    // No font: the engine opens nothing.
    expect((await recordPmdLayout(PLAIN)).ok).toBe(false);
    expect(await recordPmdLayout("hello")).toEqual({ ok: false, reason: "invalid" });
  });

  it("ends a running job at shutdown, and the save gets an answer", async () => {
    const job = recordPmdLayout(without(recorded.report));
    await vi.waitFor(async () => {
      await shutdownPmdPages();
      await expect(Promise.race([job, Promise.resolve("running")])).resolves.not.toBe("running");
    });
    expect((await job).ok).toBe(false);
  });
});

describe("the record written into the file", () => {
  it("is taken only when every line has the shape of a record", () => {
    const good = ["version 1", "face a", "page 1 1 1", "lang"];
    expect(isLayoutRecord(good)).toBe(true);
    for (const bad of [
      "",
      "%PMD:end",
      "script x",
      "text 1 2 a\rb",
      "text 1 2 a\u2028b",
      " face a",
    ]) {
      expect(isLayoutRecord([...good, bad]), JSON.stringify(bad)).toBe(false);
    }
    expect(isLayoutRecord(["version 2", "face a"])).toBe(false);
    expect(isLayoutRecord(["version 1"])).toBe(false);
  });

  it("finds the section whatever stands around it, and nothing that only looks like it", () => {
    const of = (s: string) => {
      const span = layoutSpan(s);
      return span && [s.slice(span.from, span.to), span.firstLine];
    };
    expect(of(PLAIN)).toBeUndefined();
    expect(of("%PMD-0.1\n%PMD:layoutx\nversion 1\n%PMD:end\n")).toBeUndefined();
    expect(of("%PMD-0.1\n%PMD:layout\n%PMD:end\n")).toEqual(["%PMD:layout\n", ""]);
    expect(of("%PMD-0.1\n%PMD:layout\nversion 1\nface a\n%PMD:form\n")).toEqual([
      "%PMD:layout\nversion 1\nface a\n",
      "version 1",
    ]);
  });
});
