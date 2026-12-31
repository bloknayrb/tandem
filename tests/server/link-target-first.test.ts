/**
 * A link's target is read and screened before anything follows the link, so
 * each site below also asserts that the call which follows was not made.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type LinkStat,
  linkLeadsAway,
  screenedRealPath,
} from "../../src/server/file-io/screened-real-path.js";
import { SRC_FILES, stripComments } from "../helpers/src-tree.js";
import { NETWORK_PATHS } from "../helpers/unc-fixtures.js";

const { assertPathSafe } = vi.hoisted(() => ({ assertPathSafe: vi.fn() }));
vi.mock(import("../../src/server/integrations/apply.js"), async (importOriginal) => {
  const actual = await importOriginal();
  assertPathSafe.mockImplementation(actual.assertPathSafe);
  return { ...actual, assertPathSafe };
});

const { addDoc, removeDoc, setActiveDocId } = await import(
  "../../src/server/documents/registry-testing.js"
);
const { getOpenDocs, renameDocument, saveDocumentAsToDisk } = await import(
  "../../src/server/mcp/document-service.js"
);
const { registerAnnotationTools } = await import("../../src/server/mcp/annotations.js");
const { populateYDoc } = await import("../../src/server/mcp/document.js");
const { openFromDisk, resolveOpenPath } = await import("../../src/server/documents/open.js");
const { resolveSafeCwd, resolveSafeCwdAsync } = await import(
  "../../src/server/launcher/safe-cwd.js"
);
const { getOrCreateDocument } = await import("../../src/server/yjs/provider.js");
const { setupMcpServer } = await import("../helpers/mcp-harness.js");
const { ownershipTestDispatch } = await import("../helpers/ownership-caller.js");

const link = (): LinkStat => ({ isSymbolicLink: () => true, isFile: () => false });
const plain = (): LinkStat => ({ isSymbolicLink: () => false, isFile: () => true });
const failure = (code: string) => Object.assign(new Error(code), { code });

/** A Windows disk whose only links are these. */
const windows = (links: Record<string, string | Error>) => {
  const lstat = vi.fn((p: string) => (p in links ? link() : plain()));
  const readlink = vi.fn((p: string) => {
    const to = links[p];
    if (to instanceof Error) throw to;
    return to;
  });
  return { platform: "win32" as const, lstat, readlink };
};

describe("linkLeadsAway", () => {
  it.each(NETWORK_PATHS)("is true for a folder link to %s", (_label, target) => {
    const disk = windows({ "C:\\in": target });
    expect(linkLeadsAway("C:\\in\\a\\x.md", disk)).toBe(true);
    expect(disk.lstat.mock.calls).toEqual([["C:\\in"]]);
  });

  it.each([
    ["a target Windows hands back unread", { "C:\\in": "\\??\\GLOBALROOT\\Device\\Mup\\h\\s" }],
    ["a link that can't be read", { "C:\\in": failure("EPERM") }],
    ["a second link", { "C:\\in": "D:\\on", "D:\\on": "\\\\h\\s" }],
    ["a loop", { "C:\\in": "C:\\in" }],
    ["another drive's current folder", { "C:\\in": "D:docs" }],
    [
      "a target with a step back in it",
      { "C:\\in": "D:\\a\\..\\on", "D:\\a": "E:\\b", "D:\\on": "\\\\h\\s" },
    ],
  ])("is true for %s", (_label, links) => {
    expect(linkLeadsAway("C:\\in\\x.md", windows(links))).toBe(true);
  });

  // Windows and `realpathSync` drop `a\\..` from the text; it isn't a step up from where `a` leads.
  it("takes a step back in the path as Windows does", () => {
    const disk = windows({ "C:\\a": "D:\\x", "C:\\in": "\\\\h\\s" });
    expect(linkLeadsAway("C:\\a\\..\\in\\x.md", disk)).toBe(true);
    expect(disk.lstat.mock.calls).toEqual([["C:\\in"]]);
  });

  it("is true for a chain longer than it follows", () => {
    const links = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`C:\\l${i}`, i < 49 ? `C:\\l${i + 1}` : "\\\\h\\s"]),
    );
    expect(linkLeadsAway("C:\\l0\\x.md", windows(links))).toBe(true);
  });

  it.each([
    ["another drive", "D:\\docs"],
    ["an extended-length drive path", "\\\\?\\D:\\docs"],
    ["the same drive's root", "\\docs"],
    ["a folder beside it", "..\\docs"],
    ["a drive with no letter", "\\??\\Volume{1b3b1146-4076-11e1-84aa-806e6f6e6963}\\"],
    ["the same, extended", "\\\\?\\Volume{1b3b1146-4076-11e1-84aa-806e6f6e6963}\\"],
  ])("is false for a link to %s", (_label, target) => {
    expect(linkLeadsAway("C:\\in\\x.md", windows({ "C:\\in": target }))).toBe(false);
  });

  it("looks below a folder it can't inspect, and below a drive with no letter", () => {
    const below = { "C:\\in\\on": "\\\\h\\s" };
    const denied = windows(below);
    denied.lstat.mockImplementationOnce(() => {
      throw failure("EACCES");
    });
    expect(linkLeadsAway("C:\\in\\on\\x.md", denied)).toBe(true);
    const mounted = windows({ ...below, "C:\\in": "\\??\\Volume{1}\\" });
    expect(linkLeadsAway("C:\\in\\on\\x.md", mounted)).toBe(true);
  });

  it("is false for a path that isn't there", () => {
    const lstat = () => {
      throw failure("ENOENT");
    };
    expect(linkLeadsAway("C:\\no\\x.md", { platform: "win32", lstat })).toBe(false);
  });

  it("takes a doubled slash for one, off Windows", () => {
    const deps = {
      platform: "linux" as const,
      lstat: (p: string) => (p === "/in" ? link() : plain()),
      readlink: () => "//home/me",
    };
    expect(linkLeadsAway("/in/x.md", deps)).toBe(false);
    expect(screenedRealPath("/in/x.md", deps)).toBe("/home/me/x.md");
  });
});

