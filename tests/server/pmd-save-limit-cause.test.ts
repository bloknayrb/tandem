/**
 * A `.pmd` save the parser refuses for size says the same fixed words to the
 * user, and keeps the parser's error as its `cause`, so the log line names the
 * limit that refused it (parse-time, parse-memory, …) and the notice does not.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock(import("../../src/server/file-io/md-parse"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/file-io/md-parse")>();
  return {
    ...original,
    savePmdInWorker: vi.fn(async () => {
      throw original.parseLimitError("parse-time");
    }),
  };
});

import { PmdSaveRefusal, savePmdToDisk } from "../../src/server/documents/pmd-save.js";
import type { OpenDoc } from "../../src/server/documents/registry.js";
import { mdastToYDoc } from "../../src/server/file-io/mdast-ydoc.js";
import { loadPmd } from "../../src/server/file-io/pmd/file.js";

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-pmd-limit-"));
afterAll(() => fs.rm(dir, { recursive: true, force: true }));

const FILE = "%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\nOne two.\n%PMD:end\n";

describe("a save refused by a parse limit", () => {
  it("keeps the limit as its cause, and only the fixed words in its message", async () => {
    const filePath = path.join(dir, "big.pmd");
    await fs.writeFile(filePath, FILE);
    const doc = new Y.Doc();
    mdastToYDoc(doc, loadPmd(FILE).tree);
    const docState = { filePath, format: "pmd" } as unknown as OpenDoc;
    const err = await savePmdToDisk({ id: "x", doc, docState, rawConflict: undefined }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PmdSaveRefusal);
    const refusal = err as PmdSaveRefusal;
    expect(refusal.message).toMatch(/^This file is too large or complex for Tandem to save into\./);
    expect(refusal.cause).toMatchObject({ code: "FILE_TOO_LARGE", reason: "parse-time" });
    expect(refusal.message).not.toContain((refusal.cause as Error).message);
  });
});
