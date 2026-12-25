import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AppDataFlavor,
  claimAppDataDir,
  MIGRATION_MARKER_FILE,
  OWNER_STAMP_FILE,
  refusalMessage,
} from "../../src/server/app-data-owner.js";
import { ATOMIC_TEMP_PREFIX } from "../../src/server/file-io/index.js";
import { TOKEN_FILE_NAME, TOKEN_TEMP_PREFIX } from "../../src/shared/constants.js";
import { modeOf } from "../helpers/file-mode.js";

/**
 * #1787 — the desktop sidecar and an npm `tandem` shared one app-data root.
 * Separation is the mechanism (the sidecar now exports `TANDEM_APP_DATA_DIR`);
 * these cover the ownership stamp that makes any residual sharing loud.
 *
 * Every case runs against `mkdtemp` directories, and **`env-paths` is mocked
 * for the whole file**. That is not tidiness: `env-paths` is how the module
 * finds the legacy npm root to migrate FROM, so an unmocked `flavor: "desktop"`
 * claim would `fs.cp` the operator's real app-data directory into a temp dir.
 * It also turned two cases into 15s timeouts under a full-suite run, which is
 * how it was caught.
 */

const legacy = vi.hoisted(() => ({ root: "" }));
vi.mock("env-paths", () => ({
  default: () => ({ data: legacy.root }),
}));

const created: string[] = [];

function tempDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tandem-${label}-`));
  created.push(dir);
  return dir;
}

/** Point the module's legacy-root derivation at `dir`. */
function withLegacyRoot(dir: string): void {
  legacy.root = dir;
}

function readStamp(dir: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(dir, OWNER_STAMP_FILE), "utf8"));
}

beforeEach(() => {
  // Default: an EMPTY legacy root, so a case that does not care about the
  // migration cannot accidentally reach a real one.
  withLegacyRoot(tempDir("legacy-empty"));
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of created.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("claimAppDataDir", () => {
  it("stamps an unowned directory and claims it", async () => {
    const dir = tempDir("claim");
    await expect(claimAppDataDir(dir, "1.2.3", "npm")).resolves.toBe("claimed");
    expect(readStamp(dir)).toEqual({ version: "1.2.3", flavor: "npm" });
  });

  it("creates the directory when it does not exist yet", async () => {
    const parent = tempDir("mkdir");
    const dir = path.join(parent, "nested", "app-data");
    await expect(claimAppDataDir(dir, "1.0.0", "desktop")).resolves.toBe("claimed");
    expect(readStamp(dir)).toEqual({ version: "1.0.0", flavor: "desktop" });
  });

  // Kills a rule that refuses on any version difference, which would brick
  // every upgrade.
  it("overwrites the stamp for the same flavor at a different version", async () => {
    const dir = tempDir("upgrade");
    await claimAppDataDir(dir, "1.0.0", "npm");
    await expect(claimAppDataDir(dir, "2.0.0", "npm")).resolves.toBe("claimed");
    expect(readStamp(dir)).toEqual({ version: "2.0.0", flavor: "npm" });
  });

  // The refusal is on FLAVOR, not version ordering: an older build cannot read
  // the stamp at all, so a version-ordered rule protects nothing separation has
  // not already made impossible.
  it("refuses a directory the other flavor owns, returning the owner", async () => {
    const dir = tempDir("mixed");
    await claimAppDataDir(dir, "1.0.0", "desktop");
    const result = await claimAppDataDir(dir, "1.0.0", "npm");
    expect(result).toEqual({ refused: { version: "1.0.0", flavor: "desktop" } });
    // The result is what index.ts turns into `process.exit(1)` — this module
    // never exits on its own.
    expect(readStamp(dir)).toEqual({ version: "1.0.0", flavor: "desktop" });
  });

  // Kills a throw that would make a truncated write unrecoverable.
  it.each([
    ["non-JSON", "not json at all"],
    ["a JSON array", "[]"],
    ["a missing flavor", '{"version":"1.0.0"}'],
    ["an unknown flavor", '{"version":"1.0.0","flavor":"snap"}'],
  ])("treats %s as unowned and overwrites it", async (_label, contents) => {
    const dir = tempDir("corrupt");
    fs.writeFileSync(path.join(dir, OWNER_STAMP_FILE), contents, "utf8");
    await expect(claimAppDataDir(dir, "3.0.0", "npm")).resolves.toBe("claimed");
    expect(readStamp(dir)).toEqual({ version: "3.0.0", flavor: "npm" });
  });
});

describe("claimAppDataDir — one-time legacy migration", () => {
  it("copies the legacy tree once, leaves it intact, and does not re-copy", async () => {
    const source = tempDir("legacy");
    const target = tempDir("desktop");
    withLegacyRoot(source);
    fs.mkdirSync(path.join(source, "sessions"), { recursive: true });
    fs.mkdirSync(path.join(source, "annotations"), { recursive: true });
    fs.writeFileSync(path.join(source, "sessions", "a.json"), "{}", "utf8");
    fs.writeFileSync(path.join(source, "annotations", "b.json"), "{}", "utf8");

    await expect(claimAppDataDir(target, "1.0.0", "desktop")).resolves.toBe("claimed");

    expect(fs.existsSync(path.join(target, "sessions", "a.json"))).toBe(true);
    expect(fs.existsSync(path.join(target, "annotations", "b.json"))).toBe(true);
    expect(fs.existsSync(path.join(source, "sessions", "a.json"))).toBe(true);
    expect(readStamp(target)).toEqual({ version: "1.0.0", flavor: "desktop" });

    // A second claim finds a stamp, so the migration must not run again — a
    // file deleted from the target in between stays deleted.
    fs.rmSync(path.join(target, "sessions", "a.json"));
    await expect(claimAppDataDir(target, "1.0.0", "desktop")).resolves.toBe("claimed");
    expect(fs.existsSync(path.join(target, "sessions", "a.json"))).toBe(false);
  });

  // Kills a migration that fires for the npm install too, which would copy the
  // desktop's state sideways.
  it("does not migrate for the npm flavor", async () => {
    const source = tempDir("legacy-npm");
    const target = tempDir("npm-target");
    withLegacyRoot(source);
    fs.mkdirSync(path.join(source, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(source, "sessions", "a.json"), "{}", "utf8");

    await expect(claimAppDataDir(target, "1.0.0", "npm")).resolves.toBe("claimed");
    expect(fs.existsSync(path.join(target, "sessions"))).toBe(false);
  });

  /**
   * The exclusion filter, one assertion per excluded item, plus the
   * interrupted-copy recovery.
   *
   * The two worst outcomes of an unfiltered `fs.cp` are a copied live
   * `store.lock` (the migrated directory is read-only for annotations forever)
   * and a copied `owner.json` (the app is permanently unstartable, with the
   * refusal pointing at an env var rather than at a file to delete).
   */
  it("excludes the stamp, the store lock, atomic temps and the auth token", async () => {
    const source = tempDir("legacy-filter");
    const target = tempDir("desktop-filter");
    withLegacyRoot(source);
    fs.mkdirSync(path.join(source, "sessions"), { recursive: true });
    fs.mkdirSync(path.join(source, "annotations"), { recursive: true });
    fs.mkdirSync(path.join(source, "doc-backups"), { recursive: true });
    fs.writeFileSync(path.join(source, OWNER_STAMP_FILE), '{"version":"0.1.0","flavor":"npm"}');
    fs.writeFileSync(path.join(source, "annotations", "store.lock"), '{"pid":1}');
    // The real shape production writes — a PREFIX, never a `*.tmp` fixture,
    // which nothing produces and which would therefore pass a no-op filter.
    const temp = `${ATOMIC_TEMP_PREFIX}1700000000-abc`;
    fs.writeFileSync(path.join(source, "sessions", temp), "partial");
    fs.writeFileSync(path.join(source, TOKEN_FILE_NAME), "s3cret");
    fs.writeFileSync(path.join(source, `${TOKEN_FILE_NAME}.stand-in`), "s3cret2");
    fs.writeFileSync(path.join(source, "sessions", "a.json"), "{}");
    fs.writeFileSync(path.join(source, "doc-backups", "y.md"), "# y");

    await expect(claimAppDataDir(target, "1.0.0", "desktop")).resolves.toBe("claimed");

    expect(fs.existsSync(path.join(target, "annotations", "store.lock"))).toBe(false);
    expect(fs.existsSync(path.join(target, "sessions", temp))).toBe(false);
    expect(fs.readdirSync(target).filter((f) => f.startsWith(TOKEN_FILE_NAME))).toEqual([]);
    expect(fs.existsSync(path.join(target, "sessions", "a.json"))).toBe(true);
    expect(fs.existsSync(path.join(target, "doc-backups", "y.md"))).toBe(true);
    // The legacy stamp said `npm`; ours must be the one on disk.
    expect(readStamp(target)).toEqual({ version: "1.0.0", flavor: "desktop" });

    // An interruption AFTER the copy and BEFORE the stamp must re-claim, not
    // refuse. This is only true because `owner.json` is the one file never
    // copied — `fs.cp` gives no ordering guarantee.
    fs.rmSync(path.join(target, OWNER_STAMP_FILE));
    await expect(claimAppDataDir(target, "1.0.0", "desktop")).resolves.toBe("claimed");
    expect(readStamp(target)).toEqual({ version: "1.0.0", flavor: "desktop" });
  });
});

/**
 * #1787 review — the migration is gated on its OWN completion marker, not on
 * the stamp.
 *
 * The desktop refusal message tells the user to delete `owner.json`. While the
 * migration was stamp-gated, following that advice silently re-ran `fs.cp` over
 * the whole legacy npm tree: `force: false` protects only files that still
 * EXIST, so sessions, annotation envelopes and doc backups the user had since
 * deleted came back. The same path was reachable with no user action at all,
 * because a truncated stamp reads as "unowned" — which is also why the stamp is
 * now written through `atomicWrite`.
 */
describe("claimAppDataDir — migration completion marker", () => {
  async function migrateOnce(): Promise<{ source: string; target: string }> {
    const source = tempDir("legacy-marker");
    const target = tempDir("desktop-marker");
    withLegacyRoot(source);
    fs.mkdirSync(path.join(source, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(source, "sessions", "a.json"), "{}", "utf8");
    await expect(claimAppDataDir(target, "1.0.0", "desktop")).resolves.toBe("claimed");
    expect(fs.existsSync(path.join(target, "sessions", "a.json"))).toBe(true);
    return { source, target };
  }

  it("records the completed migration in its own file", async () => {
    const { target } = await migrateOnce();
    expect(fs.existsSync(path.join(target, MIGRATION_MARKER_FILE))).toBe(true);
  });

  it("still imports an npm install that comes after the desktop shell's own token files (#2570)", async () => {
    const source = tempDir("legacy-shell-only");
    const target = tempDir("desktop-shell-only");
    withLegacyRoot(source);
    fs.writeFileSync(path.join(source, `${TOKEN_FILE_NAME}.in-keychain`), "");
    fs.writeFileSync(path.join(source, `${TOKEN_TEMP_PREFIX}0a1b2c3d`), "s3cret");
    await claimAppDataDir(target, "1.0.0", "desktop");
    expect(fs.existsSync(path.join(target, MIGRATION_MARKER_FILE))).toBe(false);
    expect(fs.readdirSync(target)).toEqual([OWNER_STAMP_FILE]);

    fs.mkdirSync(path.join(source, "sessions"));
    fs.writeFileSync(path.join(source, "sessions", "a.json"), "{}");
    // A document's backup may start with the same words, and is not a token.
    fs.mkdirSync(path.join(source, "doc-backups"));
    fs.writeFileSync(path.join(source, "doc-backups", `${TOKEN_FILE_NAME}.notes-1.md`), "# n");
    await claimAppDataDir(target, "1.0.0", "desktop");
    expect(fs.existsSync(path.join(target, "sessions", "a.json"))).toBe(true);
    expect(fs.existsSync(path.join(target, "doc-backups", `${TOKEN_FILE_NAME}.notes-1.md`))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(target, MIGRATION_MARKER_FILE))).toBe(true);
  });

  it("spells the token files as the desktop shell does", () => {
    const rust = fs.readFileSync("src-tauri/src/token_store.rs", "utf8");
    for (const name of [
      TOKEN_FILE_NAME,
      `${TOKEN_FILE_NAME}.stand-in`,
      `${TOKEN_FILE_NAME}.in-keychain`,
      TOKEN_TEMP_PREFIX,
    ]) {
      expect(rust).toContain(`"${name}"`);
    }
  });

  // The headline regression: the product's own printed remedy must not
  // resurrect deleted state.
  it("does not re-import the legacy tree after the stamp is deleted", async () => {
    const { target } = await migrateOnce();
    fs.rmSync(path.join(target, "sessions", "a.json"));
    fs.rmSync(path.join(target, OWNER_STAMP_FILE));

    await expect(claimAppDataDir(target, "1.0.0", "desktop")).resolves.toBe("claimed");

    expect(fs.existsSync(path.join(target, "sessions", "a.json"))).toBe(false);
    expect(readStamp(target)).toEqual({ version: "1.0.0", flavor: "desktop" });
  });

  // `readStamp` reports a malformed stamp as "unowned" too, so a stamp-gated
  // migration re-ran on a crash mid-write with nobody having touched anything.
  it("does not re-import the legacy tree behind a truncated stamp", async () => {
    const { target } = await migrateOnce();
    fs.rmSync(path.join(target, "sessions", "a.json"));
    fs.writeFileSync(path.join(target, OWNER_STAMP_FILE), '{"version":"1.0.0","fla', "utf8");

    await expect(claimAppDataDir(target, "1.0.0", "desktop")).resolves.toBe("claimed");
    expect(fs.existsSync(path.join(target, "sessions", "a.json"))).toBe(false);
  });

  // The marker is the completion record, so a legacy copy of one must not be
  // able to precede an interrupted `fs.cp` (which gives no ordering guarantee)
  // and make a half-migrated directory read as finished.
  it("never copies a legacy marker in", async () => {
    const source = tempDir("legacy-marker-src");
    const target = tempDir("desktop-marker-src");
    withLegacyRoot(source);
    fs.writeFileSync(path.join(source, MIGRATION_MARKER_FILE), "{}", "utf8");
    fs.writeFileSync(path.join(source, "keep.json"), "{}", "utf8");

    await expect(claimAppDataDir(target, "1.0.0", "desktop")).resolves.toBe("claimed");
    expect(fs.existsSync(path.join(target, "keep.json"))).toBe(true);
    // Present, but written by US after the copy — never the legacy one.
    expect(fs.readFileSync(path.join(target, MIGRATION_MARKER_FILE), "utf8")).not.toBe("{}");
  });

  /**
   * The stamp goes down through `atomicWrite` — temp sibling, then rename — so
   * a crash mid-write cannot leave a truncated `owner.json` that hands the
   * directory to the other flavor.
   *
   * Asserted on the rename because that IS the guarantee: no state where the
   * final path holds a partial file.
   */
  it("writes the stamp atomically rather than in place", async () => {
    const dir = tempDir("stamp-atomic");
    const rename = vi.spyOn(fs.promises, "rename");
    await expect(claimAppDataDir(dir, "1.0.0", "npm")).resolves.toBe("claimed");

    const stamp = path.join(dir, OWNER_STAMP_FILE);
    const call = rename.mock.calls.find(([, to]) => to === stamp);
    expect(call, "the stamp must arrive by rename, not by a direct write").toBeDefined();
    expect(path.basename(String(call?.[0]))).toMatch(
      new RegExp(`^${ATOMIC_TEMP_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
    );
    expect(readStamp(dir)).toEqual({ version: "1.0.0", flavor: "npm" });
  });
});

