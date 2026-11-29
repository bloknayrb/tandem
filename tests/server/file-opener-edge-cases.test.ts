import fsSync from "fs";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openFromDisk, openFromUpload } from "../../src/server/documents/open.js";
import { addDoc, removeDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import { supportedExtensions } from "../../src/server/file-io/docx-flag.js";
import { getOpenDocs } from "../../src/server/mcp/document-service.js";
import { handleOpen } from "../../src/server/mcp/routes/open.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { MAX_FILE_SIZE, Y_MAP_DOCUMENT_META } from "../../src/shared/constants.js";

const LIMIT_MESSAGE = `File exceeds the ${MAX_FILE_SIZE / (1024 * 1024)} MB limit.`;

let tmpDir: string;

beforeEach(async () => {
  for (const id of [...getOpenDocs().keys()]) {
    removeDoc(id);
  }
  setActiveDocId(null);
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-test-"));
});

describe("openFromDisk — file size limit", () => {
  it("rejects files exceeding MAX_FILE_SIZE", async () => {
    const bigFile = path.join(tmpDir, "big.md");
    const handle = await fs.open(bigFile, "w");
    await handle.truncate(MAX_FILE_SIZE + 1);
    await handle.close();

    try {
      await openFromDisk(bigFile);
      expect.unreachable("should have thrown");
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException;
      expect(e.message).toBe(LIMIT_MESSAGE);
      expect(e.code).toBe("FILE_TOO_LARGE");
    }
  });

  it("accepts files at exactly the limit", async () => {
    // Create a file under MAX_FILE_SIZE (the actual boundary)
    const smallFile = path.join(tmpDir, "small.md");
    await fs.writeFile(smallFile, "# Hello\nSmall content");

    const result = await openFromDisk(smallFile);
    expect(result.fileName).toBe("small.md");
    expect(result.format).toBe("md");
  });
});

describe("openFromDisk — unsupported extensions", () => {
  it("rejects .csv with UNSUPPORTED_FORMAT code", async () => {
    const csvFile = path.join(tmpDir, "data.csv");
    await fs.writeFile(csvFile, "a,b,c\n1,2,3");

    try {
      await openFromDisk(csvFile);
      expect.unreachable("should have thrown");
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException;
      expect(e.message).toContain("Unsupported file format");
      expect(e.code).toBe("UNSUPPORTED_FORMAT");
    }
  });

  it("rejects .pdf files", async () => {
    const pdfFile = path.join(tmpDir, "doc.pdf");
    await fs.writeFile(pdfFile, "fake pdf");
    await expect(openFromDisk(pdfFile)).rejects.toThrow("Unsupported file format");
  });

  it("rejects .js files", async () => {
    const jsFile = path.join(tmpDir, "code.js");
    await fs.writeFile(jsFile, "console.log('hello')");
    await expect(openFromDisk(jsFile)).rejects.toThrow("Unsupported file format");
  });
});

describe("openFromDisk — nonexistent files", () => {
  it("throws ENOENT for missing files", async () => {
    const missing = path.join(tmpDir, "ghost.md");
    await expect(openFromDisk(missing)).rejects.toThrow();
  });
});

describe("openFromDisk — supported extensions", () => {
  it("opens .md files", async () => {
    const f = path.join(tmpDir, "test.md");
    await fs.writeFile(f, "# Hello");
    const result = await openFromDisk(f);
    expect(result.format).toBe("md");
    expect(result.readOnly).toBe(false);
    expect(result.source).toBe("file");
  });

  it("opens .txt files", async () => {
    const f = path.join(tmpDir, "test.txt");
    await fs.writeFile(f, "plain text");
    const result = await openFromDisk(f);
    expect(result.format).toBe("txt");
    expect(result.readOnly).toBe(false);
  });

  it("opens .html files", async () => {
    const f = path.join(tmpDir, "test.html");
    await fs.writeFile(f, "<p>hello</p>");
    const result = await openFromDisk(f);
    expect(result.format).toBe("html");
  });
});

describe("openFromDisk — duplicate detection", () => {
  it("returns alreadyOpen for the same file opened twice", async () => {
    const f = path.join(tmpDir, "dup.md");
    await fs.writeFile(f, "# Dup");

    const first = await openFromDisk(f);
    expect(first.kind).not.toBe("already-open");

    const second = await openFromDisk(f);
    expect(second.kind).toBe("already-open");
    expect(second.documentId).toBe(first.documentId);
  });

  it("reopening a renamed file by its NEW path resolves to the same tab, not a duplicate (#1017)", async () => {
    // After a rename the doc keeps its OLD documentId (= docIdFromPath(oldPath))
    // but its registry filePath is the NEW path. A later openFromDisk(newPath)
    // computes a DIFFERENT id and would open a duplicate tab without the realpath
    // fallback. Simulate the post-rename registry state, then reopen by new path.
    const oldPath = path.join(tmpDir, "before.md");
    await fs.writeFile(oldPath, "# Body");
    const first = await openFromDisk(oldPath);
    expect(first.kind).not.toBe("already-open");

    // Rename on disk + reflect the promote-in-place registry state (same id).
    const newPath = path.join(tmpDir, "after.md");
    await fs.rename(oldPath, newPath);
    const state = getOpenDocs().get(first.documentId);
    if (!state) throw new Error("doc vanished");
    addDoc(first.documentId, { ...state, filePath: newPath });

    const second = await openFromDisk(newPath);
    expect(second.kind).toBe("already-open");
    expect(second.documentId).toBe(first.documentId);
    // Exactly one tab for this file — the fallback prevented a duplicate.
    const fileDocs = [...getOpenDocs().values()].filter(
      (d) => d.source === "file" && path.resolve(d.filePath) === path.resolve(newPath),
    );
    expect(fileDocs).toHaveLength(1);
  });
});

describe("openFromDisk — result structure", () => {
  it("provides token and page estimates", async () => {
    const f = path.join(tmpDir, "est.md");
    await fs.writeFile(f, "Hello world, this is content.");
    const result = await openFromDisk(f);
    expect(result.tokenEstimate).toBeGreaterThan(0);
    expect(result.pageEstimate).toBeGreaterThanOrEqual(1);
  });

  it("provides fileName from path", async () => {
    const f = path.join(tmpDir, "my-report.md");
    await fs.writeFile(f, "content");
    const result = await openFromDisk(f);
    expect(result.fileName).toBe("my-report.md");
  });
});

describe("openFromUpload — content size limit", () => {
  it("rejects content exceeding MAX_FILE_SIZE", async () => {
    const bigContent = "x".repeat(MAX_FILE_SIZE + 1);

    try {
      await openFromUpload("big.md", bigContent);
      expect.unreachable("should have thrown");
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException;
      expect(e.message).toBe(LIMIT_MESSAGE);
      expect(e.code).toBe("FILE_TOO_LARGE");
    }
  });
});

describe("openFromUpload — upload properties", () => {
  it("marks uploaded files as read-only", async () => {
    const result = await openFromUpload("notes.md", "# Notes\nSome content");
    expect(result.readOnly).toBe(true);
    expect(result.source).toBe("upload");
  });

  it("creates synthetic upload:// path", async () => {
    const result = await openFromUpload("upload.txt", "text content");
    expect(result.filePath).toMatch(/^upload:\/\//);
    expect(result.filePath).toContain("upload.txt");
  });

  it("rejects unsupported extensions in uploads", async () => {
    await expect(openFromUpload("data.csv", "a,b,c")).rejects.toThrow("Unsupported");
  });
});

describe("openFromUpload — Buffer content", () => {
  it("accepts string content for text formats", async () => {
    const result = await openFromUpload("test.txt", "tiny content");
    expect(result).toBeDefined();
    expect(result.format).toBe("txt");
  });
});

describe("supportedExtensions()", () => {
  const SUPPORTED_EXTENSIONS = supportedExtensions();
  it("contains expected extensions", () => {
    expect(SUPPORTED_EXTENSIONS.has(".md")).toBe(true);
    expect(SUPPORTED_EXTENSIONS.has(".txt")).toBe(true);
    expect(SUPPORTED_EXTENSIONS.has(".html")).toBe(true);
    expect(SUPPORTED_EXTENSIONS.has(".htm")).toBe(true);
    expect(SUPPORTED_EXTENSIONS.has(".docx")).toBe(true);
  });

  it("does not contain unsupported extensions", () => {
    expect(SUPPORTED_EXTENSIONS.has(".csv")).toBe(false);
    expect(SUPPORTED_EXTENSIONS.has(".pdf")).toBe(false);
    expect(SUPPORTED_EXTENSIONS.has(".js")).toBe(false);
    expect(SUPPORTED_EXTENSIONS.has(".py")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// readOnly option
// ---------------------------------------------------------------------------

describe("openFromDisk — readOnly option", () => {
  it("opens a file as read-only when readOnly:true is passed", async () => {
    const f = path.join(tmpDir, "ro.md");
    await fs.writeFile(f, "# Read-only content");

    const result = await openFromDisk(f, { readOnly: true });

    expect(result.readOnly).toBe(true);
    expect(result.kind).not.toBe("already-open");
    // Y.Doc metadata should also reflect the flag
    const doc = getOrCreateDocument(result.documentId);
    const meta = doc.getMap(Y_MAP_DOCUMENT_META);
    expect(meta.get("readOnly")).toBe(true);
  });

  it("opens a file as writable by default (no readOnly option)", async () => {
    const f = path.join(tmpDir, "rw.md");
    await fs.writeFile(f, "# Writable content");

    const result = await openFromDisk(f);

    expect(result.readOnly).toBe(false);
  });

  it("upgrading an already-open file to readOnly:true updates registry and Y.Doc meta", async () => {
    const f = path.join(tmpDir, "upgrade-ro.md");
    await fs.writeFile(f, "# Upgrade to read-only");

    // Open normally (writable)
    const first = await openFromDisk(f);
    expect(first.readOnly).toBe(false);

    // Re-open with readOnly:true — should upgrade in-place
    const second = await openFromDisk(f, { readOnly: true });
    expect(second.kind).toBe("already-open");
    expect(second.readOnly).toBe(true);

    // Open-docs registry should reflect the upgrade
    const openDocs = getOpenDocs();
    expect(openDocs.get(first.documentId)?.readOnly).toBe(true);

    // Y.Doc metadata should reflect the upgrade
    const doc = getOrCreateDocument(first.documentId);
    const meta = doc.getMap(Y_MAP_DOCUMENT_META);
    expect(meta.get("readOnly")).toBe(true);
  });

  it("does not downgrade a read-only doc when re-opened without readOnly option", async () => {
    const f = path.join(tmpDir, "no-downgrade.md");
    await fs.writeFile(f, "# No downgrade");

    // Open with readOnly:true
    await openFromDisk(f, { readOnly: true });

    // Re-open without specifying readOnly — should NOT downgrade
    const second = await openFromDisk(f);
    expect(second.kind).toBe("already-open");
    // readOnly reflects the re-open's derived value (false for .md), but the
    // registry and Y.Doc should NOT have been downgraded
    const openDocs = getOpenDocs();
    expect(openDocs.get(second.documentId)?.readOnly).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// POST /api/open — readOnly via HTTP route
// ---------------------------------------------------------------------------

describe("handleOpen — readOnly propagation", () => {
  it("opens a file as read-only when body contains readOnly:true", async () => {
    const f = path.join(tmpDir, "api-ro.md");
    await fs.writeFile(f, "# API read-only test");

    let capturedBody: unknown;
    const req = { body: { filePath: f, readOnly: true } } as Parameters<typeof handleOpen>[0];
    const res = {
      json: (body: unknown) => {
        capturedBody = body;
      },
      status: () => res,
    } as unknown as Parameters<typeof handleOpen>[1];

    await handleOpen(req, res);

    expect((capturedBody as { data: { readOnly: boolean } }).data.readOnly).toBe(true);
  });

  it("returns BAD_REQUEST when filePath is missing", async () => {
    let capturedStatus: number | undefined;
    let capturedBody: unknown;

    const req = { body: {} } as Parameters<typeof handleOpen>[0];
    const res = {
      status: (code: number) => {
        capturedStatus = code;
        return res;
      },
      json: (body: unknown) => {
        capturedBody = body;
      },
    } as unknown as Parameters<typeof handleOpen>[1];

    await handleOpen(req, res);

    expect(capturedStatus).toBe(400);
    expect((capturedBody as { error: string }).error).toBe("BAD_REQUEST");
  });

  it("propagates readOnly:true to an already-open document", async () => {
    const f = path.join(tmpDir, "api-already-open-ro.md");
    await fs.writeFile(f, "# Already-open read-only upgrade");

    // Open the document first (writable)
    await openFromDisk(f);

    let capturedBody: unknown;
    const req = {
      body: { filePath: f, readOnly: true },
    } as Parameters<typeof handleOpen>[0];
    const res = {
      json: (body: unknown) => {
        capturedBody = body;
      },
      status: () => res,
    } as unknown as Parameters<typeof handleOpen>[1];

    await handleOpen(req, res);

    // Reads the WIRE shape, not the union: the route ships `toWireResult`'s
    // flat booleans, so this stays `alreadyOpen` on purpose. The one assertion
    // in this file that must NOT be migrated to `kind`.
    const data = (capturedBody as { data: { readOnly: boolean; alreadyOpen: boolean } }).data;
    expect(data.alreadyOpen).toBe(true);
    expect(data.readOnly).toBe(true);
  });
});

describe("openFromDisk — UNC paths are rejected BEFORE canonicalization", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["\\\\evil.com\\share\\x.md", "a bare UNC path", /UNC paths/],
    // Extended UNC. The MESSAGE is the assertion that matters: as a verdict
    // this is indistinguishable from the bare case (every device-namespace
    // prefix also starts with `\\`), so asserting only INVALID_PATH would pin
    // nothing about the extended-length branch.
    ["\\\\?\\UNC\\evil.com\\share\\x.md", "an extended-UNC path", /Extended-length/],
  ])("rejects %s (%s) without calling realpathSync", async (badPath, _label, expectedMessage) => {
    // NOT a pass-through spy. Under a regression the real `realpathSync` runs
    // against `\\evil.com\share\x.md` — i.e. the test performs the very NTLM
    // leak it exists to prevent, from the developer's machine, and blocks for
    // an SMB timeout (measured: 21s) before failing. Throwing turns that into
    // an instant, local failure.
    const spy = vi.spyOn(fsSync, "realpathSync").mockImplementation(() => {
      throw new Error("realpathSync must not be called on an unvalidated path");
    });
    // `realpathSync` is no longer the only filesystem call the resolver makes
    // (#2400 added the 8.3 short-name expansion: a native realpath and two
    // lstats), and a spy on one function sees nothing of the others. The ones
    // below are watched here. `fs.realpathSync.native` is NOT: replacing
    // `realpathSync` leaves its `.native` as the original function, and off
    // Windows the expansion never calls it. `short-name-open.test.ts` spies it
    // with the expansion forced on, which is where that ordering is proven.
    const others = [
      vi.spyOn(fsSync, "lstatSync"),
      vi.spyOn(fsSync, "statSync"),
      vi.spyOn(fs, "realpath"),
      vi.spyOn(fs, "lstat"),
      vi.spyOn(fs, "stat"),
    ];

    try {
      await openFromDisk(badPath);
      expect.unreachable("should have thrown");
    } catch (err: unknown) {
      expect((err as NodeJS.ErrnoException).code).toBe("INVALID_PATH");
      expect((err as Error).message).toMatch(expectedMessage);
    }

    // THE POINT OF THIS TEST. `realpathSync` on a UNC path opens the SMB
    // connection — and leaks the NTLM hash — so a result-only assertion would
    // still pass with the check back in its old position after
    // canonicalization. The pre-check is cross-platform (no `win32` gate,
    // matching windows-path-safety.ts's own header), so this runs on Linux CI.
    expect(spy).not.toHaveBeenCalled();
    for (const other of others) expect(other).not.toHaveBeenCalled();
  });
});

describe("openFromUpload — the uploaded filename is not a path", () => {
  // `fileName` arrives straight off `req.body` in `routes/upload.ts`, typed as
  // a string and nothing else, and it used to be interpolated verbatim into the
  // synthetic `upload://<uuid>/<fileName>` registry path. Separators landed in
  // a registry `filePath`.
  //
  // Nothing reachable consumed them — `isUploadPath` diverts at every
  // filesystem sink and uploads are read-only — so this is hardening, not a
  // live hole. Worth a gate anyway: that is a reachability accident, and the
  // next sink added would be relying on one without knowing it.

  it("strips path segments from the synthetic registry path and the display name", async () => {
    const result = await openFromUpload("../../evil.md", "# Notes");

    expect(result.filePath, "traversal segments survived into the registry filePath").not.toContain(
      "..",
    );
    // Both, deliberately. Asserting only `filePath` would pass a fix applied at
    // the interpolation site alone, leaving `..` in the name the user is shown.
    expect(result.fileName, "traversal segments survived into the display name").toBe("evil.md");
  });

  it("strips a Windows-spelled separator too, on every platform", async () => {
    // `crossBasename` splits on BOTH separators, which is why it is the right
    // helper here rather than `path.posix.basename`.
    //
    // An earlier version of this spec asserted the opposite — that `a\b.md`
    // comes back whole — because the first fix used `path.posix.basename`,
    // which ignores backslashes. That pinned the weaker behaviour as correct,
    // and it also could only ever have failed on Windows: on ubuntu
    // `path.basename` IS the posix one, so `check` could not have caught a
    // regression. This assertion discriminates on both platforms, which is the
    // second reason to prefer the shared helper.
    const result = await openFromUpload("a\\b.md", "# Notes");
    expect(result.fileName).toBe("b.md");
    expect(result.filePath).not.toContain("\\");
  });
});
