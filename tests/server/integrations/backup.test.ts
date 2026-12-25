import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  backupDir,
  backupFilename,
  commitReservedBackup,
  discardReservedBackup,
  listBackups,
  MAX_BACKUPS,
  pruneOldBackups,
  reserveBackup,
  SWEEP_BACKUP_PREFIX,
  shouldBackup,
  sweepBackupsOnStartup,
  withTransientRenameRetry,
  writeBackup,
} from "../../../src/server/integrations/backup.js";

const POSIX_ONLY = process.platform !== "win32";

/**
 * Pins `randomUUID` so a test can predict the name `writeBackup` /
 * `reserveBackup` will create and plant something there first (#2631). Unset,
 * it passes through to the real `randomUUID`.
 */
const uuidPin = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomUUID: () =>
      (uuidPin.value ?? actual.randomUUID()) as ReturnType<typeof actual.randomUUID>,
  };
});

describe("shouldBackup — content-based predicate", () => {
  const DEFAULT_NEW = { type: "http", url: "http://127.0.0.1:3479/mcp" };

  it("returns false when existing is undefined (fresh install)", () => {
    expect(shouldBackup(undefined, DEFAULT_NEW)).toBe(false);
  });

  it("returns false when existing is null", () => {
    expect(shouldBackup(null, DEFAULT_NEW)).toBe(false);
  });

  it("returns false when existing matches new entry byte-for-byte", () => {
    expect(shouldBackup({ ...DEFAULT_NEW }, DEFAULT_NEW)).toBe(false);
  });

  it("returns false when existing matches new entry with different key order", () => {
    // Canonical JSON: key order doesn't matter.
    const reordered = { url: DEFAULT_NEW.url, type: DEFAULT_NEW.type };
    expect(shouldBackup(reordered, DEFAULT_NEW)).toBe(false);
  });

  it("returns true when URL differs (custom port)", () => {
    const existing = { type: "http", url: "http://127.0.0.1:9999/mcp" };
    expect(shouldBackup(existing, DEFAULT_NEW)).toBe(true);
  });

  it("returns true on token rotation (different Bearer values)", () => {
    // Contract change from earlier shape-based predicate: token rotation
    // now triggers a backup. Acceptable churn (MAX_BACKUPS=3 caps disk
    // use). Closes the silent-overwrite gap where a hand-crafted
    // Authorization header would be destroyed without a recovery file.
    const existing = {
      type: "http",
      url: DEFAULT_NEW.url,
      headers: { Authorization: "Bearer old" },
    };
    const newWithRotated = {
      ...DEFAULT_NEW,
      headers: { Authorization: "Bearer new" },
    };
    expect(shouldBackup(existing, newWithRotated)).toBe(true);
  });

  it("returns true when existing has stdio-shape keys (command/args/env)", () => {
    const existing = { command: "node", args: ["/path/to/shim.js"] };
    expect(shouldBackup(existing, DEFAULT_NEW)).toBe(true);
  });

  it("returns true when existing has a hand-crafted Authorization header (security gap closed)", () => {
    // This is the case the shape-based predicate missed: existing has
    // a user-customised Bearer token, new has the same shape but no
    // headers. Tandem would silently destroy the token without backup.
    const existing = {
      type: "http",
      url: DEFAULT_NEW.url,
      headers: { Authorization: "Bearer user-hand-crafted-token" },
    };
    expect(shouldBackup(existing, DEFAULT_NEW)).toBe(true);
  });
});