// Making a symlink needs a privilege on Windows; the walk's own tests cover it there.
describe.skipIf(process.platform === "win32")("a path through a link to a share", () => {
  let base: string;
  /** Through a link whose target Windows reads as a share, and through an ordinary one. */
  let away: string;
  let near: string;

  beforeEach(async () => {
    base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "tandem-link-")));
    await fsp.mkdir(path.join(base, "real"));
    await fsp.writeFile(path.join(base, "real", "a.md"), "# A\n");
    away = path.join(base, "away");
    near = path.join(base, "near");
    await fsp.symlink("\\\\evil.example\\share", away);
    // The extra slash is an ordinary path here.
    await fsp.symlink(`/${path.join(base, "real")}`, near);
    assertPathSafe.mockClear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const id of [...getOpenDocs().keys()]) removeDoc(id);
    setActiveDocId(null);
    await fsp.rm(base, { recursive: true, force: true });
  });

  function track(filePath: string, source: "file" | "upload"): string {
    const id = `link-${path.basename(base)}`;
    populateYDoc(getOrCreateDocument(id), "Hello");
    addDoc(id, { id, filePath, format: "md", readOnly: false, source });
    setActiveDocId(id);
    return id;
  }

  it("is not opened, and the link not followed", async () => {
    const follows = vi.spyOn(fs, "realpathSync");
    await expect(openFromDisk(path.join(away, "a.md"))).rejects.toMatchObject({
      code: "INVALID_PATH",
    });
    expect(follows).not.toHaveBeenCalled();
    expect(resolveOpenPath(path.join(near, "a.md"))).toBe(path.join(base, "real", "a.md"));
    expect(follows).toHaveBeenCalled();
  });

  it("is not a place to save as", async () => {
    const id = track("upload://x/a.md", "upload");
    expect(await saveDocumentAsToDisk(id, path.join(away, "b.md"), "md")).toMatchObject({
      errorCode: "PATH_REJECTED",
    });
    expect(assertPathSafe).not.toHaveBeenCalled();
    await saveDocumentAsToDisk(id, path.join(near, "b.md"), "md");
    expect(assertPathSafe).toHaveBeenCalled();
  });

  it("is not a place to rename in", async () => {
    const id = track(path.join(away, "a.md"), "file");
    expect(await renameDocument(id, "b.md")).toMatchObject({ errorCode: "PATH_REJECTED" });
    expect(assertPathSafe).not.toHaveBeenCalled();
  });

  it("is not a place to export to", async () => {
    track(path.join(base, "real", "a.md"), "file");
    const follows = vi.spyOn(fsp, "realpath");
    const { client, close } = await setupMcpServer([registerAnnotationTools], {
      dispatch: ownershipTestDispatch,
    });
    const exportTo = async (dir: string) =>
      JSON.stringify(
        await client.callTool({
          name: "tandem_exportAnnotations",
          arguments: {
            outputPath: path.join(dir, "a.annotations.json"),
            format: "json",
            writeToDisk: true,
          },
        }),
      );
    try {
      expect(await exportTo(away)).toContain("INVALID_PATH");
      expect(follows).not.toHaveBeenCalled();
      expect(await exportTo(near)).toContain(path.join(base, "real", "a.annotations.json"));
      expect(follows).toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("is not a folder to start in", async () => {
    const follows = [vi.spyOn(fs, "realpathSync"), vi.spyOn(fs, "realpath")];
    expect(resolveSafeCwd(away)).toBeNull();
    expect(await resolveSafeCwdAsync(away)).toBeNull();
    for (const spy of follows) expect(spy).not.toHaveBeenCalled();
    expect(resolveSafeCwd(near)).toBe(path.join(base, "real"));
    expect(await resolveSafeCwdAsync(near)).toBe(path.join(base, "real"));
    for (const spy of follows) expect(spy).toHaveBeenCalled();
  });
});

// Only `realpath`: a new `stat` or `open` on a path a caller names is not seen here.
describe("every file on the server that resolves links", () => {
  /** How often each does, and why none of them needs a screen it lacks. */
  const KNOWN: Record<string, [calls: number, why: string]> = {
    "documents/editable-tier.ts": [2, "Tandem's own install and data folders"],
    "documents/open.ts": [1, "screened"],
    "file-io/short-names.ts": [1, "a path already resolved, or one its caller screened"],
    "integrations/node-binary.ts": [1, "the install roots Windows names"],
    "integrations/path-safety.ts": [
      2,
      "config files in the home folder; its document callers screen",
    ],
    "launcher/cwd-preview.ts": [1, "a folder already resolved"],
    "launcher/safe-cwd.ts": [6, "screened, but for the home folder itself"],
    "mcp/annotations.ts": [2, "screened, the parent folder with it"],
    "mcp/routes/replay-tutorial.ts": [1, "Tandem's own sample folder"],
    "mcp/server.ts": [1, "Tandem's own client folder"],
  };

  it("is known here, so a new call is looked at", () => {
    const root = "src/server/";
    const found: Record<string, number> = {};
    for (const [file, text] of SRC_FILES) {
      if (!file.startsWith(root)) continue;
      const calls = stripComments(text).match(/\brealpath(?:Sync|Js)?(?:\.native)?\(/g)?.length;
      if (calls) found[file.slice(root.length)] = calls;
    }
    expect(found).toEqual(
      Object.fromEntries(Object.entries(KNOWN).map(([file, [calls]]) => [file, calls])),
    );
  });
});
