/**
 * The post-`realpath` prefix re-check, on the path it was never running on.
 *
 * `annotations.ts` canonicalizes a caller-supplied `outputPath` with
 * `fs.realpath` and then re-screens the result for UNC and `\\?\` prefixes — a
 * symlinked export directory is legitimate, and following it is the point. It
 * once swallowed the `ENOENT` that `realpath` throws when the LEAF does not
 * exist yet, which is the normal case for an export. So the re-check ran on
 * overwrite and never on create-new: the branch the guard exists for was the
 * branch it skipped.
 *
 * These specs pin the create-new path. The discriminator is a **symlinked
 * parent with a missing leaf**, deliberately not a Windows junction: a
 * Windows-gated `describe` that no Windows job runs is green forever and reads
 * exactly like a pass (#1529), and the only Windows job that refuses a skip is
 * `windows-acl-proof`, whose script requires each named describe to be
 * registered with it.
 *
 * `runIf(!win32)` for the symlink half, so ubuntu's `check` is what runs it.
 * The non-symlink controls below run everywhere and exist so a broken fixture
 * cannot be mistaken for a fixed defect — if the plain case stopped returning a
 * path at all, the symlink assertions would be comparing two absences.
 */

import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { addDoc, removeDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import { registerAnnotationTools } from "../../src/server/mcp/annotations.js";
import { convertToMarkdown } from "../../src/server/mcp/convert.js";
import { populateYDoc } from "../../src/server/mcp/document.js";
import { getOpenDocs } from "../../src/server/mcp/document-service.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { setupMcpServer } from "../helpers/mcp-harness.js";
import { ownershipTestDispatch } from "../helpers/ownership-caller.js";

const POSIX = process.platform !== "win32";

/**
 * A tmpdir and a symlink pointing at it.
 *
 * The expectation is built from `fsp.realpath(realDir)`, never from
 * `os.tmpdir()`: on macOS `/var/folders` is itself a symlink, so the
 * uncanonicalized and canonicalized values would coincide and the assertion
 * would pass against the unfixed code.
 */
async function symlinkedDir(): Promise<{ realDir: string; linkDir: string }> {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), "tandem-export-"));
  await fsp.mkdir(path.join(base, "real"));
  const realDir = await fsp.realpath(path.join(base, "real"));
  const linkDir = path.join(base, "via-link");
  await fsp.symlink(realDir, linkDir);
  return { realDir, linkDir };
}

async function makeDir(): Promise<string> {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), "tandem-export-"));
  await fsp.mkdir(path.join(base, "real"));
  return base;
}

