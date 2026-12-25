/**
 * #1796 — real-`icacls` proof that `/api/convert` (a .pmd's Save As) reports a
 * permission failure on the output directory, which is the source's own folder, as `PERMISSION_DENIED`, from
 * whichever syscall trips on it.
 *
 * Why this has to be a Windows spec, and a real-ACL one:
 *
 * `findAvailablePath`'s `fs.access` probe and `atomicWrite`'s write are two
 * mouths of ONE funnel — no write permission on the output directory — and
 * which of them fails first is a function of the ACL's SHAPE, not of the
 * cause. Measured on Windows 11 (26200), unprivileged:
 *
 *   /deny (WD,AD)  → `fs.stat` OK, `fs.access` ENOENT, and `atomicWrite`'s
 *                    writeFile fails EPERM.
 *
 * That is the ORDINARY read-but-not-write directory. Unclassified it surfaced
 * over `/api` as a 423 whose body `sendApiError` overrides with "File is locked
 * by another program." — so the user closes the other program, retries, and
 * fails forever.
 *
 * POSIX cannot stand in for it. It reports `EACCES` where Windows
 * reports `EPERM`, so the `EPERM` arm in `convert.ts` is reachable on Windows
 * ONLY — it is not a defensive extra alongside `EACCES`, it is the whole of the
 * Windows path, and a future reader who deletes it as dead code breaks
 * permission reporting on the one platform ubuntu `check` cannot see.
 *
 * Registered in `scripts/ci/windows-acl-proof.mjs` and run by the
 * `windows-acl-proof` CI job: a Windows-gated describe that no Windows job runs
 * is green forever and reads exactly like a pass (#1529). That runner requires
 * this suite to report >=1 passed, 0 skipped, 0 failed — hence `describe.runIf`
 * rather than per-`it` gating, and hence the preconditions below THROW rather
 * than skip when the host's ACL semantics differ.
 *
 * Unlike its two siblings this spec stays under the global acl-win mock
 * (tests/setup/acl-win-mock.ts, #2390; `realAcl: false` in the runner's list):
 * the proof is the directly spawned `icacls /deny` and the errno mapping.
 * Convert snapshots a path it has just found free, so the doc-backup root
 * repair (acl-win's only route in) normally returns before running, and is
 * irrelevant to that mapping.
 */

import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addDoc, removeDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import { convertToMarkdown } from "../../src/server/mcp/convert.js";
import { populateYDoc } from "../../src/server/mcp/document.js";
import { getOpenDocs } from "../../src/server/mcp/document-service.js";
import { systemBin } from "../../src/server/platform.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { pmdText } from "../helpers/pmd-fixture.js";

const WIN = process.platform === "win32";
const execFileAsync = promisify(execFile);

/** Current user's SID — the principal the deny ACE is written for. */
async function currentUserSid(): Promise<string> {
  const { stdout } = await execFileAsync(systemBin("whoami.exe"), ["/user", "/fo", "csv", "/nh"]);
  return stdout.split(",")[1].replace(/"/g, "").trim();
}

async function icacls(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(systemBin("icacls.exe"), args);
  return stdout;
}

describe.runIf(WIN)("convert output permissions — Windows ACL proof (#1796)", () => {
  let counter = 0;
  /** [directory, sid] pairs whose deny ACE must come off before cleanup. */
  const denied: Array<[string, string]> = [];
  const roots: string[] = [];

  beforeEach(() => {
    for (const id of [...getOpenDocs().keys()]) removeDoc(id);
    setActiveDocId(null);
    counter += 1;
  });

  afterEach(async () => {
    // An unremoved deny ACE defeats `fs.rm` just as it defeated the write.
    for (const [dir, sid] of denied.splice(0)) {
      await icacls([dir, "/remove:d", `*${sid}`]).catch(() => {});
    }
    for (const root of roots.splice(0)) {
      await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });

  /**
   * An open .pmd whose own folder denies "create files" / "create folders" to
   * the current user while leaving traversal and read intact.
   */
  async function openPmdInDeniedDir(): Promise<{ id: string; dir: string }> {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "tandem-convert-acl-"));
    roots.push(root);
    const dir = path.join(root, "docs");
    await fsp.mkdir(dir);
    const id = `convert-acl-doc-${counter}`;
    const filePath = path.join(dir, `${id}.pmd`);
    await fsp.writeFile(filePath, pmdText("Hello world"));
    populateYDoc(getOrCreateDocument(id), "Hello world");
    addDoc(id, { id, filePath, format: "pmd", readOnly: false, source: "file" });
    setActiveDocId(id);
    const sid = await currentUserSid();
    await icacls([dir, "/deny", `*${sid}:(WD,AD)`]);
    denied.push([dir, sid]);
    return { id, dir };
  }

  /**
   * THROWS rather than skips, deliberately. A host where the deny ACE did not
   * bite has not shown the product is fine — it has shown this test is void,
   * and silently passing on a void fixture is the #1529 defect the
   * `windows-acl-proof` job exists to close. The DACL goes in the message
   * because the cause is always a host difference in how `icacls` computed it.
   */
  async function assertDenyTook(outDir: string, failingCall: () => Promise<unknown>) {
    try {
      await failingCall();
    } catch {
      return; // Denied, as intended.
    }
    const dump = await icacls([outDir]).catch((err) => `<icacls failed: ${String(err)}>`);
    throw new Error(
      `#1796 fixture precondition failed: the deny ACE on ${outDir} did not bite, so nothing ` +
        `this spec asserts about permission classification would mean anything.\n` +
        `DACL:\n${dump}`,
    );
  }

  it("deny (WD,AD): stat succeeds and the WRITE fails as PERMISSION_DENIED", async () => {
    const { id, dir } = await openPmdInDeniedDir();
    // Every check before the write passes cleanly, so only the write path's
    // catch can classify this.
    await expect(fsp.stat(dir).then((s) => s.isDirectory())).resolves.toBe(true);
    await assertDenyTook(dir, () => fsp.writeFile(path.join(dir, "probe.tmp"), "x"));

    await expect(convertToMarkdown(id)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      message: expect.stringContaining(dir),
    });
    // Nothing was written, and the errno was Windows' own.
    await expect(fsp.writeFile(path.join(dir, "probe.tmp"), "x")).rejects.toMatchObject({
      code: "EPERM",
    });
  });
});