describe("claimAppDataDir — failure contract", () => {
  /**
   * It is called where `main().catch(...) => process.exit(1)` turns any throw
   * into a startup abort — for the desktop, `wait_for_health` failing through
   * `MAX_RESTARTS` into the "Retry Server Start" dialog, i.e. an app that never
   * starts with no in-product recovery.
   */
  /**
   * **Review round 2 changed this contract deliberately, so read the assertion
   * as the fix rather than as a relaxation.** It used to require that a failed
   * migration write NO stamp. That coupling is what made a single unreadable
   * legacy entry disable #1787 outright: the copy failed, the stamp was skipped,
   * and the next launch hit the same entry and failed identically — so the
   * directory stayed unowned forever and the two installs went on sharing it
   * unguarded, which is the whole condition this module exists to end.
   *
   * Directory separation is the mechanism; importing the old tree is a
   * convenience on top of it. The stamp is therefore written even when the copy
   * fails, and the MARKER is what still withholds "migration finished".
   */
  it("stamps the directory even when the migration fails, and leaves no marker", async () => {
    const source = tempDir("legacy-throw");
    const target = tempDir("desktop-throw");
    withLegacyRoot(source);
    fs.mkdirSync(path.join(source, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(source, "sessions", "a.json"), "{}", "utf8");

    const readdir = vi.spyOn(fs.promises, "readdir").mockRejectedValue(new Error("EBUSY"));
    await expect(claimAppDataDir(target, "1.0.0", "desktop")).resolves.toBe("claimed");
    // The guard ARMS — this is the row that matters.
    expect(readStamp(target)).toEqual({ version: "1.0.0", flavor: "desktop" });
    // ...but the copy is not recorded as done, so it retries.
    expect(fs.existsSync(path.join(target, MIGRATION_MARKER_FILE))).toBe(false);

    readdir.mockRestore();
    await expect(claimAppDataDir(target, "1.0.0", "desktop")).resolves.toBe("claimed");
    expect(fs.existsSync(path.join(target, "sessions", "a.json"))).toBe(true);
    expect(fs.existsSync(path.join(target, MIGRATION_MARKER_FILE))).toBe(true);
  });

  /**
   * The other half of the decoupling, and the one that needs a THROW rather
   * than a collected failure to reach it: `copyTreeCollectingFailures` absorbs
   * per-entry errors itself, so the only way out of `migrateLegacyTree` by
   * exception is the marker write. Without its own catch that exception would
   * skip the stamp — the same disarm, arriving by a different door.
   */
  it("stamps the directory even when the migration throws outright", async () => {
    const source = tempDir("legacy-marker-throw");
    const target = tempDir("desktop-marker-throw");
    withLegacyRoot(source);
    fs.writeFileSync(path.join(source, "a.json"), "{}", "utf8");

    // Keyed on the rename TARGET, not on `writeFile`: `atomicWrite` writes to a
    // randomly-named temp sibling that does not carry the basename, so a
    // writeFile mock matching the marker name never fires and the marker lands
    // anyway — which is how this row first passed while proving nothing.
    const realRename = fs.promises.rename.bind(fs.promises);
    const rename = vi
      .spyOn(fs.promises, "rename")
      .mockImplementation(async (from, to: Parameters<typeof realRename>[1]) => {
        if (String(to).includes(MIGRATION_MARKER_FILE)) throw new Error("ENOSPC");
        return realRename(from, to);
      });

    await expect(claimAppDataDir(target, "1.0.0", "desktop")).resolves.toBe("claimed");
    rename.mockRestore();

    expect(readStamp(target)).toEqual({ version: "1.0.0", flavor: "desktop" });
    expect(fs.existsSync(path.join(target, MIGRATION_MARKER_FILE))).toBe(false);
    // The tree itself still arrived; only the completion record did not.
    expect(fs.existsSync(path.join(target, "a.json"))).toBe(true);
  });

  /**
   * **The finding this file is really about (review round 2).** The copy was one
   * `fs.cp({recursive: true})`, which is all-or-nothing: one permission-denied
   * file, stale Windows lock or dangling symlink anywhere in the tree rejected
   * the entire call. Everything else in the legacy directory then never migrated
   * — not on that launch, and not on any later one, because the retry met the
   * same entry.
   */
  it("a single unreadable entry does not stop the rest of the tree migrating", async () => {
    const source = tempDir("legacy-partial");
    const target = tempDir("desktop-partial");
    withLegacyRoot(source);
    fs.mkdirSync(path.join(source, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(source, "sessions", "good.json"), '{"ok":true}', "utf8");
    fs.writeFileSync(path.join(source, "bad.bin"), "x", "utf8");
    fs.writeFileSync(path.join(source, "also-good.json"), "{}", "utf8");

    const realCopy = fs.promises.copyFile.bind(fs.promises);
    const copyFile = vi
      .spyOn(fs.promises, "copyFile")
      .mockImplementation(async (from: Parameters<typeof realCopy>[0], to, mode?) => {
        if (String(from).endsWith("bad.bin")) throw new Error("EACCES");
        return realCopy(from, to, mode);
      });

    await expect(claimAppDataDir(target, "1.0.0", "desktop")).resolves.toBe("claimed");
    copyFile.mockRestore();

    // Everything except the one bad entry arrived...
    expect(fs.existsSync(path.join(target, "sessions", "good.json"))).toBe(true);
    expect(fs.existsSync(path.join(target, "also-good.json"))).toBe(true);
    expect(fs.existsSync(path.join(target, "bad.bin"))).toBe(false);
    // ...the guard armed anyway...
    expect(readStamp(target)).toEqual({ version: "1.0.0", flavor: "desktop" });
    // ...and the incomplete copy is not recorded as finished.
    expect(fs.existsSync(path.join(target, MIGRATION_MARKER_FILE))).toBe(false);
  });

  /**
   * **Review round 2.** `fs.cp` writes each file in place, so a kill mid-copy
   * leaves a TRUNCATED file at the destination — and the retry's "an existing
   * target wins" rule is an EXISTENCE check, so it skipped that file forever.
   * The user kept a silently half-written session file or annotation envelope.
   * Temp-then-rename means the target appears only once whole.
   */
  it("an interrupted copy leaves no truncated target for the retry to skip", async () => {
    const source = tempDir("legacy-trunc");
    const target = tempDir("desktop-trunc");
    withLegacyRoot(source);
    const body = "COMPLETE-CONTENTS";
    fs.writeFileSync(path.join(source, "big.json"), body, "utf8");

    // Die after the bytes are written but before the rename publishes them.
    const rename = vi.spyOn(fs.promises, "rename").mockRejectedValueOnce(new Error("EIO"));
    await expect(claimAppDataDir(target, "1.0.0", "desktop")).resolves.toBe("claimed");
    rename.mockRestore();

    // Nothing half-written is visible under the real name, and no temp is left
    // behind either (#1850's class).
    expect(fs.existsSync(path.join(target, "big.json"))).toBe(false);
    expect(fs.readdirSync(target).some((f) => f.startsWith(ATOMIC_TEMP_PREFIX))).toBe(false);

    // So the retry actually copies it, whole.
    await expect(claimAppDataDir(target, "1.0.0", "desktop")).resolves.toBe("claimed");
    expect(fs.readFileSync(path.join(target, "big.json"), "utf8")).toBe(body);
  });

  it("never throws when the stamp write fails", async () => {
    const dir = tempDir("stamp-throw");
    const write = vi.spyOn(fs.promises, "writeFile").mockRejectedValue(new Error("EACCES"));
    await expect(claimAppDataDir(dir, "1.0.0", "npm")).resolves.toBe("claimed");
    write.mockRestore();
    expect(fs.existsSync(path.join(dir, OWNER_STAMP_FILE))).toBe(false);
  });
});

/**
 * #2266 — the migration COPIES the legacy npm tree and leaves it behind, so its
 * document-bearing stores would otherwise sit at the npm install's umask
 * default with nothing ever booting against that directory again.
 */
describe.skipIf(process.platform === "win32")(
  "claimAppDataDir — the legacy copy's stores are made owner-only (#2266)",
  () => {
    it("tightens the legacy sessions/, annotations/ and doc-backups/ dirs to 0700", async () => {
      const source = tempDir("legacy-modes");
      const target = tempDir("desktop-modes");
      withLegacyRoot(source);
      for (const store of ["sessions", "annotations", "doc-backups"]) {
        fs.mkdirSync(path.join(source, store), { mode: 0o755 });
        fs.chmodSync(path.join(source, store), 0o755);
        fs.writeFileSync(path.join(source, store, "x.json"), "{}", "utf8");
      }

      await expect(claimAppDataDir(target, "1.0.0", "desktop")).resolves.toBe("claimed");

      expect(modeOf(path.join(source, "sessions"))).toBe(0o700);
      expect(modeOf(path.join(source, "annotations"))).toBe(0o700);
      expect(modeOf(path.join(source, "doc-backups"))).toBe(0o700);
      // The copy itself still arrived.
      expect(fs.existsSync(path.join(target, "sessions", "x.json"))).toBe(true);
    });

    it("never creates a legacy store dir that is not there", async () => {
      const source = tempDir("legacy-no-stores");
      const target = tempDir("desktop-no-stores");
      withLegacyRoot(source);
      fs.writeFileSync(path.join(source, "integrations.json"), "{}", "utf8");

      await expect(claimAppDataDir(target, "1.0.0", "desktop")).resolves.toBe("claimed");

      expect(fs.existsSync(path.join(source, "sessions"))).toBe(false);
      expect(fs.existsSync(path.join(source, "annotations"))).toBe(false);
    });

    it("leaves the legacy tree alone for the npm flavor", async () => {
      const source = tempDir("legacy-npm-modes");
      const target = tempDir("npm-modes");
      withLegacyRoot(source);
      fs.mkdirSync(path.join(source, "sessions"), { mode: 0o755 });
      fs.chmodSync(path.join(source, "sessions"), 0o755);

      await expect(claimAppDataDir(target, "1.0.0", "npm")).resolves.toBe("claimed");

      expect(modeOf(path.join(source, "sessions"))).toBe(0o755);
    });
  },
);

describe("refusalMessage", () => {
  const owner = { version: "1.0.0", flavor: "desktop" as AppDataFlavor };

  it("offers TANDEM_APP_DATA_DIR to the npm install", () => {
    const message = refusalMessage("/tmp/x", owner, "npm", {});
    expect(message).toContain("TANDEM_APP_DATA_DIR");
    expect(message).toContain("desktop install");
  });

  /**
   * #1787 review — "Set TANDEM_APP_DATA_DIR" reads as a no-op when the variable
   * is already set, invisibly, by an ancestor process. `supervisor.ts`'s
   * `childEnv` strips it for the auto-launched session, but a hand-exported one
   * still arrives, so the message states the value it is actually running with.
   */
  it("names the current TANDEM_APP_DATA_DIR when one is already set", () => {
    const message = refusalMessage("/tmp/x", owner, "npm", {
      TANDEM_APP_DATA_DIR: "/desktop/root",
    });
    expect(message).toContain("/desktop/root");
    expect(message).toContain("inherited");
  });

  // The env-var remedy is inert on the desktop arm: the sidecar sets that
  // variable explicitly on the child, and an explicit `.env()` overrides an
  // inherited value.
  it("points the desktop at the stamp file instead of the env var", () => {
    // Explicit `{}` rather than the default `process.env`: since review round 2
    // the desktop arm DOES name the variable when it is what pointed us here,
    // so an ambient one on the developer's machine would decide this row.
    const message = refusalMessage("/tmp/x", { version: "2.0.0", flavor: "npm" }, "desktop", {});
    expect(message).not.toContain("TANDEM_APP_DATA_DIR");
    expect(message).toContain(OWNER_STAMP_FILE);
  });

  /**
   * **Review round 2.** The desktop arm used to open with "Quit the npm
   * `tandem` and relaunch". The stamp is a durable FILE, not a lock — quitting
   * the other install changes nothing on disk, so the first thing the product
   * told the user to do could not possibly work, and they arrived back at the
   * identical refusal. A remedy that cannot act is worse than no remedy: it
   * spends the user's trust before the one that works.
   */
  it("does not offer quitting the npm install, which cannot clear a durable stamp", () => {
    const message = refusalMessage("/tmp/x", { version: "2.0.0", flavor: "npm" }, "desktop", {});
    expect(message.toLowerCase()).not.toContain("quit");
  });

  /**
   * The desktop only reaches this arm because something aimed it at the npm
   * directory; separation gives it its own. When that something is a visible
   * `TANDEM_APP_DATA_DIR`, naming it is the remedy that acts.
   */
  it("names TANDEM_APP_DATA_DIR to the desktop when that is what pointed it here", () => {
    const message = refusalMessage("/tmp/x", { version: "2.0.0", flavor: "npm" }, "desktop", {
      TANDEM_APP_DATA_DIR: "/tmp/x",
    });
    expect(message).toContain("TANDEM_APP_DATA_DIR");
    expect(message).toContain(OWNER_STAMP_FILE);
  });
});