describe("export paths are canonicalized on create-new, not only on overwrite", () => {
  let counter = 0;

  beforeEach(() => {
    for (const id of [...getOpenDocs().keys()]) removeDoc(id);
    setActiveDocId(null);
    counter += 1;
  });

  describe("tandem_exportAnnotations", () => {
    function openDoc(): string {
      const id = `export-doc-${counter}`;
      populateYDoc(getOrCreateDocument(id), "Hello world");
      addDoc(id, {
        id,
        filePath: path.join(os.tmpdir(), `${id}.md`),
        format: "md",
        readOnly: false,
        source: "file",
      });
      setActiveDocId(id);
      return id;
    }

    /** The whole `{ error, code, message, data }` envelope. */
    async function exportEnvelope(outputPath: string): Promise<Record<string, unknown>> {
      // One client per call, closed here: `exportEnvelope` runs several times
      // inside a single test, so a module-level handle would close only the last.
      const { client, close } = await setupMcpServer([registerAnnotationTools], {
        dispatch: ownershipTestDispatch,
      });
      try {
        const result = (await client.callTool({
          name: "tandem_exportAnnotations",
          arguments: { outputPath, format: "json", writeToDisk: true },
        })) as { content: Array<{ type: string; text?: string }> };
        const text = result.content.find((c) => c.type === "text")?.text;
        return text ? JSON.parse(text) : {};
      } finally {
        await close();
      }
    }

    async function exportTo(outputPath: string): Promise<Record<string, unknown>> {
      const envelope = await exportEnvelope(outputPath);
      return (envelope.data as Record<string, unknown>) ?? {};
    }

    /**
     * Assert a rejection BY ITS CODE AND MESSAGE, never by an absent
     * `writtenPath`. An unrelated failure -- a bad fixture, a symlink that was
     * never created, a doc that never opened -- also produces no `writtenPath`,
     * so the weaker assertion is satisfied by a test that never exercised the
     * pin at all.
     */
    async function expectSuffixRejection(outputPath: string): Promise<void> {
      const envelope = await exportEnvelope(outputPath);
      expect(envelope.error, `expected a rejection, got: ${JSON.stringify(envelope)}`).toBe(true);
      expect(envelope.code).toBe("INVALID_PATH");
      expect(String(envelope.message)).toContain(".annotations.json");
    }

    it("writes a fresh sidecar at all (the control)", async () => {
      openDoc();
      const base = await makeDir();
      const out = path.join(base, "real", "fresh.annotations.json");

      const body = await exportTo(out);
      expect(body.writtenPath, `export failed outright: ${JSON.stringify(body)}`).toBeTruthy();
      await expect(fsp.access(body.writtenPath as string)).resolves.toBeUndefined();
    });

    // #1654 suffix pin. Each negative below kills a specific weaker pin:
    // a bare `CLAUDE.md` reject is satisfied by almost anything, so it alone
    // proves nothing about WHICH pin shipped.
    it("refuses a caller-named CLAUDE.md, and does not create it", async () => {
      openDoc();
      const base = await makeDir();
      const target = path.join(base, "real", "CLAUDE.md");

      await expectSuffixRejection(target);
      await expect(fsp.access(target)).rejects.toBeTruthy();
    });

    it("refuses a same-extension non-sidecar name (kills an extension-only pin)", async () => {
      openDoc();
      const base = await makeDir();
      // `format: "json"` and the target ends in `.json`, so an `extname`-shaped
      // pin accepts this. Only the `.annotations.json` SUFFIX refuses it.
      await expectSuffixRejection(path.join(base, "real", "settings.json"));
    });

    it("refuses the other format's suffix (kills an either-suffix pin)", async () => {
      openDoc();
      const base = await makeDir();
      // `exportTo` sends `format: "json"`. A pin accepting either suffix would
      // let this through; the format-matched pin does not.
      await expectSuffixRejection(path.join(base, "real", "notes.annotations.md"));
    });

    it("accepts a conforming name in an arbitrary directory (the positive control)", async () => {
      openDoc();
      const base = await makeDir();
      // Without this, a pin that refuses EVERYTHING passes every negative above.
      // It also pins the half the narrowing deliberately keeps: the destination
      // directory is unrestricted; only the leaf name is.
      const out = path.join(base, "real", "anywhere.annotations.json");
      const body = await exportTo(out);
      // `out` is `makeDir()`'s raw, non-canonical path; the app realpath's it
      // (annotations.ts:876-879) before returning. They coincide here, but not
      // on macOS, where `/var/folders` is itself a symlink (#1855).
      expect(body.writtenPath).toBe(await fsp.realpath(out));
    });

    it("accepts a case variant of the suffix", async () => {
      openDoc();
      const base = await makeDir();
      const out = path.join(base, "real", "Cased.Annotations.JSON");
      const body = await exportTo(out);
      expect(body.writtenPath).toBe(await fsp.realpath(out));
    });

    it.runIf(POSIX)(
      "refuses a conforming leaf that is a symlink to a non-conforming target",
      async () => {
        openDoc();
        const { realDir } = await symlinkedDir();
        const victim = path.join(realDir, "CLAUDE.md");
        await fsp.writeFile(victim, "original");
        const leaf = path.join(realDir, "laundered.annotations.json");
        await fsp.symlink(victim, leaf);

        // THE placement test. `annotations.ts` assigns `sidecarPath = real` when
        // realpath hits an existing leaf, so a pin on the caller's string --
        // even one line earlier -- accepts `laundered.annotations.json` and then
        // writes CLAUDE.md. Every other negative in this file passes against
        // that mutation; only this one fails.
        await expectSuffixRejection(leaf);
        expect(await fsp.readFile(victim, "utf-8")).toBe("original");
      },
    );

    it.runIf(POSIX)("resolves a symlinked parent when the leaf does not exist", async () => {
      openDoc();
      const { realDir, linkDir } = await symlinkedDir();

      const body = await exportTo(path.join(linkDir, "fresh.annotations.json"));

      expect(
        path.dirname(body.writtenPath as string),
        "the sidecar path was returned uncanonicalized, which means realpath's " +
          "ENOENT was swallowed and the post-resolve prefix re-check never ran",
      ).toBe(realDir);
    });
  });

  describe("convertToMarkdown (the .pmd Save As, POST /api/convert)", () => {
    function openPmdDoc(dir: string, over: { format?: "pmd" | "md"; upload?: boolean } = {}) {
      const id = `convert-doc-${counter}`;
      populateYDoc(getOrCreateDocument(id), "Hello world");
      addDoc(id, {
        id,
        filePath: over.upload ? `upload://${id}/${id}.pmd` : path.join(dir, `${id}.pmd`),
        format: over.format ?? "pmd",
        readOnly: false,
        source: over.upload ? "upload" : "file",
      });
      setActiveDocId(id);
      return id;
    }

    // #1654: the destination is derived from the source document, so the caller
    // cannot choose the folder or the created filename.
    it("writes the copy beside the source document (the control)", async () => {
      const base = await makeDir();
      const id = openPmdDoc(base);

      const result = await convertToMarkdown(id);
      expect(result.outputPath).toBe(path.join(base, `${id}.md`));
      expect(await fsp.readFile(result.outputPath, "utf-8")).toContain("Hello world");
    });

    it("never overwrites: a taken name gets a numbered suffix", async () => {
      const base = await makeDir();
      const id = openPmdDoc(base);
      await fsp.writeFile(path.join(base, `${id}.md`), "taken");

      const result = await convertToMarkdown(id);
      expect(result.outputPath).toBe(path.join(base, `${id}-1.md`));
      expect(await fsp.readFile(path.join(base, `${id}.md`), "utf-8")).toBe("taken");
    });

    it("reports no open document as NO_DOCUMENT, not FILE_NOT_FOUND (#1796)", async () => {
      await expect(convertToMarkdown("no-such-doc-id")).rejects.toMatchObject({
        code: "NO_DOCUMENT",
      });
    });

    it("refuses a format other than .pmd: UNSUPPORTED_FORMAT", async () => {
      const id = openPmdDoc(await makeDir(), { format: "md" });
      await expect(convertToMarkdown(id)).rejects.toMatchObject({ code: "UNSUPPORTED_FORMAT" });
    });

    it("refuses an upload, which has no folder to write to: INVALID_PATH", async () => {
      const id = openPmdDoc(await makeDir(), { upload: true });
      await expect(convertToMarkdown(id)).rejects.toMatchObject({ code: "INVALID_PATH" });
    });

    // Pins that MAX_ATTEMPTS candidates are actually exhausted: the loop bound
    // was once off by one from its own error message.
    it("answers CONFLICT once every numbered name is taken", async () => {
      const base = await makeDir();
      const id = openPmdDoc(base);
      const names = [`${id}.md`, ...Array.from({ length: 999 }, (_, i) => `${id}-${i + 1}.md`)];
      // Batched: one Promise.all over 1000 writes risks EMFILE.
      for (let i = 0; i < names.length; i += 50) {
        await Promise.all(
          names.slice(i, i + 50).map((name) => fsp.writeFile(path.join(base, name), "x")),
        );
      }
      await expect(convertToMarkdown(id)).rejects.toMatchObject({ code: "CONFLICT" });
    }, 120_000);

    // The ordinary read-but-not-write folder: `findAvailablePath`'s `fs.access`
    // says ENOENT (so the path reads as free), and the failure lands on
    // `atomicWrite`. Unclassified it was a 423 over `/api`, whose body
    // `sendApiError` overrides with "File is locked by another program."
    //
    // The Windows twin (`icacls /deny (WD,AD)`, errno EPERM) is in
    // `convert-output-acl-win.test.ts`. Root ignores directory permissions,
    // hence the `getuid` guard.
    it.runIf(POSIX && process.getuid?.() !== 0)(
      "a source folder that is not writable: PERMISSION_DENIED from the WRITE, not FILE_LOCKED",
      async () => {
        const base = await makeDir();
        const dir = path.join(base, "real");
        const id = openPmdDoc(dir);
        await fsp.chmod(dir, 0o555);
        try {
          // Precondition: the probe reads the path as free, so this reaches the write.
          await expect(fsp.access(path.join(dir, `${id}.md`))).rejects.toMatchObject({
            code: "ENOENT",
          });
          await expect(convertToMarkdown(id)).rejects.toMatchObject({
            code: "PERMISSION_DENIED",
            message: expect.stringContaining(dir),
          });
        } finally {
          await fsp.chmod(dir, 0o755);
        }
      },
    );
  });
});