describe("backup filename + write + prune", () => {
  let tmpDir: string;
  let dir: string;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tandem-backup-"));
    dir = backupDir(tmpDir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it("filename uses claude-json- prefix + .json suffix + timestamp + UUID8", () => {
    const name = backupFilename(new Date("2026-06-15T13:45:09"));
    expect(name).toMatch(/^claude-json-20260615-134509-[a-f0-9]{8}\.json$/);
  });

  it("writeBackup creates a file with the expected content", async () => {
    const content = Buffer.from('{"mcpServers":{"tandem":{"url":"custom"}}}', "utf-8");
    const out = await writeBackup(dir, content);
    expect(fs.existsSync(out)).toBe(true);
    expect(fs.readFileSync(out)).toEqual(content);
  });

  it.skipIf(!POSIX_ONLY)("writeBackup sets POSIX mode 0o600 on the file", async () => {
    const out = await writeBackup(dir, Buffer.from("x"));
    const stat = fs.statSync(out);
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it("listBackups returns newest-first, ignores non-backup files", () => {
    // Construct filenames manually with lexicographically-monotonic
    // timestamps so the test doesn't depend on real time (and doesn't
    // burn ~3s of wall clock sleeping). The production `writeBackup`
    // is exercised by the round-trip test above; here we're testing
    // `listBackups`' sorting + filtering, not write semantics.
    const names = [
      "claude-json-20260601-100000-aaaaaaaa.json",
      "claude-json-20260601-100001-bbbbbbbb.json",
      "claude-json-20260601-100002-cccccccc.json",
    ];
    for (const n of names) fs.writeFileSync(path.join(dir, n), "x");
    fs.writeFileSync(path.join(dir, "stray.txt"), "ignored");
    const listed = listBackups(dir);
    return listed.then((l) => {
      expect(l.length).toBe(3);
      // Newest first — last lexicographically.
      expect(l[0]).toBe(names[2]);
      expect(l.includes("stray.txt")).toBe(false);
    });
  });

  it("listBackups returns empty array when dir does not exist", async () => {
    const missing = path.join(tmpDir, "no-such-dir");
    const listed = await listBackups(missing);
    expect(listed).toEqual([]);
  });

  it("pruneOldBackups continues + logs aggregate when one rm fails (partial-failure path)", async () => {
    // Create 5 backup files (max=2 means 3 will be marked for removal).
    // Then make one of them un-removable by replacing it with a non-empty
    // directory — `rm({force: true})` without `recursive` rejects EISDIR.
    // The sweep MUST continue past the failure and still remove the others;
    // it MUST NOT throw.
    const names: string[] = [];
    for (let i = 0; i < 5; i++) {
      const name = `claude-json-2026010${i}-000000-deadbeef.json`;
      names.push(name);
      fs.writeFileSync(path.join(dir, name), `v${i}`);
    }
    // Oldest is names[0]; make it un-removable.
    fs.unlinkSync(path.join(dir, names[0]));
    fs.mkdirSync(path.join(dir, names[0]));
    fs.writeFileSync(path.join(dir, names[0], "lock"), "x");

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(pruneOldBackups(dir, "claude-json-", ".json", 2)).resolves.not.toThrow();
      const aggregateLogged = errSpy.mock.calls
        .map((c) => String(c[0]))
        .some((m) => m.includes("backup sweep") && m.includes("could not be removed"));
      expect(aggregateLogged).toBe(true);
      // The two newer-than-failure entries (names[1], names[2]) were removed;
      // names[0] survives as the directory. names[3] and names[4] are kept (max=2).
      const remaining = fs.readdirSync(dir).sort();
      expect(remaining).toContain(names[0]);
      expect(remaining).toContain(names[3]);
      expect(remaining).toContain(names[4]);
      expect(remaining).not.toContain(names[1]);
      expect(remaining).not.toContain(names[2]);
    } finally {
      errSpy.mockRestore();
    }
  });

  it("pruneOldBackups keeps the MAX_BACKUPS newest and removes the rest", async () => {
    // Manually constructed lexicographically-monotonic filenames so
    // the test doesn't depend on wall-clock sleeps. Exercises the
    // prune logic against a deterministic set of inputs.
    for (let i = 0; i < MAX_BACKUPS + 2; i++) {
      const name = `claude-json-2026060${i}-000000-deadbeef.json`;
      fs.writeFileSync(path.join(dir, name), `v${i}`);
    }
    const removed = await pruneOldBackups(dir);
    expect(removed.length).toBe(2);
    const remaining = await listBackups(dir);
    expect(remaining.length).toBe(MAX_BACKUPS);
  });

  it("pruneOldBackups never removes the protected backup, however it sorts", async () => {
    // Same second, random id: the just-written one can sort last.
    const names = ["ffff", "eeee", "dddd", "0000"].map(
      (id) => `claude-json-20260601-000000-${id}0000.json`,
    );
    for (const n of names) fs.writeFileSync(path.join(dir, n), n);
    const protect = names[3] as string;
    const removed = await pruneOldBackups(dir, undefined, undefined, undefined, protect);
    const remaining = await listBackups(dir);
    expect(remaining).toContain(protect);
    expect(remaining.length).toBe(MAX_BACKUPS);
    expect(removed.map((p) => path.basename(p))).toEqual([names[2]]);
  });

  it("the sweep's backups are capped separately and never evict applyConfig's", async () => {
    fs.writeFileSync(path.join(dir, "claude-json-20260101-000000-aaaa0000.json"), "user");
    for (let i = 0; i < MAX_BACKUPS + 2; i++) {
      await writeBackup(dir, Buffer.from(`s${i}`), SWEEP_BACKUP_PREFIX);
    }
    await pruneOldBackups(dir, SWEEP_BACKUP_PREFIX);
    expect(await listBackups(dir)).toEqual(["claude-json-20260101-000000-aaaa0000.json"]);
    expect((await listBackups(dir, SWEEP_BACKUP_PREFIX)).length).toBe(MAX_BACKUPS);
  });
});

/**
 * Every backup this module creates is exclusive-create (`wx`): a file already
 * at the chosen name is refused, never overwritten, and a symlink planted
 * there is not written through (#2631). Changing either `open` to `"w"` left
 * every test green, because the old test here called `fs.promises.open`
 * itself instead of the functions. These drive `writeBackup` and
 * `reserveBackup` at a name pinned through `randomUUID` and the clock.
 *
 * On a collision both functions throw (EEXIST) rather than retry under another
 * name: the caller's contract is "a throw means do not touch the destination"
 * (see `writeBackup`'s doc comment and `applyConfig`), so a refusal fails safe.
 */
describe("backups are exclusive-create: a planted file or symlink is never written (#2631)", () => {
  let tmpDir: string;
  let dir: string;
  const NOW = new Date("2026-06-15T13:45:09");
  const PIN = "deadbeef-0000-4000-8000-000000000000";

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tandem-backup-excl-"));
    dir = backupDir(tmpDir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    uuidPin.value = PIN;
  });

  afterEach(async () => {
    uuidPin.value = undefined;
    vi.useRealTimers();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  /** The paths each creator will open, given the pinned clock and UUID. */
  const targets = () => {
    const name = backupFilename(NOW);
    return {
      writeBackup: {
        target: path.join(dir, name),
        create: () => writeBackup(dir, Buffer.from("NEW BACKUP BYTES")),
      },
      reserveBackup: {
        target: path.join(dir, `${name}.part`),
        create: async () => {
          const reserved = await reserveBackup(dir, "claude-json-");
          await commitReservedBackup(reserved, Buffer.from("NEW BACKUP BYTES"));
        },
      },
    };
  };

  it("the pin really predicts the name (guards the tests below against passing vacuously)", async () => {
    const { writeBackup: wb } = targets();
    expect(await wb.create()).toBe(wb.target);
  });

  // The commit renames the `.part` onto its final name. A symlink planted at
  // that final name must be REPLACED by the rename, never followed: a commit
  // that copied or wrote through the final path would put the backup's bytes
  // (bearer tokens) into whatever the link points at. POSIX-only, as above.
  it.skipIf(!POSIX_ONLY)(
    "commitReservedBackup replaces a symlink planted at the final name instead of following it",
    async () => {
      const reserved = await reserveBackup(dir, "claude-json-");
      const victim = path.join(tmpDir, "victim");
      fs.writeFileSync(victim, "VICTIM");
      fs.symlinkSync(victim, reserved.finalPath);
      await commitReservedBackup(reserved, Buffer.from("NEW BACKUP BYTES"));
      expect(fs.readFileSync(victim, "utf8")).toBe("VICTIM");
      expect(fs.lstatSync(reserved.finalPath).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(reserved.finalPath, "utf8")).toBe("NEW BACKUP BYTES");
    },
  );

  for (const which of ["writeBackup", "reserveBackup"] as const) {
    it(`${which} refuses a file already at its path and leaves it untouched`, async () => {
      const { target, create } = targets()[which];
      fs.writeFileSync(target, "PRE-EXISTING");
      await expect(create()).rejects.toMatchObject({ code: "EEXIST" });
      expect(fs.readFileSync(target, "utf8")).toBe("PRE-EXISTING");
    });

    // Creating a symlink on Windows needs Developer Mode or admin, and `wx`
    // there still creates through a DANGLING symlink (#2144, the module doc
    // comment), so both symlink cases are POSIX-only.
    it.skipIf(!POSIX_ONLY)(
      `${which} does not write through a symlink planted at its path`,
      async () => {
        const { target, create } = targets()[which];
        const victim = path.join(tmpDir, "victim");
        fs.writeFileSync(victim, "VICTIM");
        fs.symlinkSync(victim, target);
        await expect(create()).rejects.toMatchObject({ code: "EEXIST" });
        expect(fs.readFileSync(victim, "utf8")).toBe("VICTIM");
        expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
      },
    );

    it.skipIf(!POSIX_ONLY)(
      `${which} does not create a file through a dangling symlink at its path`,
      async () => {
        const { target, create } = targets()[which];
        const victim = path.join(tmpDir, "victim-not-yet");
        fs.symlinkSync(victim, target);
        await expect(create()).rejects.toMatchObject({ code: "EEXIST" });
        expect(fs.existsSync(victim)).toBe(false);
      },
    );
  }
});

describe("sweepBackupsOnStartup", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tandem-sweep-"));
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it("is a no-op when no backups exist", async () => {
    await expect(sweepBackupsOnStartup(tmpDir)).resolves.toBeUndefined();
  });

  it("prunes excess backups left over from a crash-mid-prune", async () => {
    const dir = backupDir(tmpDir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Pre-place MAX_BACKUPS + 2 backup files to simulate a previous run
    // that crashed before pruning.
    for (let i = 0; i < MAX_BACKUPS + 2; i++) {
      // Manually format names with distinct lexicographic order — faster
      // than spacing real writes by 1s each.
      const name = `claude-json-2026010${i}-000000-deadbeef.json`;
      fs.writeFileSync(path.join(dir, name), `v${i}`);
    }
    await sweepBackupsOnStartup(tmpDir);
    const remaining = await listBackups(dir);
    expect(remaining.length).toBe(MAX_BACKUPS);
  });
});

describe("reserved backups (#2358 PR 2b: prepared before the read they hold)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tandem-reserve-"));
  });

  afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  it("is an unlisted, user-only `.part` until committed, then a listed backup with the bytes", async () => {
    const reserved = await reserveBackup(dir, SWEEP_BACKUP_PREFIX);
    expect(reserved.partPath).toBe(`${reserved.finalPath}.part`);
    expect(fs.statSync(reserved.partPath).size).toBe(0);
    if (process.platform !== "win32") {
      expect(fs.statSync(reserved.partPath).mode & 0o777).toBe(0o600);
    }
    // Never counted, listed or pruned as a backup while unfilled.
    expect(await listBackups(dir, SWEEP_BACKUP_PREFIX)).toEqual([]);

    const bytes = Buffer.from('{"token":"sentinel"}\n');
    const final = await commitReservedBackup(reserved, bytes);

    expect(final).toBe(reserved.finalPath);
    expect(fs.existsSync(reserved.partPath)).toBe(false);
    expect(fs.readFileSync(final).equals(bytes)).toBe(true);
    if (process.platform !== "win32") expect(fs.statSync(final).mode & 0o777).toBe(0o600);
    expect(await listBackups(dir, SWEEP_BACKUP_PREFIX)).toEqual([path.basename(final)]);
  });

  it("discard closes and removes the slot, and is safe to repeat", async () => {
    const reserved = await reserveBackup(dir, SWEEP_BACKUP_PREFIX);
    await discardReservedBackup(reserved);
    await discardReservedBackup(reserved);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("a failed commit removes the slot", async () => {
    const reserved = await reserveBackup(dir, SWEEP_BACKUP_PREFIX);
    await reserved.handle.close(); // the write through it now fails
    await expect(commitReservedBackup(reserved, Buffer.from("x"))).rejects.toThrow();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("the startup sweep removes a slot a killed run left, but not a fresh one", async () => {
    const appData = dir;
    const backups = backupDir(appData);
    fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
    const stale = path.join(backups, `${SWEEP_BACKUP_PREFIX}20260101-000000-deadbeef.json.part`);
    const fresh = path.join(backups, `${SWEEP_BACKUP_PREFIX}20260101-000001-cafebabe.json.part`);
    const codex = path.join(backups, "codex-toml-20260101-000000-deadbeef.json.part");
    const finished = path.join(backups, "codex-toml-20260101-000000-cafebabe.json");
    for (const p of [stale, fresh, codex, finished]) fs.writeFileSync(p, "");
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(stale, twoHoursAgo, twoHoursAgo);
    fs.utimesSync(codex, twoHoursAgo, twoHoursAgo);
    fs.utimesSync(finished, twoHoursAgo, twoHoursAgo);

    await sweepBackupsOnStartup(appData);

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    // Any writer's: each can hold a config's keys.
    expect(fs.existsSync(codex)).toBe(false);
    expect(fs.existsSync(finished)).toBe(true);
  });
});

describe("withTransientRenameRetry (#2358 PR 2b)", () => {
  const refused = (code: string) => Object.assign(new Error(code), { code });

  it("retries Windows' transient refusals until the rename goes through", async () => {
    let calls = 0;
    const rename = async () => {
      if (++calls < 3) throw refused("EBUSY");
    };
    await withTransientRenameRetry(rename, { platform: "win32" });
    expect(calls).toBe(3);
  });

  it("re-checks before each retry, and a check that throws stops it (review H1)", async () => {
    let calls = 0;
    let checks = 0;
    const changed = new Error("changed");
    const rename = async () => {
      calls++;
      throw refused("EPERM");
    };
    const beforeRetry = async () => {
      // Claude Code finished its write while the rename was refused.
      if (++checks === 2) throw changed;
    };
    await expect(withTransientRenameRetry(rename, { platform: "win32", beforeRetry })).rejects.toBe(
      changed,
    );
    // The rename was never tried again after the check found the change.
    expect(calls).toBe(2);
    expect(checks).toBe(2);
  });

  it("sleeps, then re-checks, then renames: never re-checks before the sleep (review M1)", async () => {
    const events: string[] = [];
    let calls = 0;
    const rename = async () => {
      events.push("rename");
      if (++calls < 3) throw refused("EBUSY");
    };
    await withTransientRenameRetry(rename, {
      platform: "win32",
      sleep: async (ms) => {
        events.push(`sleep ${ms}`);
      },
      beforeRetry: async () => {
        events.push("check");
      },
    });
    // A write landing during a sleep is caught by the check that follows it.
    expect(events).toEqual([
      "rename",
      "sleep 50",
      "check",
      "rename",
      "sleep 100",
      "check",
      "rename",
    ]);
  });

  it("gives up after six tries, and never retries off Windows or a non-transient error", async () => {
    let calls = 0;
    const alwaysBusy = async () => {
      calls++;
      throw refused("EBUSY");
    };
    await expect(withTransientRenameRetry(alwaysBusy, { platform: "win32" })).rejects.toThrow(
      "EBUSY",
    );
    expect(calls).toBe(6);

    calls = 0;
    await expect(withTransientRenameRetry(alwaysBusy, { platform: "linux" })).rejects.toThrow();
    expect(calls).toBe(1);

    calls = 0;
    const missing = async () => {
      calls++;
      throw refused("ENOENT");
    };
    await expect(withTransientRenameRetry(missing, { platform: "win32" })).rejects.toThrow();
    expect(calls).toBe(1);
  }, 10_000);
});

describe("discardReservedBackup logs a slot it cannot remove (#2358 PR 2b)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tandem-discard-"));
  });
  afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  it("names the slot in the log instead of failing silently", async () => {
    const reserved = await reserveBackup(dir, SWEEP_BACKUP_PREFIX);
    // A non-empty directory where the slot was: `rm` without `recursive` refuses it.
    await reserved.handle.close();
    fs.rmSync(reserved.partPath);
    fs.mkdirSync(reserved.partPath);
    fs.writeFileSync(path.join(reserved.partPath, "x"), "");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await discardReservedBackup(reserved);
      const logged = errSpy.mock.calls.map((c) => c.map(String).join(" ")).join("\n");
      expect(logged).toContain("Could not remove the unfinished backup");
      expect(logged).toContain(reserved.partPath);
    } finally {
      errSpy.mockRestore();
    }
  });
});
