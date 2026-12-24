import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ANNOTATION_SCAN_MAX_FILES } from "../../src/cli/annotation-store-scan.js";
import { ANNOTATION_RECOVERY_DOC_URL } from "../../src/cli/doctor-annotation-store.js";
import { probeProcessIdentity } from "../../src/server/annotations/process-identity.js";
import { INTEGRATIONS_SCHEMA_VERSION } from "../../src/shared/integrations/contract.js";

// The file-cap spec writes ANNOTATION_SCAN_MAX_FILES + 1 (513) files
// synchronously and then scans them, so its cost scales with that constant and
// is dominated by filesystem I/O rather than by anything under test. Against
// vitest's 15s default it sat close enough to the ceiling to time out under a
// loaded full-suite run while passing in ~4s alone -- a failure that reads as a
// defect in doctor and is not one. Same budget and same reasoning as the corpus
// walks in tests/server/documents-open.test.ts and
// tests/docs/loopback-gate-claims.test.ts -- 90s in all three, because three
// files disagreeing about one class of budget is how one of them ends up the
// under-funded one.
//
// Duration is not the property under test: the assertions are about the
// report's contents, so headroom turns a load-flaky gate into a slower real
// one rather than blunting it. Where duration IS the assertion, see
// tests/helpers/timing.ts -- do not copy this pattern there.
//
// Via `timeoutMs` rather than a bare literal: an explicit second argument to
// `it` beats `--testTimeout`, so a coverage run (1.1-1.5x instrumented) would
// otherwise fail this on a clock for a reason unrelated to what it checks.
const SCAN_CAP_TIMEOUT_MS = timeoutMs(90_000, 300_000);

import {
  CWD_DEPENDENT_CHECKS,
  DIRECT_HTTP_OWNERSHIP_COST,
  describeHealthSession,
  detectEnabledTandemPluginKey,
  evaluateAbsentChannelEntry,
  evaluateAppTranslocation,
  evaluateClaudeCli,
  evaluateNodeSecurity,
  evaluateNodeToolchain,
  evaluateNodeVersion,
  evaluateNpmStaleness,
  evaluateOrphanedVite,
  evaluatePushPath,
  evaluateSpawnedEntryCommand,
  evaluateStaleGlobal,
  evaluateTandemPlugin,
  findEnabledTandemPluginKey,
  globalTandemEditorVersion,
  isNodeVersionSupported,
  isTandemEditorRepo,
  MIN_NODE_VERSION,
  pluginVersionFromRegistry,
  probeTandemEditorRepo,
  resolveDoctorPortsFromEnv,
  resolveNpmCli,
  runDoctor,
  runDoctorCli,
  setupApplyRemedy,
  summarizeDoctorResults,
} from "../../src/cli/doctor.js";
import {
  claudeCodeConfigPath,
  claudeDesktopConfigPath,
} from "../../src/shared/integrations/client-config-paths.js";
import type { EntryExpectation } from "../../src/shared/integrations/entry-currency.js";
import { allocPort } from "../helpers/alloc-port.js";
import { timeoutMs } from "../helpers/timing.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

/**
 * Stand up a server that answers `/@vite/client` with 200, like a real Vite
 * dev server — on an EPHEMERAL port, so the suite never contends for the real
 * :5173 (a running `npm run dev:client` would otherwise flip these tests).
 *
 * `serveViteClient: false` models the other case the identity probe exists
 * for: something is listening on the port, but it is not Vite.
 */
async function fakeViteServer({
  serveViteClient = true,
}: {
  serveViteClient?: boolean;
} = {}): Promise<{ port: number; [Symbol.asyncDispose](): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    if (serveViteClient && req.url === "/@vite/client") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end("export const createHotContext = () => {};\n");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const port = await allocPort();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    port,
    async [Symbol.asyncDispose]() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// checkStaleGlobal (which calls globalTandemEditorVersion, which calls
// execFile) only runs its real logic when __TANDEM_VERSION__ is defined —
// tsup-injected, never true under vitest — so runDoctor()-based tests never
// invoke execFile. Mocking it here only affects the direct
// globalTandemEditorVersion() tests below.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn() };
});

// cr-2 / annotation-model-reviewer-2: checkAnnotationStore's prior-boot warn
// arm now corroborates with probeProcessIdentity (#2038) before it warns, the
// same way acquireStoreLock does. The real probe would otherwise route
// through the node:child_process mock above (tasklist/ps) and hang forever
// waiting on a callback that's never invoked, so it's mocked directly —
// isTandemLikeProcessName stays real since it's pure string matching.
vi.mock(import("../../src/server/annotations/process-identity.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, probeProcessIdentity: vi.fn() };
});

// Doctor reads the annotation store from TANDEM_APP_DATA_DIR (env override in
// resolveAppDataDir). Point it at a temp dir so the annotation-store check is
// deterministic and never touches the real OS data dir.
let dataDir: string;
let prevEnv: string | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "tandem-doctor-test-"));
  prevEnv = process.env.TANDEM_APP_DATA_DIR;
  process.env.TANDEM_APP_DATA_DIR = dataDir;
});

afterEach(() => {
  if (prevEnv === undefined) delete process.env.TANDEM_APP_DATA_DIR;
  else process.env.TANDEM_APP_DATA_DIR = prevEnv;
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("runDoctor", () => {
  it("returns a well-formed report object with the documented schema", async () => {
    const report = await runDoctor();

    expect(report).toMatchObject({
      crashed: false,
      error: null,
    });
    expect(typeof report.ok).toBe("boolean");
    expect(typeof report.failures).toBe("number");
    expect(typeof report.warnings).toBe("number");
    expect(typeof report.summary).toBe("string");
    expect(Array.isArray(report.results)).toBe(true);

    // ok is the inverse of having any failures.
    expect(report.ok).toBe(report.failures === 0);
  });

  it("tags every result with check + status + message", async () => {
    const report = await runDoctor();
    expect(report.results.length).toBeGreaterThan(0);
    for (const res of report.results) {
      expect(typeof res.check).toBe("string");
      expect(["pass", "warn", "fail"]).toContain(res.status);
      expect(typeof res.message).toBe("string");
    }
  });

  it("never reads process.argv or calls process.exit", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((_code?: number) => {
      throw new Error("process.exit must not be called by runDoctor");
    }) as never);
    await expect(runDoctor()).resolves.toBeDefined();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("emits an annotation-store data block when the store dir exists", async () => {
    const annDir = join(dataDir, "annotations");
    mkdirSync(annDir, { recursive: true });
    writeFileSync(
      join(annDir, "abc123.json"),
      JSON.stringify({ schemaVersion: 3, annotations: [] }),
    );

    const report = await runDoctor();
    const storeResults = report.results.filter((r) => r.check === "annotation-store");
    expect(storeResults.length).toBeGreaterThan(0);

    const summaryResult = storeResults.find(
      (r) => r.data && typeof r.data.docCount === "number" && "totalBytes" in r.data,
    );
    expect(summaryResult).toBeDefined();
    expect(summaryResult?.data?.docCount).toBe(1);
    expect(summaryResult?.data?.corruptCount).toBe(0);
    expect(typeof summaryResult?.data?.totalBytes).toBe("number");

    // Schema version is surfaced from the sampled file.
    const schemaResult = storeResults.find((r) => r.data && "schemaVersion" in r.data);
    expect(schemaResult?.data?.schemaVersion).toBe(3);
  });

  /**
   * #1792 item 2 — `doctor` had no `integrations.json` counterpart to
   * `checkAnnotationStore`, so the one diagnostic a user is told to run was
   * silent about the exact downgrade that kills the integrations wizard.
   */
  it("warns when integrations.json carries a future schemaVersion", async () => {
    writeFileSync(
      join(dataDir, "integrations.json"),
      JSON.stringify({ schemaVersion: 9999, integrations: [] }),
    );

    const report = await runDoctor();
    const rows = report.results.filter((r) => r.check === "integrations-file");
    expect(rows.length).toBeGreaterThan(0);
    const warned = rows.find((r) => r.status === "warn");
    expect(warned).toBeDefined();
    expect(warned?.data?.schemaVersion).toBe(9999);
    expect(warned?.message).toContain("9999");
  });

  it("warns on a non-integer future schemaVersion, matching the server's predicate", async () => {
    // The server refuses any number above the supported version; an
    // integer-only check here passed a file every integrations route 409s on.
    const found = INTEGRATIONS_SCHEMA_VERSION + 0.5;
    writeFileSync(
      join(dataDir, "integrations.json"),
      JSON.stringify({ schemaVersion: found, integrations: [] }),
    );

    const report = await runDoctor();
    const warned = report.results.find(
      (r) => r.check === "integrations-file" && r.status === "warn",
    );
    expect(warned?.data?.schemaVersion).toBe(found);
  });

  it("warns — never 'no file yet' — when integrations.json exists but cannot be read", async () => {
    // EISDIR stands in for EACCES portably. The server rethrows every errno but
    // ENOENT, so the integrations routes 500; an absence claim points away.
    mkdirSync(join(dataDir, "integrations.json"));

    const report = await runDoctor();
    const rows = report.results.filter((r) => r.check === "integrations-file");
    expect(rows.some((r) => r.data?.exists === false)).toBe(false);
    const warned = rows.find((r) => r.status === "warn");
    expect(warned?.data).toMatchObject({ exists: true });
    expect(typeof warned?.data?.code).toBe("string");
  });

  it("does not warn on a current-schema integrations.json", async () => {
    writeFileSync(
      join(dataDir, "integrations.json"),
      JSON.stringify({ schemaVersion: INTEGRATIONS_SCHEMA_VERSION, integrations: [] }),
    );

    const report = await runDoctor();
    const rows = report.results.filter((r) => r.check === "integrations-file");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.status === "pass")).toBe(true);
  });

  /**
   * The headline result must carry the verdict.
   *
   * Before this, an annotation store whose active files were all unparseable
   * reported `pass` — `Annotation store: N doc(s)` with `corruptCount: 0`,
   * because `corruptCount` was a filename filter and the loop's own parse
   * failures went into an empty catch whose comment claimed, wrongly, that they
   * were counted below. An operator reads the summary line; a warning that only
   * appeared elsewhere in the report would not have been enough either.
   */
  it("warns instead of passing when an active annotation file cannot be read", async () => {
    const annDir = join(dataDir, "annotations");
    mkdirSync(annDir, { recursive: true });
    writeFileSync(join(annDir, "broken.json"), "{ not json");

    const report = await runDoctor();
    const summary = report.results.find(
      (r) => r.check === "annotation-store" && r.data && "docCount" in r.data,
    );

    expect(summary?.status).toBe("warn");
    expect(summary?.data?.unreadableActive).toBe(1);
    // Pinned at the report boundary, not just in the scanner: `vanished` is
    // the only account of `examined < docCount` on a complete scan, and
    // dropping it from the data bag is invisible to the scanner's own suite.
    expect(summary?.data?.vanished).toBe(0);
    expect(summary?.data?.unreadableSample).toEqual([{ name: "broken.json", reason: "not-json" }]);
  });

  /**
   * The bound has to be visible in the report, not just enforced in the code.
   * A scan that silently stopped at its cap would publish a doc count it never
   * validated — the same class of dishonesty as the filename-only corrupt
   * count, one level up.
   *
   * Written against the REAL cap rather than a test override, because the
   * override exists for the scanner's own suite and cannot prove the check
   * wired the reporting to it.
   */
  it(
    "warns that a scan stopped at its file cap",
    async () => {
      const annDir = join(dataDir, "annotations");
      mkdirSync(annDir, { recursive: true });
      const doc = JSON.stringify({
        schemaVersion: 1,
        docHash: "h",
        meta: { filePath: "/tmp/d.md", lastUpdated: 0 },
        annotations: [],
        tombstones: [],
        replies: [],
      });
      for (let i = 0; i <= ANNOTATION_SCAN_MAX_FILES; i++) {
        writeFileSync(join(annDir, `doc-${i}.json`), doc);
      }

      const report = await runDoctor();
      // Two results carry `scan: "incomplete"`: the headline and the dedicated
      // detail line. Both must warn — a passing headline over a partial scan is
      // the failure this check exists to stop.
      const carrying = report.results.filter(
        (r) => r.check === "annotation-store" && r.data?.scan === "incomplete",
      );
      expect(carrying).toHaveLength(2);
      expect(carrying.map((r) => r.status)).toEqual(["warn", "warn"]);
      const incomplete = carrying.find((r) => "limit" in (r.data ?? {}));
      expect(incomplete?.status).toBe("warn");
      expect(incomplete?.data?.limit).toBe("files");
      expect(incomplete?.data?.examined).toBe(ANNOTATION_SCAN_MAX_FILES);
      expect(incomplete?.data?.docCount).toBe(ANNOTATION_SCAN_MAX_FILES + 1);
    },
    SCAN_CAP_TIMEOUT_MS,
  );

  it("surfaces annotation files parked as .future by a newer Tandem", async () => {
    // Neither `.json` nor `.corrupt.`, so the previous check saw nothing at
    // all: a downgraded install got no signal that its annotations had stopped
    // loading.
    const annDir = join(dataDir, "annotations");
    mkdirSync(annDir, { recursive: true });
    writeFileSync(join(annDir, "abc.json.future"), "{}");

    const report = await runDoctor();
    const parked = report.results.find(
      (r) => r.check === "annotation-store" && r.data && "parkedFuture" in r.data,
    );
    expect(parked?.status).toBe("warn");
    expect(parked?.data?.parkedFuture).toBe(1);

    // #1980: the old remediation promised "Update, and they load again", which
    // is false — the park RENAMED the file away and an upgraded build still
    // reads `<hash>.json`. Negative assertions, deliberately: the defect is a
    // false promise, and a positive-only assertion passes on text still
    // carrying it.
    // `DoctorResult` names the remediation field `fix` (the spec called it
    // `remediation`; the code wins).
    const remediation = parked?.fix;
    expect(remediation).toBeDefined();
    // Negative assertions run on text with the temp dir masked: its random
    // mkdtemp suffix could otherwise contain any substring we forbid.
    const text = (remediation ?? "").replaceAll(annDir, "<dir>");
    expect(text).not.toContain("load again");
    expect(remediation).toContain(".json.future");
    // And no how-to: after a park, `<hash>.json` is normally rewritten with
    // real, current annotations, so "rename it back over it" destroys live
    // data, in the one string this fix exists to make honest.
    expect(text).not.toMatch(/rename .* over/i);
    // Honest remediation: where the files are and how to recover by hand.
    expect(remediation).toContain(annDir);
    expect(remediation).toMatch(/copy/i);
    expect(remediation).toContain("never deleted");
  });

  it("does not claim a 7-day cleanup for quarantined annotation files (#1980)", async () => {
    const annDir = join(dataDir, "annotations");
    mkdirSync(annDir, { recursive: true });
    // Shape per `ATOMIC_TEMP_RE`'s docstring: `<hash>.json.corrupt.<epoch-ms>`.
    writeFileSync(join(annDir, "abc.json.corrupt.1758300000000"), "{}");

    const report = await runDoctor();
    // Selected on the WARN, never on `r.data.corruptCount`: the always-emitted
    // `annotation-store` summary record carries `corruptCount` too, and a
    // data-key selector resolves to that row — which has no remediation at all
    // and would make every negative assertion below pass vacuously.
    const warn = report.results.find(
      (r) =>
        r.check === "annotation-store" &&
        r.status === "warn" &&
        r.message.includes("quarantined annotation file"),
    );
    // Anti-vacuity precondition, before the string assertions.
    expect(warn?.fix).toBeDefined();
    expect(warn?.data?.corruptCount).toBe(1);

    // There is no 7-day mechanism and no reaper: `ATOMIC_TEMP_RE` is anchored
    // to `.tandem-tmp-<ms>-<12 hex>` and nothing else unlinks one.
    const text = (warn?.fix ?? "").replaceAll(annDir, "<dir>");
    expect(text).not.toMatch(/reap|7 ?d/i);
    expect(warn?.fix).toContain("nothing deletes");
    // Where the files are and how to recover by hand (#1980).
    expect(warn?.fix).toContain(annDir);
    expect(warn?.fix).toContain(".json.corrupt.");
    expect(warn?.fix).toContain("private");
  });

  it("warns on a .partial copy left by a partial load (#1791)", async () => {
    // Row-level tolerance made a partially-readable envelope parse `ok`, and
    // the active file loses the dropped rows on its next write — the copy is
    // the only evidence left, so its presence alone must not read as healthy.
    const annDir = join(dataDir, "annotations");
    mkdirSync(annDir, { recursive: true });
    writeFileSync(join(annDir, "abc.json.partial.0123abcd"), "{}");

    const report = await runDoctor();
    const partial = report.results.find(
      (r) => r.check === "annotation-store" && r.data && "partialCopies" in r.data,
    );
    expect(partial?.status).toBe("warn");
    expect(partial?.data?.partialCopies).toBe(1);
  });

  describe("names each set-aside annotation file (#1980)", () => {
    const H = "a".repeat(64);
    const GONE = "b".repeat(64);

    function seedArchives(): string {
      const annDir = join(dataDir, "annotations");
      mkdirSync(annDir, { recursive: true });
      writeFileSync(join(annDir, `${H}.json`), "{}");
      writeFileSync(join(annDir, `${H}.json.future`), "{}");
      writeFileSync(join(annDir, `${H}.json.corrupt.1758300000000`), "{}");
      writeFileSync(join(annDir, `${GONE}.json.partial.0123abcd`), "{}");
      return annDir;
    }

    /** Selected by status + message, never a data key (see the quarantine test above). */
    function archiveWarns(results: Awaited<ReturnType<typeof runDoctor>>["results"]) {
      const pick = (needle: string) =>
        results.find(
          (r) =>
            r.check === "annotation-store" && r.status === "warn" && r.message.includes(needle),
        );
      return {
        future: pick("parked as .future"),
        corrupt: pick("quarantined annotation file"),
        partial: pick(".partial copy"),
      };
    }

    it("lists full paths beside the live file when the CLI asks", async () => {
      const annDir = seedArchives();
      const { future, corrupt, partial } = archiveWarns(
        (await runDoctor({ listArchivePaths: true })).results,
      );

      const futureLine = future?.details?.find((l) => l.includes(`${H}.json.future`));
      expect(futureLine).toContain(join(annDir, `${H}.json.future`));
      expect(futureLine).toContain(`belongs to ${join(annDir, `${H}.json`)} (present)`);
      expect(corrupt?.details?.[0]).toContain(join(annDir, `${H}.json.corrupt.1758300000000`));
      expect(partial?.details?.[0]).toContain(`${join(annDir, `${GONE}.json`)} (not present)`);
      expect(future?.data?.archives).toEqual([
        {
          path: join(annDir, `${H}.json.future`),
          livePath: join(annDir, `${H}.json`),
          liveExists: true,
        },
      ]);

      for (const w of [future, corrupt, partial]) {
        expect(w?.fix).toContain(ANNOTATION_RECOVERY_DOC_URL);
        expect(w?.fix).toContain("private");
        const text = [w?.fix ?? "", ...(w?.details ?? [])].join("\n").replaceAll(annDir, "<dir>");
        expect(text).not.toMatch(/rename .* over/i);
        expect(text).not.toMatch(/reap|7 ?d/i);
      }
      // The quarantine fix links the guarded steps instead of an inline merge
      // recipe that skipped the tombstone and keyIdentity rules.
      expect(corrupt?.fix).not.toMatch(/copy the records/i);
      // The partial warn used to carry no manual route at all.
      expect(partial?.fix).toMatch(/copy/i);
    });

    it("fails closed: without the flag, no file name, details or archives key", async () => {
      // `tandem_diagnostics` and `/api/diagnostics` call runDoctor this way.
      seedArchives();
      const report = await runDoctor();
      const { future, corrupt, partial } = archiveWarns(report.results);
      for (const w of [future, corrupt, partial]) {
        expect(w?.fix).toContain("tandem doctor");
        expect(w?.fix).toContain(ANNOTATION_RECOVERY_DOC_URL);
      }
      const wire = JSON.stringify(report);
      for (const name of ['.json.future"', ".corrupt.1758300000000", ".partial.0123abcd"]) {
        expect(wire).not.toContain(name);
      }
      expect(wire).not.toContain(`${GONE}`);
      expect(report.results.some((r) => "details" in r)).toBe(false);
      expect(report.results.some((r) => r.data && "archives" in r.data)).toBe(false);
    });

    it("says none is listed when no archive has a name Tandem writes", async () => {
      const annDir = join(dataDir, "annotations");
      mkdirSync(annDir, { recursive: true });
      writeFileSync(join(annDir, "notes.json.future"), "{}");
      const { future } = archiveWarns((await runDoctor({ listArchivePaths: true })).results);
      expect(future?.fix).toContain("none is listed");
      expect(future?.fix).not.toMatch(/listed with this warning/);
      expect(future?.details).toEqual([
        `1 more file(s) of an unrecognised name in ${annDir}, not listed`,
      ]);
    });

    it("words the off-CLI pointer as the user's step, with a desktop route", async () => {
      seedArchives();
      const { future } = archiveWarns((await runDoctor()).results);
      // An agent reading tandem_diagnostics must not be invited to run doctor
      // itself, and a desktop-only user has no `tandem` command.
      expect(future?.fix).toContain("the user runs `tandem doctor` in their own terminal");
      expect(future?.fix).toContain("file manager");
      expect(future?.fix).not.toMatch(/Run `tandem doctor` in your own terminal/);
    });

    it("prints each path on an indented line under Fix: in the terminal", async () => {
      const annDir = seedArchives();
      const chunks: string[] = [];
      vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
        chunks.push(String(chunk));
        return true;
      });
      await runDoctorCli({ json: false });
      vi.mocked(process.stdout.write).mockRestore();

      const lines = chunks.join("").split("\n");
      const at = lines.findIndex((l) => l.includes(join(annDir, `${H}.json.future`)));
      expect(at).toBeGreaterThan(0);
      expect(lines[at]).toMatch(/^ {11}\S/);
      expect(
        lines
          .slice(0, at)
          .reverse()
          .find((l) => l.trim() !== "" && !l.startsWith("           ")),
      ).toContain("Fix:");
    });
  });

  it("reports a zeroed data block when the store dir does not exist", async () => {
    // dataDir exists but has no annotations/ subdir.
    const report = await runDoctor();
    const storeResults = report.results.filter((r) => r.check === "annotation-store");
    const withData = storeResults.find((r) => r.data && "docCount" in r.data);
    expect(withData?.data?.docCount).toBe(0);
    expect(withData?.data?.exists).toBe(false);
    // The extracted scan report tells the caller to stop here: no lock line.
    expect(storeResults.some((r) => r.message.startsWith("Annotation store lock"))).toBe(false);
  });

  // The lock writer has shipped two formats: a bare integer PID and a JSON
  // object `{pid,...}`. Doctor must read both — a JSON lock used to be reported
  // as "unparseable content". process.pid is the live doctor process.
  const lockCases: Array<[string, string]> = [
    ["bare-PID format", String(process.pid)],
    [
      "JSON-object format",
      JSON.stringify({ pid: process.pid, startedAtMs: Date.now(), app: "tandem" }),
    ],
  ];
  for (const [label, content] of lockCases) {
    it(`reads a live-PID store.lock in ${label} without warning "unparseable"`, async () => {
      const annDir = join(dataDir, "annotations");
      mkdirSync(annDir, { recursive: true });
      writeFileSync(join(annDir, "store.lock"), content);

      const report = await runDoctor();
      const messages = report.results
        .filter((r) => r.check === "annotation-store")
        .map((r) => r.message);

      expect(messages.some((m) => m.includes("unparseable"))).toBe(false);
      // A live PID resolves to the "held by live PID" pass branch.
      expect(messages.some((m) => m.includes(`live PID ${process.pid}`))).toBe(true);
    });
  }

  it("warns (not passes) a live-PID JSON lock whose startedAtMs predates this boot AND probes as non-Tandem (#2038)", async () => {
    // cr-2 / annotation-model-reviewer-2: prior-boot evidence alone must not
    // warn — doctor now corroborates with the same process-identity probe
    // acquireStoreLock uses, so this test pins the "corroborated as reused"
    // half by mocking the probe to report a non-Tandem process.
    vi.mocked(probeProcessIdentity).mockResolvedValue({ kind: "name", name: "explorer.exe" });

    const annDir = join(dataDir, "annotations");
    mkdirSync(annDir, { recursive: true });
    // startedAtMs: 1 predates any real boot.
    writeFileSync(
      join(annDir, "store.lock"),
      JSON.stringify({ pid: process.pid, startedAtMs: 1, app: "tandem" }),
    );

    const report = await runDoctor();
    const result = report.results.find((r) => r.check === "annotation-store" && r.data?.priorBoot);

    expect(result?.status).toBe("warn");
    expect(result?.message).toContain(`PID ${process.pid}`);
    expect(result?.message).toContain("reused after a reboot");
    expect(result?.data).toMatchObject({
      lockHeld: true,
      pid: process.pid,
      pidLive: true,
      reused: true,
    });
    expect(probeProcessIdentity).toHaveBeenCalledWith(process.pid);
  });

  it("passes (not warns) a live-PID lock that predates this boot but probes as Tandem-like (cr-2)", async () => {
    // The evidence-only half: isLockFromPriorBoot alone must never be read
    // as a verdict. A forward clock step (NTP correcting a wrong RTC, a
    // resumed VM) can make a live, correctly-held Tandem lock look like it
    // predates the boot — the probe corroborates and doctor must not warn
    // about a lock the next server start will in fact refuse to reclaim.
    vi.mocked(probeProcessIdentity).mockResolvedValue({ kind: "name", name: "node" });

    const annDir = join(dataDir, "annotations");
    mkdirSync(annDir, { recursive: true });
    writeFileSync(
      join(annDir, "store.lock"),
      JSON.stringify({ pid: process.pid, startedAtMs: 1, app: "tandem" }),
    );

    const report = await runDoctor();
    const result = report.results.find(
      (r) => r.check === "annotation-store" && r.data?.pid === process.pid,
    );

    expect(result?.status).toBe("pass");
    expect(result?.message).toContain(`live PID ${process.pid}`);
    expect(result?.data).not.toHaveProperty("priorBoot");
  });

  it("passes (not warns) a prior-boot lock when the probe is indeterminate (cr-2)", async () => {
    // Indeterminate is the fail-safe default (unsupported platform, timeout,
    // permission denied) — the store treats it as "do not reclaim", and
    // doctor's corroborated pass must agree rather than warning off a single
    // uncorroborated boot-time estimate.
    vi.mocked(probeProcessIdentity).mockResolvedValue({ kind: "indeterminate" });

    const annDir = join(dataDir, "annotations");
    mkdirSync(annDir, { recursive: true });
    writeFileSync(
      join(annDir, "store.lock"),
      JSON.stringify({ pid: process.pid, startedAtMs: 1, app: "tandem" }),
    );

    const report = await runDoctor();
    const result = report.results.find(
      (r) => r.check === "annotation-store" && r.data?.pid === process.pid,
    );

    expect(result?.status).toBe("pass");
    expect(result?.data).not.toHaveProperty("priorBoot");
  });

  it('still warns "unparseable" when the lock is genuinely non-numeric', async () => {
    const annDir = join(dataDir, "annotations");
    mkdirSync(annDir, { recursive: true });
    writeFileSync(join(annDir, "store.lock"), "not-a-pid-at-all");

    const report = await runDoctor();
    const messages = report.results
      .filter((r) => r.check === "annotation-store")
      .map((r) => r.message);
    expect(messages.some((m) => m.includes("unparseable"))).toBe(true);
  });

  it('reports a dead PID (not "unparseable") for a JSON lock pointing at no live process', async () => {
    const annDir = join(dataDir, "annotations");
    mkdirSync(annDir, { recursive: true });
    // 2147483646 (INT32_MAX-1) is not a live PID on any realistic system.
    const deadPid = 2_147_483_646;
    writeFileSync(join(annDir, "store.lock"), JSON.stringify({ pid: deadPid, app: "tandem" }));

    const report = await runDoctor();
    const messages = report.results
      .filter((r) => r.check === "annotation-store")
      .map((r) => r.message);
    expect(messages.some((m) => m.includes("unparseable"))).toBe(false);
    expect(messages.some((m) => m.includes(`dead PID ${deadPid}`))).toBe(true);
  });

  it("treats a non-positive PID (pid:0) as invalid, not a live holder", async () => {
    const annDir = join(dataDir, "annotations");
    mkdirSync(annDir, { recursive: true });
    writeFileSync(join(annDir, "store.lock"), JSON.stringify({ pid: 0, app: "tandem" }));

    const report = await runDoctor();
    const messages = report.results
      .filter((r) => r.check === "annotation-store")
      .map((r) => r.message);
    // PID 0 isn't a real process — must not resolve to "held by live PID".
    expect(messages.some((m) => m.includes("live PID 0"))).toBe(false);
    expect(messages.some((m) => m.includes("unparseable"))).toBe(true);
  });

  // Malformed-but-valid-JSON locks: an object whose `pid` is the wrong type, or
  // an object with no `pid` at all. parseLockfile's JSON branch requires a
  // positive-integer `pid` and returns null otherwise (it does NOT fall back to
  // the legacy raw-PID parse for `{`-prefixed content), so doctor must report
  // "unparseable" rather than crash or mis-read the string as a PID.
  const malformedJsonCases: Array<[string, string]> = [
    ["string-typed pid", JSON.stringify({ pid: "28572", app: "tandem" })],
    ["object with no pid field", JSON.stringify({ app: "tandem", startedAtMs: 123 })],
  ];
  for (const [label, content] of malformedJsonCases) {
    it(`warns "unparseable" for a JSON lock with ${label}`, async () => {
      const annDir = join(dataDir, "annotations");
      mkdirSync(annDir, { recursive: true });
      writeFileSync(join(annDir, "store.lock"), content);

      const report = await runDoctor();
      const messages = report.results
        .filter((r) => r.check === "annotation-store")
        .map((r) => r.message);
      expect(messages.some((m) => m.includes("unparseable"))).toBe(true);
      // Must not mis-read the string "28572" as a live/dead PID.
      expect(messages.some((m) => m.includes("live PID") || m.includes("dead PID"))).toBe(false);
    });
  }

  it("probes the ports passed via opts, not the defaults", async () => {
    // /api/diagnostics threads the server's live (possibly TANDEM_PORT-
    // overridden) ports through here. OS-assigned free ports that we
    // immediately close are guaranteed NOT listening, so the check must
    // report exactly those numbers as down.
    const [wsPort, mcpPort] = await Promise.all([allocPort(), allocPort()]);

    const report = await runDoctor({ wsPort, mcpPort });
    const portsResult = report.results.find((r) => r.check === "ports");
    expect(portsResult).toBeDefined();
    expect(portsResult?.message).toContain(String(wsPort));
    expect(portsResult?.message).toContain(String(mcpPort));
    expect(portsResult?.data).toMatchObject({ ws: false, mcp: false });
  });
});

// ── Finding 3: one malformed lockfile entry took down the WHOLE report ──
describe("a crashing check does not take down the report", () => {
  let repoDir: string;
  let cwdSpy: ReturnType<typeof vi.spyOn> | undefined;

  afterEach(() => {
    cwdSpy?.mockRestore();
    cwdSpy = undefined;
    if (repoDir) rmSync(repoDir, { recursive: true, force: true });
  });

  it("still reports every other check when one check throws", async () => {
    repoDir = mkdtempSync(join(tmpdir(), "tandem-crash-"));
    writeFileSync(
      join(repoDir, "package.json"),
      JSON.stringify({ name: "tandem-editor", version: "0.2.0" }),
    );
    mkdirSync(join(repoDir, "node_modules"), { recursive: true });
    // A lockfile whose `packages` map has a null entry — the exact input that
    // used to throw `TypeError: Cannot read properties of null` out of the
    // pure evaluator, past runDoctor, and out of the CLI as "crashed", exit 2.
    writeFileSync(
      join(repoDir, "package-lock.json"),
      JSON.stringify({
        version: "0.2.0",
        lockfileVersion: 3,
        packages: { "": { version: "0.2.0" }, "node_modules/x": null },
      }),
    );
    writeFileSync(
      join(repoDir, "node_modules", ".package-lock.json"),
      JSON.stringify({ version: "0.2.0", lockfileVersion: 3, packages: {} }),
    );
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(repoDir);

    const report = await runDoctor();
    expect(report.crashed).toBe(false);
    expect(report.results.map((res) => res.check)).toContain("node-version");
    expect(report.results.map((res) => res.check)).toContain("annotation-store");
  });
});

// ── "server not running" fix hint must match the install kind ──
// A source checkout starts the server with `npm run dev:standalone`; a
// global/desktop install has no such script. Pointing a global user at
// `dev:standalone` is the dead-end this branch exists to prevent — so the
// NEGATIVE assertion below (the global fix must NOT say dev:standalone) is the
// load-bearing one. A future refactor that collapses/flips the ternary would
// otherwise silently reintroduce the friction bug with green tests.
describe("'server not running' fix hint is install-kind aware", () => {
  let repoDir: string;
  let cwdSpy: ReturnType<typeof vi.spyOn> | undefined;

  afterEach(() => {
    cwdSpy?.mockRestore();
    cwdSpy = undefined;
    if (repoDir) rmSync(repoDir, { recursive: true, force: true });
  });

  /**
   * Seed a cwd whose package.json `name` decides the dev-repo gate, then run
   * doctor against two guaranteed-down ports (OS-assigned then immediately
   * closed) so the ports check takes its fail path and exposes `.fix`.
   */
  async function portsFixInCwd(pkgName: string): Promise<string | undefined> {
    repoDir = mkdtempSync(join(tmpdir(), "tandem-starthint-"));
    writeFileSync(
      join(repoDir, "package.json"),
      JSON.stringify({ name: pkgName, version: "0.2.0" }),
    );
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(repoDir);

    const [wsPort, mcpPort] = await Promise.all([allocPort(), allocPort()]);
    const report = await runDoctor({ wsPort, mcpPort });
    return report.results.find((res) => res.check === "ports")?.fix;
  }

  it("points a dev checkout at npm run dev:standalone", async () => {
    const fix = await portsFixInCwd("tandem-editor");
    expect(fix).toContain("dev:standalone");
  });

  it("points a global/desktop install at the app, NOT dev:standalone", async () => {
    const fix = await portsFixInCwd("someones-app");
    expect(fix).toBeDefined();
    expect(fix).not.toContain("dev:standalone");
    expect(fix).toContain("desktop app");
  });
});

describe("summarizeDoctorResults", () => {
  // Shared by the CLI summary AND /api/diagnostics' filtered recomputation —
  // the equivalence class that matters is failures-AND-warnings: failures must
  // win, or a broken report ends "Tandem should work".
  it.each([
    { failures: 2, warnings: 0, expected: "2 issue(s) found.", why: "failures only" },
    {
      failures: 0,
      warnings: 3,
      expected: "3 warning(s) — Tandem should work, but check the items above.",
      why: "warnings only",
    },
    { failures: 1, warnings: 5, expected: "1 issue(s) found.", why: "failures outrank warnings" },
    { failures: 0, warnings: 0, expected: "All checks passed. Tandem is ready.", why: "all clear" },
  ])("$why → $expected", ({ failures, warnings, expected }) => {
    expect(summarizeDoctorResults(failures, warnings)).toBe(expected);
  });
});

describe("runDoctorCli --json printer", () => {
  it("emits a single valid JSON object on stdout", async () => {
    const chunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });

    const exitCode = await runDoctorCli({ json: true });
    stdoutSpy.mockRestore();

    const combined = chunks.join("");
    // The whole stdout stream must be exactly one parseable JSON document.
    const parsed = JSON.parse(combined);
    expect(parsed).toMatchObject({ crashed: false, error: null });
    expect(Array.isArray(parsed.results)).toBe(true);
    expect(typeof parsed.ok).toBe("boolean");

    // Exit code matches the failure count discriminant.
    expect(exitCode).toBe(parsed.failures > 0 ? 1 : 0);
  });

  it("does not leak human-readable [PASS]/[WARN]/[FAIL] lines into JSON stdout", async () => {
    const chunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });

    await runDoctorCli({ json: true });
    stdoutSpy.mockRestore();

    const combined = chunks.join("");
    expect(combined).not.toContain("[PASS]");
    expect(combined).not.toContain("[WARN]");
    expect(combined).not.toContain("[FAIL]");
  });

  it("prints human-readable lines (not JSON) in non-json mode", async () => {
    const chunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });

    await runDoctorCli({ json: false });
    stdoutSpy.mockRestore();

    const combined = chunks.join("");
    expect(combined).toContain("Tandem Doctor");
    // Status tags are present in human mode.
    expect(/\[(PASS|WARN|FAIL)\]/.test(combined)).toBe(true);
    // The whole stream is NOT a single JSON object.
    expect(() => JSON.parse(combined)).toThrow();
  });
});

describe("evaluateStaleGlobal", () => {
  it("reports nothing when there is no global install", () => {
    expect(evaluateStaleGlobal("0.14.3", null)).toBeNull();
  });

  it("passes when the global version matches the bundled version", () => {
    const result = evaluateStaleGlobal("0.14.3", "0.14.3");
    expect(result).toMatchObject({ status: "pass" });
    expect(result?.message).toContain("0.14.3");
  });

  it("warns with an uninstall fix when the global version differs", () => {
    const result = evaluateStaleGlobal("0.14.3", "0.2.11");
    expect(result).toMatchObject({ status: "warn" });
    expect(result?.message).toContain("0.2.11");
    expect(result?.message).toContain("0.14.3");
    expect(result?.fix).toContain("npm uninstall -g tandem-editor");
    expect(result?.data).toEqual({ globalVersion: "0.2.11", bundledVersion: "0.14.3" });
  });
});

describe("evaluateClaudeCli", () => {
  it("passes when the CLI is on PATH", () => {
    const result = evaluateClaudeCli("INSTALLED_ON_PATH");
    expect(result.status).toBe("pass");
    expect(result.fix).toBeUndefined();
  });

  it("warns with a PATH fix when installed but not on PATH", () => {
    const result = evaluateClaudeCli("INSTALLED_NOT_ON_PATH");
    expect(result.status).toBe("warn");
    expect(result.message).toContain("not on PATH");
    expect(result.fix).toContain("PATH");
  });

  it("warns with an install fix when the CLI is absent", () => {
    const result = evaluateClaudeCli("NOT_INSTALLED");
    expect(result.status).toBe("warn");
    expect(result.message).toContain("not found");
    expect(result.fix).toContain("claude.com/claude-code");
  });

  it("is about the user's terminal only: Tandem's launcher already finds ~/.local/bin (#2199)", () => {
    // The launcher looks in the native install location itself, so no Tandem
    // restart is owed — telling the user to restart would send them on an
    // errand that changes nothing.
    const result = evaluateClaudeCli("INSTALLED_NOT_ON_PATH");
    expect(result.fix).toContain("open a new terminal");
    expect(result.fix).toContain("already looks in ~/.local/bin");
    expect(result.fix).not.toContain("restart Tandem");
  });

  it("warns instead of passing when on PATH but not launchable", () => {
    const result = evaluateClaudeCli("INSTALLED_ON_PATH", false);
    expect(result.status).toBe("warn");
    expect(result.message).toContain("shim");
    expect(result.fix).toContain("TANDEM_CLAUDE_CMD");
  });

  it("keeps the PATH message for INSTALLED_NOT_ON_PATH regardless of launchability", () => {
    // The shim branch's text says "on PATH", and a shim on PATH always detects
    // as INSTALLED_ON_PATH — so this pairing can't arise from the real
    // detector. If it ever did, the honest answer is the not-on-PATH one, not a
    // message that contradicts its own presence value.
    const result = evaluateClaudeCli("INSTALLED_NOT_ON_PATH", false);
    expect(result.message).toContain("not on PATH");
  });

  it("defaults to launchable so a caller that can't answer gets today's behavior", () => {
    expect(evaluateClaudeCli("INSTALLED_ON_PATH").status).toBe("pass");
    expect(evaluateClaudeCli("INSTALLED_ON_PATH", true).status).toBe("pass");
  });

  it("keeps the not-installed message when nothing is installed at all", () => {
    // The shim branch is gated on something being found — a machine with no
    // CLI must not be told its CLI is a shim.
    const result = evaluateClaudeCli("NOT_INSTALLED", false);
    expect(result.message).toContain("not found");
  });
});

describe("globalTandemEditorVersion", () => {
  const mockExecFile = execFile as unknown as ReturnType<typeof vi.fn>;
  const FAKE_CLI = join(tmpdir(), "fake-node", "node_modules", "npm", "bin", "npm-cli.js");

  afterEach(() => {
    mockExecFile.mockReset();
  });

  it("runs npm's script with Tandem's own Node, no shell, from the script's directory (#2379)", async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, callback) => callback(null, "", ""));
    await globalTandemEditorVersion(FAKE_CLI);

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = mockExecFile.mock.calls[0];
    // The old shape was execFile("npm", …, { shell: true }): a PATH lookup that
    // cmd.exe on Windows widened to the server's cwd.
    expect(cmd).toBe(process.execPath);
    expect(args[0]).toBe(FAKE_CLI);
    expect(args.slice(1)).toEqual(["ls", "-g", "--depth=0", "--json", "tandem-editor"]);
    expect(opts).not.toHaveProperty("shell");
    expect(opts.cwd).toBe(dirname(FAKE_CLI));
  });

  it("spawns nothing and resolves null when no npm sits beside Tandem's Node", async () => {
    await expect(globalTandemEditorVersion(null)).resolves.toBeNull();
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it("parses the version out of npm ls -g --json output", async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, callback) => {
      callback(
        null,
        JSON.stringify({ dependencies: { "tandem-editor": { version: "0.2.11" } } }),
        "",
      );
    });

    await expect(globalTandemEditorVersion(FAKE_CLI)).resolves.toBe("0.2.11");
  });

  it("resolves null when npm ls prints no stdout (npm absent or errored before output)", async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, callback) => {
      callback(new Error("spawn npm ENOENT"), "", "");
    });

    await expect(globalTandemEditorVersion(FAKE_CLI)).resolves.toBeNull();
  });

  it("resolves null when stdout is not valid JSON", async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, callback) => {
      callback(null, "not json", "");
    });

    await expect(globalTandemEditorVersion(FAKE_CLI)).resolves.toBeNull();
  });

  it("resolves null when tandem-editor is not among the global dependencies", async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, callback) => {
      callback(null, JSON.stringify({ dependencies: {} }), "");
    });

    await expect(globalTandemEditorVersion(FAKE_CLI)).resolves.toBeNull();
  });
});

describe("resolveNpmCli (#2379)", () => {
  let root: string;
  const touch = (...segs: string[]) => {
    const p = join(root, ...segs);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, "// npm");
    return p;
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "npm-cli-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("finds the Windows layout: node_modules\\npm beside node.exe", () => {
    const cli = touch("nodejs", "node_modules", "npm", "bin", "npm-cli.js");
    expect(resolveNpmCli(join(root, "nodejs", "node.exe"), "win32")).toBe(cli);
  });

  it("finds the POSIX prefix layout: <prefix>/lib/node_modules/npm", () => {
    const cli = touch("lib", "node_modules", "npm", "bin", "npm-cli.js");
    expect(resolveNpmCli(join(root, "bin", "node"), "linux")).toBe(cli);
  });

  it("finds Homebrew's keg layout: <keg>/libexec/lib/node_modules/npm", () => {
    const cli = touch("libexec", "lib", "node_modules", "npm", "bin", "npm-cli.js");
    expect(resolveNpmCli(join(root, "bin", "node"), "darwin")).toBe(cli);
  });

  it("finds Debian's separately packaged npm: <prefix>/share/nodejs/npm", () => {
    const cli = touch("share", "nodejs", "npm", "bin", "npm-cli.js");
    expect(resolveNpmCli(join(root, "bin", "node"), "linux")).toBe(cli);
  });

  it("keeps each platform to its own layouts", () => {
    // A Windows-shaped tree beside a POSIX node is not an npm install.
    touch("bin", "node_modules", "npm", "bin", "npm-cli.js");
    expect(resolveNpmCli(join(root, "bin", "node"), "linux")).toBeNull();
  });

  it("answers null when no npm is installed (the desktop sidecar, Volta's shim)", () => {
    expect(resolveNpmCli(join(root, "bin", "node"), "linux")).toBeNull();
    expect(resolveNpmCli(join(root, "node-sidecar.exe"), "win32")).toBeNull();
  });

  it("refuses a candidate that is a directory, not a file", () => {
    mkdirSync(join(root, "lib", "node_modules", "npm", "bin", "npm-cli.js"), { recursive: true });
    expect(resolveNpmCli(join(root, "bin", "node"), "linux")).toBeNull();
  });

  it("refuses a UNC or device-namespace Node path before touching the filesystem", () => {
    for (const p of [
      "\\\\attacker\\share\\node.exe",
      "\\\\?\\UNC\\attacker\\share\\node.exe",
      "//attacker/share/node.exe",
    ]) {
      expect(resolveNpmCli(p, "win32"), p).toBeNull();
    }
  });

  it("answers null for an empty execPath", () => {
    expect(resolveNpmCli("", "linux")).toBeNull();
  });
});

describe("probeTandemEditorRepo", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tandem-repo-probe-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('is "no" when package.json is absent — an arbitrary cwd is not a finding', () => {
    expect(probeTandemEditorRepo(dir)).toBe("no");
  });

  it('is "no" for someone else\'s package.json', () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "someones-app" }));
    expect(probeTandemEditorRepo(dir)).toBe("no");
  });

  it('is "yes" when package.json names tandem-editor', () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "tandem-editor" }));
    expect(probeTandemEditorRepo(dir)).toBe("yes");
  });

  // ── Finding 6: "not the repo" and "the repo is corrupt" were the same answer ──
  it('is "unreadable" (NOT "no") for malformed JSON', () => {
    writeFileSync(join(dir, "package.json"), "{ not json");
    expect(probeTandemEditorRepo(dir)).toBe("unreadable");
  });

  it('is "unreadable" when package.json is not an object', () => {
    writeFileSync(join(dir, "package.json"), '"a string"');
    expect(probeTandemEditorRepo(dir)).toBe("unreadable");
  });

  it('is "unreadable" for a merge-conflicted package.json', () => {
    // The highest-value real case: the file exists, is obviously broken, and
    // used to be reported as simply "not the repo".
    writeFileSync(
      join(dir, "package.json"),
      '<<<<<<< HEAD\n{"name":"tandem-editor"}\n=======\n{"name":"tandem-editor"}\n>>>>>>> main\n',
    );
    expect(probeTandemEditorRepo(dir)).toBe("unreadable");
  });
});

describe("isTandemEditorRepo", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tandem-repo-gate-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("is false when package.json is absent", () => {
    expect(isTandemEditorRepo(dir)).toBe(false);
  });

  it("is false when package.json is malformed JSON", () => {
    writeFileSync(join(dir, "package.json"), "{not json");
    expect(isTandemEditorRepo(dir)).toBe(false);
  });

  it("is false for someone else's package.json (global-install end-user cwd)", () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "left-pad" }));
    expect(isTandemEditorRepo(dir)).toBe(false);
  });

  it("is true when package.json names tandem-editor", () => {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "tandem-editor", version: "0.16.0" }),
    );
    expect(isTandemEditorRepo(dir)).toBe(true);
  });
});

describe("evaluateNpmStaleness", () => {
  const pkg = { version: "1.0.0" };
  // Mirrors the real shape: the hidden lockfile omits the root "" entry AND
  // optional deps whose os/cpu exclude this machine (platform binaries).
  const freshLock = {
    version: "1.0.0",
    packages: {
      "": { version: "1.0.0" },
      "node_modules/foo": { version: "2.3.4" },
      "node_modules/plat-other-os": { version: "1.1.1", optional: true },
    },
  };
  const freshHidden = {
    version: "1.0.0",
    packages: { "node_modules/foo": { version: "2.3.4" } },
  };

  it("skips (null) when any input is missing or unreadable", () => {
    expect(evaluateNpmStaleness(null, freshLock, freshHidden)).toBeNull();
    expect(evaluateNpmStaleness(pkg, null, freshHidden)).toBeNull();
    expect(evaluateNpmStaleness(pkg, freshLock, null)).toBeNull();
  });

  it("passes on a fresh install — absent platform-optional deps are not drift", () => {
    const result = evaluateNpmStaleness(pkg, freshLock, freshHidden);
    expect(result).toMatchObject({ status: "pass" });
    expect(result?.fix).toBeUndefined();
  });

  it("warns with fix `npm install` when package.json outruns package-lock.json", () => {
    const result = evaluateNpmStaleness({ version: "1.1.0" }, freshLock, freshHidden);
    expect(result).toMatchObject({ status: "warn", fix: "npm install" });
    expect(result?.message).toContain("1.1.0");
    expect(result?.message).toContain("1.0.0");
  });

  it("warns when node_modules was installed from a different lockfile root version", () => {
    const hidden = { ...freshHidden, version: "0.9.0" };
    const result = evaluateNpmStaleness(pkg, freshLock, hidden);
    expect(result).toMatchObject({ status: "warn", fix: "npm install" });
    expect(result?.message).toContain("0.9.0");
  });

  it("warns when an installed package version drifts from the lockfile", () => {
    const hidden = {
      version: "1.0.0",
      packages: { "node_modules/foo": { version: "2.0.0" } },
    };
    const result = evaluateNpmStaleness(pkg, freshLock, hidden);
    expect(result).toMatchObject({ status: "warn", fix: "npm install" });
    expect(result?.data?.driftCount).toBe(1);
  });

  it("warns when a NON-optional lockfile package is missing from the installed tree", () => {
    const hidden = { version: "1.0.0", packages: {} };
    const result = evaluateNpmStaleness(pkg, freshLock, hidden);
    expect(result).toMatchObject({ status: "warn", fix: "npm install" });
    expect(result?.data?.driftCount).toBe(1);
  });

  it("warns when an extraneous package remains installed after removal from the lockfile", () => {
    const hidden = {
      version: "1.0.0",
      packages: {
        "node_modules/foo": { version: "2.3.4" },
        "node_modules/gone": { version: "0.1.0" },
      },
    };
    const result = evaluateNpmStaleness(pkg, freshLock, hidden);
    expect(result).toMatchObject({ status: "warn", fix: "npm install" });
  });

  // ── Finding 1: PASS on a tree that compared nothing ──
  describe("only passes after comparing something (packages dimension)", () => {
    it("skips a lockfileVersion 1 lockfile instead of passing", () => {
      // v1 lockfiles use `dependencies`, not `packages` — nothing to compare.
      const result = evaluateNpmStaleness(pkg, { version: "1.0.0" }, { version: "1.0.0" });
      expect(result?.status).toBe("skip");
      expect(result?.message).toContain("cannot compare");
      expect(result?.data?.reason).toBe("no-comparable-packages");
    });

    it("skips when both lockfiles are literally empty objects", () => {
      const result = evaluateNpmStaleness({}, {}, {});
      expect(result?.status).toBe("skip");
    });

    it("skips a ROOT-ONLY packages map — non-empty, but it compares nothing", () => {
      // The drift loop `continue`s on the "" entry, so a non-empty check
      // would let this exact shape through as a confident green.
      const rootOnly = { version: "1.0.0", packages: { "": { version: "1.0.0" } } };
      const result = evaluateNpmStaleness(pkg, rootOnly, { version: "1.0.0", packages: {} });
      expect(result?.status).toBe("skip");
      expect(result?.data?.reason).toBe("no-comparable-packages");
    });

    it("still WARNS on real drift — an empty installed tree is a finding, not a skip", () => {
      // Guard against over-correcting: `wanted` is the source of truth, so an
      // empty INSTALLED tree must stay the drift warn this check exists for.
      const result = evaluateNpmStaleness(pkg, freshLock, { version: "1.0.0", packages: {} });
      expect(result).toMatchObject({ status: "warn", fix: "npm install" });
    });
  });

  // ── Finding 4: a missing version silently disabled the version guard ──
  describe("only passes after comparing something (version dimension)", () => {
    const pkgs = { "node_modules/foo": { version: "2.3.4" } };
    const lock = { version: "1.0.0", packages: { "": { version: "1.0.0" }, ...pkgs } };
    const hidden = { version: "1.0.0", packages: pkgs };

    it("does not PASS when package.json has no version field", () => {
      const result = evaluateNpmStaleness({}, lock, hidden);
      expect(result?.status).toBe("skip");
      expect(result?.data?.missingVersions).toEqual(["package.json"]);
    });

    it("does not PASS when neither lockfile carries a version", () => {
      const result = evaluateNpmStaleness(
        { version: "1.1.0" },
        { packages: lock.packages },
        { packages: pkgs },
      );
      expect(result?.status).toBe("skip");
      expect(result?.data?.missingVersions).toEqual([
        "package-lock.json",
        "node_modules/.package-lock.json",
      ]);
    });

    it("says WHICH file is missing its version", () => {
      const result = evaluateNpmStaleness({}, lock, hidden);
      expect(result?.message).toContain("package.json");
      expect(result?.message).toContain("version");
    });

    it("the version guard still fires when the versions ARE comparable", () => {
      // The control: the release-cut slip this guard exists to catch.
      const result = evaluateNpmStaleness({ version: "1.1.0" }, lock, hidden);
      expect(result).toMatchObject({ status: "warn" });
      expect(result?.message).toContain("out of date");
    });

    it("package drift still WARNS even when a version is missing", () => {
      // The version guard gates only the final green — it must not swallow a
      // real packages finding on its way past.
      const drifted = { version: "1.0.0", packages: { "node_modules/foo": { version: "9.9.9" } } };
      const result = evaluateNpmStaleness({}, lock, drifted);
      expect(result).toMatchObject({ status: "warn" });
      expect(result?.data?.driftCount).toBe(1);
    });
  });

  // ── Finding 3: a malformed entry took down the WHOLE report ──
  describe("malformed input is rejected at the boundary, not cast past it", () => {
    it("does not throw on a null packages entry", () => {
      // Was: TypeError: Cannot read properties of null (reading 'optional'),
      // thrown out of the 'pure' function and up through runDoctor.
      const lock = { version: "1.0.0", packages: { "node_modules/x": null } };
      expect(() => evaluateNpmStaleness(pkg, lock, freshHidden)).not.toThrow();
      const result = evaluateNpmStaleness(pkg, lock, freshHidden);
      expect(result?.status).toBe("skip");
      expect(result?.data?.reason).toBe("malformed-lock");
    });

    it("does not throw on a null entry in the HIDDEN lockfile", () => {
      const hidden = { version: "1.0.0", packages: { "node_modules/foo": null } };
      expect(() => evaluateNpmStaleness(pkg, freshLock, hidden)).not.toThrow();
      expect(evaluateNpmStaleness(pkg, freshLock, hidden)?.data?.reason).toBe(
        "malformed-hidden-lock",
      );
    });

    it.each([
      ["a string", "not-a-lockfile"],
      ["an array", []],
      ["a number", 42],
      ["packages as an array", { version: "1.0.0", packages: [] }],
      ["a non-string version", { version: 3, packages: { "node_modules/x": {} } }],
      ["an entry with a non-string version", { packages: { "node_modules/x": { version: 1 } } }],
    ])("skips rather than throwing when the lockfile is %s", (_label, lock) => {
      expect(() => evaluateNpmStaleness(pkg, lock, freshHidden)).not.toThrow();
      expect(evaluateNpmStaleness(pkg, lock, freshHidden)?.status).toBe("skip");
    });

    it("does not leak a parse snippet or path into the skip message", () => {
      const lock = { version: "1.0.0", packages: { "node_modules/x": null } };
      const result = evaluateNpmStaleness(pkg, lock, freshHidden);
      expect(result?.message).not.toContain("node_modules/x");
    });
  });

  // ── Finding 9: every skip must SAY it skipped and why ──
  describe("skips announce themselves", () => {
    it.each([
      ["v1 lockfile", { version: "1.0.0" }, { version: "1.0.0" }],
      ["malformed lock", { packages: { a: null } }, { version: "1.0.0", packages: {} }],
    ])("%s carries a human-readable reason", (_label, lock, hidden) => {
      const result = evaluateNpmStaleness(pkg, lock, hidden);
      expect(result?.status).toBe("skip");
      expect(result?.message.length).toBeGreaterThan(0);
      expect(result?.data?.reason).toBeTruthy();
    });
  });
});

describe("evaluateOrphanedVite", () => {
  const ports = { wsPort: 3478, mcpPort: 3479, vitePort: 5173 };

  it("reports nothing when no Vite server is listening", () => {
    expect(
      evaluateOrphanedVite({
        viteUp: false,
        viteConfirmed: false,
        wsUp: false,
        mcpUp: false,
        ...ports,
      }),
    ).toBeNull();
    expect(
      evaluateOrphanedVite({
        viteUp: false,
        viteConfirmed: false,
        wsUp: true,
        mcpUp: true,
        ...ports,
      }),
    ).toBeNull();
  });

  it("warns with a kill + restart fix when Vite is up but both backend ports are down", () => {
    const result = evaluateOrphanedVite({
      viteUp: true,
      viteConfirmed: true,
      wsUp: false,
      mcpUp: false,
      ...ports,
    });
    expect(result).toMatchObject({ status: "warn" });
    expect(result?.message).toContain("5173");
    expect(result?.message).toContain("3478");
    expect(result?.message).toContain("3479");
    expect(result?.fix).toContain("kill");
    expect(result?.fix).toContain("npm run dev:standalone");
  });

  it("names dev:client in the fix — running the client alone is a documented script", () => {
    const result = evaluateOrphanedVite({
      viteUp: true,
      viteConfirmed: true,
      wsUp: false,
      mcpUp: false,
      ...ports,
    });
    expect(result?.fix).toContain("dev:client");
  });

  it("passes when Vite and the backend are both up", () => {
    const result = evaluateOrphanedVite({
      viteUp: true,
      viteConfirmed: true,
      wsUp: true,
      mcpUp: true,
      ...ports,
    });
    expect(result).toMatchObject({ status: "pass" });
  });

  // ── Finding 7: identity a TCP probe cannot support ──
  it("skips rather than naming Vite when /@vite/client did not confirm", () => {
    // Something holds :5173 and the backend is down — the exact shape of the
    // orphan warn — but we never confirmed it is Vite. Must not warn, must
    // not tell the user to kill an unidentified process.
    const result = evaluateOrphanedVite({
      viteUp: true,
      viteConfirmed: false,
      wsUp: false,
      mcpUp: false,
      ...ports,
    });
    expect(result?.status).toBe("skip");
    expect(result?.message).toContain("/@vite/client");
    expect(result?.fix).toBeUndefined();
  });

  it("does not claim Vite is 'running alongside the backend' when unconfirmed", () => {
    const result = evaluateOrphanedVite({
      viteUp: true,
      viteConfirmed: false,
      wsUp: true,
      mcpUp: true,
      ...ports,
    });
    expect(result?.status).toBe("skip");
  });

  // ── Finding 8: partial backend emitted a false green ──
  it("skips (does NOT pass) while the backend is only partially up", () => {
    // Half a backend is not "running alongside the backend" — the ports check
    // warns about that, and this check must not contradict it with a green.
    for (const [wsUp, mcpUp] of [
      [true, false],
      [false, true],
    ] as const) {
      const result = evaluateOrphanedVite({
        viteUp: true,
        viteConfirmed: true,
        wsUp,
        mcpUp,
        ...ports,
      });
      expect(result?.status).toBe("skip");
      expect(result?.message).toContain("partially up");
      expect(result?.data?.reason).toBe("partial-backend");
    }
  });

  it("reports the probed vitePort, not a hardcoded 5173", () => {
    const result = evaluateOrphanedVite({
      viteUp: true,
      viteConfirmed: true,
      wsUp: false,
      mcpUp: false,
      wsPort: 3478,
      mcpPort: 3479,
      vitePort: 6100,
    });
    expect(result?.message).toContain("6100");
    expect(result?.message).not.toContain("5173");
  });
});

describe("dev-repo gating in runDoctor", () => {
  let repoDir: string;
  let cwdSpy: ReturnType<typeof vi.spyOn> | undefined;

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), "tandem-gate-"));
  });

  afterEach(() => {
    cwdSpy?.mockRestore();
    cwdSpy = undefined;
    rmSync(repoDir, { recursive: true, force: true });
  });

  function mockCwd(dir: string): void {
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(dir);
  }

  /**
   * Seed a minimal checkout with a COMPLETE, CONSISTENT lockfile trio.
   *
   * The trio must contain a real `node_modules/*` entry on both sides. The
   * original seed wrote `lock.packages = {"":{...}}` / `hidden.packages = {}`,
   * which compares NOTHING (the drift loop skips the root entry) — so the
   * "passes with a fresh install" test was ratifying the very false-PASS bug
   * this branch is fixing, and the gate test below skipped for an unrelated
   * reason. `name` is a parameter so the same complete seed can stand up a
   * non-tandem cwd: that is what makes the gate test fail when the gate goes.
   *
   * Not marked `dev: true` on purpose — dev entries are NOT exempt from drift
   * (409 of 795 real non-root entries are dev; exempting them would silently
   * stop reporting a missing vitest/biome, the most common real drift).
   */
  function seedRepo(versions: {
    pkg: string;
    lock: string;
    hidden: string;
    name?: string;
    installed?: string;
  }): void {
    const name = versions.name ?? "tandem-editor";
    const installed = versions.installed ?? "2.3.4";
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name, version: versions.pkg }));
    writeFileSync(
      join(repoDir, "package-lock.json"),
      JSON.stringify({
        name,
        version: versions.lock,
        lockfileVersion: 3,
        packages: {
          "": { version: versions.lock },
          "node_modules/foo": { version: "2.3.4" },
        },
      }),
    );
    mkdirSync(join(repoDir, "node_modules"), { recursive: true });
    writeFileSync(
      join(repoDir, "node_modules", ".package-lock.json"),
      JSON.stringify({
        name,
        version: versions.hidden,
        lockfileVersion: 3,
        packages: { "node_modules/foo": { version: installed } },
      }),
    );
  }

  it("skips npm-staleness and orphaned-vite silently in a non-tandem cwd", async () => {
    // An end-user cwd with their OWN project's package.json — the exact case
    // the gate exists for. These two vanish outright; `node-modules` is the
    // one cwd-dependent check that still emits (as a visible skip), because
    // it has shipped ungated since 4654ee08 and a --json consumer has always
    // seen the key. Its own tests are below.
    //
    // Seeded with a COMPLETE, CONSISTENT lockfile trio and a live Vite
    // listener, so both gated checks would produce a result here if the gate
    // were removed. Without that, this test passed with `if (devRepo)`
    // deleted — the checks skipped for unrelated reasons (no lockfiles,
    // nothing on the Vite port) and the gate was never actually exercised.
    seedRepo({ pkg: "9.9.9", lock: "9.9.9", hidden: "9.9.9", name: "someones-app" });
    mockCwd(repoDir);

    await using vite = await fakeViteServer();

    const report = await runDoctor({ vitePort: vite.port });
    const names = report.results.map((res) => res.check);
    expect(names).not.toContain("npm-staleness");
    expect(names).not.toContain("orphaned-vite");
  });

  it("reports npm-staleness in a tandem cwd with the SAME seed — proving the gate is what silences it", async () => {
    // The positive control for the test above. Identical seed, only `name`
    // differs, so the sole reason the checks disappear up there is the gate.
    seedRepo({ pkg: "9.9.9", lock: "9.9.9", hidden: "9.9.9", name: "tandem-editor" });
    mockCwd(repoDir);

    await using vite = await fakeViteServer();

    const report = await runDoctor({ vitePort: vite.port });
    const names = report.results.map((res) => res.check);
    expect(names).toContain("npm-staleness");
    expect(names).toContain("orphaned-vite");
  });

  // ── Finding 6 (gated): the tri-state warn ──
  it("warns dev-repo when package.json exists but cannot be read", async () => {
    writeFileSync(join(repoDir, "package.json"), "{ not json");
    mockCwd(repoDir);

    const report = await runDoctor();
    const result = report.results.find((res) => res.check === "dev-repo");
    expect(result?.status).toBe("warn");
    expect(result?.message).toContain("could not be read");
    // It is the ONLY line the user gets about the other three, so it has to
    // name all of them — the two that vanish AND node-modules, whose own skip
    // message deliberately does not assert which side of the probe it is on.
    expect(result?.message).toContain("node_modules");
    expect(result?.message).toContain("npm-staleness");
    expect(result?.message).toContain("orphaned-Vite");
  });

  it("stays silent about dev-repo in an ordinary end-user cwd", async () => {
    // The false-warn this must never become: an end user with no package.json
    // at all, or someone else's, hears nothing about "the repo".
    mockCwd(repoDir);
    expect((await runDoctor()).results.map((r) => r.check)).not.toContain("dev-repo");

    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "someones-app" }));
    expect((await runDoctor()).results.map((r) => r.check)).not.toContain("dev-repo");
  });

  // ── node_modules is a finding only inside the checkout (#1404 sibling) ──
  //
  // Why this matters, and why the remedy is the harmful half rather than the
  // FAIL: see `checkNodeModules`'s header in src/cli/doctor.ts.
  it("skips node-modules outside the checkout, with no npm install remedy", async () => {
    // No node_modules here, which is exactly what used to produce the FAIL.
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "someones-app" }));
    mockCwd(repoDir);

    const report = await runDoctor();
    const result = report.results.find((res) => res.check === "node-modules");
    // Still REPORTED, not silently gated away — a `--json` consumer that has
    // always seen this key must not have it vanish.
    expect(result).toBeDefined();
    expect(result?.status).toBe("pass");
    expect(result?.data).toMatchObject({ skipped: true });
    // `fix` is dropped by the human renderer on a pass, so guidance that lands
    // there reaches --json and nobody else. It must not be set at all.
    expect(result?.fix).toBeUndefined();
    expect(result?.message).not.toContain("npm install");
  });

  it("skips node-modules outside the checkout even when node_modules IS present", async () => {
    // The positive half: the gate is the repo probe, not the directory
    // listing. A user whose own project happens to have node_modules must not
    // get a green line claiming Tandem checked something.
    seedRepo({ pkg: "9.9.9", lock: "9.9.9", hidden: "9.9.9", name: "someones-app" });
    mockCwd(repoDir);

    const result = (await runDoctor()).results.find((res) => res.check === "node-modules");
    expect(result?.data).toMatchObject({ skipped: true, reason: "not-checkout" });
  });

  it("still FAILs node-modules inside the checkout — the fix must not neuter the real case", async () => {
    // Tandem checkout, no node_modules: a genuine failure with a remedy that
    // genuinely works. If this ever goes green the fix has gone too far.
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "tandem-editor" }));
    mockCwd(repoDir);

    // A real vitePort: this is the one node-modules test that satisfies the
    // dev-repo gate, so orphaned-vite un-gates too and would otherwise probe
    // the live :5173 of whoever is running the suite.
    const report = await runDoctor({ vitePort: await allocPort() });
    const result = report.results.find((res) => res.check === "node-modules");
    expect(result?.status).toBe("fail");
    expect(result?.fix).toBe("npm install");
  });

  it("lets no cwd-dependent check FAIL from a non-checkout cwd", async () => {
    // The invariant the whole gate exists for, stated once over the constant
    // rather than per check — so a NEW cwd-dependent check that can fail in
    // someone else's directory is caught here even if nobody writes it a test.
    // Seeded so every member has real material to work with: a consistent
    // lockfile trio (npm-staleness), node_modules (node-modules), and someone
    // else's package name (the probe answer that must gate them all).
    seedRepo({ pkg: "9.9.9", lock: "9.9.9", hidden: "9.9.9", name: "someones-app" });
    writeFileSync(join(repoDir, ".mcp.json"), "{ not json");
    mockCwd(repoDir);

    const report = await runDoctor({ vitePort: await allocPort() });
    const failed = report.results
      .filter((res) => res.status === "fail")
      .map((res) => res.check)
      .filter((check) => (CWD_DEPENDENT_CHECKS as readonly string[]).includes(check));
    expect(failed).toEqual([]);
  });

  it("does not claim 'not the checkout' when package.json is unreadable", async () => {
    // `devRepo` collapses "no" and "unreadable", so a boolean gate would print
    // "this is not the tandem-editor checkout" immediately above the dev-repo
    // warning that says it might be — two adjacent lines contradicting each
    // other, with the pass as the false half.
    writeFileSync(join(repoDir, "package.json"), "{ not json");
    mockCwd(repoDir);

    const report = await runDoctor();
    const result = report.results.find((res) => res.check === "node-modules");
    // Assert on `reason`, not prose — the message is free to be reworded.
    expect(result?.data).toMatchObject({ skipped: true, reason: "package-json-unreadable" });
    expect(result?.message).not.toContain("is not the tandem-editor checkout");
    // And the warning it must not contradict is genuinely there.
    expect(report.results.find((res) => res.check === "dev-repo")?.status).toBe("warn");
  });

  // ── Finding 5: absent vs broken lockfiles ──
  it("skips npm-staleness with a reason when the hidden lockfile is absent (fresh clone)", async () => {
    // Fresh clone before `npm install`: must SAY it skipped, must NOT warn.
    writeFileSync(
      join(repoDir, "package.json"),
      JSON.stringify({ name: "tandem-editor", version: "0.2.0" }),
    );
    writeFileSync(
      join(repoDir, "package-lock.json"),
      JSON.stringify({ version: "0.2.0", lockfileVersion: 3, packages: {} }),
    );
    mockCwd(repoDir);

    const report = await runDoctor();
    const result = report.results.find((res) => res.check === "npm-staleness");
    expect(result?.status).toBe("pass");
    expect(result?.message).toContain("skipped");
    expect(result?.message).toContain("not found");
    expect(result?.data?.skipped).toBe(true);
  });

  it("warns (naming the file) when package-lock.json is present but broken", async () => {
    writeFileSync(
      join(repoDir, "package.json"),
      JSON.stringify({ name: "tandem-editor", version: "0.2.0" }),
    );
    // A merge-conflicted lockfile — one of the two findings this check exists
    // for, and one it used to silently swallow as "absent".
    writeFileSync(join(repoDir, "package-lock.json"), "<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> x\n");
    mkdirSync(join(repoDir, "node_modules"), { recursive: true });
    mockCwd(repoDir);

    const report = await runDoctor();
    const result = report.results.find((res) => res.check === "npm-staleness");
    expect(result?.status).toBe("warn");
    expect(result?.message).toContain("package-lock.json");
    expect(result?.message).toContain("not valid JSON");
  });

  it.each([
    ["the JSON literal null", "null"],
    ["a JSON number", "0"],
    ["a JSON array", "[]"],
  ])("never skips SILENTLY when package-lock.json is %s", async (_label, content) => {
    // Parseable JSON, but not a lockfile. The falsy cases are the trap: a
    // `unknown | null` return cannot distinguish "nothing to report" from a
    // file whose content IS null, so this used to bail having recorded
    // nothing at all — a silent skip, the one thing this check must not do.
    writeFileSync(
      join(repoDir, "package.json"),
      JSON.stringify({ name: "tandem-editor", version: "0.2.0" }),
    );
    writeFileSync(join(repoDir, "package-lock.json"), content);
    mkdirSync(join(repoDir, "node_modules"), { recursive: true });
    mockCwd(repoDir);

    const report = await runDoctor();
    const result = report.results.find((res) => res.check === "npm-staleness");
    expect(result).toBeDefined();
    expect(result?.message).toContain("package-lock.json");
  });

  it("does not echo a parse snippet into the warn (doctor output is pasted publicly)", async () => {
    writeFileSync(
      join(repoDir, "package.json"),
      JSON.stringify({ name: "tandem-editor", version: "0.2.0" }),
    );
    writeFileSync(join(repoDir, "package-lock.json"), '{ "authToken": "sk-secret-do-not-leak" ');
    mkdirSync(join(repoDir, "node_modules"), { recursive: true });
    mockCwd(repoDir);

    const report = await runDoctor();
    const result = report.results.find((res) => res.check === "npm-staleness");
    expect(JSON.stringify(result)).not.toContain("sk-secret-do-not-leak");
  });

  it("warns npm-staleness (fix: npm install) in a tandem cwd with a stale lockfile", async () => {
    seedRepo({ pkg: "0.2.0", lock: "0.1.0", hidden: "0.1.0" });
    mockCwd(repoDir);

    const report = await runDoctor();
    const result = report.results.find((res) => res.check === "npm-staleness");
    expect(result).toBeDefined();
    expect(result?.status).toBe("warn");
    expect(result?.fix).toBe("npm install");
  });

  it("passes npm-staleness in a tandem cwd with a fresh install", async () => {
    seedRepo({ pkg: "0.2.0", lock: "0.2.0", hidden: "0.2.0" });
    mockCwd(repoDir);

    const report = await runDoctor();
    const result = report.results.find((res) => res.check === "npm-staleness");
    expect(result).toBeDefined();
    expect(result?.status).toBe("pass");
    // An EARNED pass — not a skip wearing the pass wire status.
    expect(result?.data?.skipped).toBeUndefined();
    expect(result?.message).not.toContain("skipped");
  });

  it("warns npm-staleness when an installed package drifts from the lockfile", async () => {
    // End-to-end through the real file reads, not just the pure function.
    seedRepo({ pkg: "0.2.0", lock: "0.2.0", hidden: "0.2.0", installed: "9.9.9" });
    mockCwd(repoDir);

    const report = await runDoctor();
    const result = report.results.find((res) => res.check === "npm-staleness");
    expect(result?.status).toBe("warn");
    expect(result?.data?.driftCount).toBe(1);
  });
});

// ── Finding 11: orphaned-vite had ZERO integration coverage ──
describe("orphaned-vite integration", () => {
  let repoDir: string;
  let cwdSpy: ReturnType<typeof vi.spyOn> | undefined;

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), "tandem-vite-"));
    writeFileSync(
      join(repoDir, "package.json"),
      JSON.stringify({ name: "tandem-editor", version: "0.2.0" }),
    );
    mkdirSync(join(repoDir, "node_modules"), { recursive: true });
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(repoDir);
  });

  afterEach(() => {
    cwdSpy?.mockRestore();
    cwdSpy = undefined;
    rmSync(repoDir, { recursive: true, force: true });
  });

  it("warns about an orphan when a real Vite server outlives a dead backend", async () => {
    await using vite = await fakeViteServer();
    // Two ports nobody is listening on = the backend is down.
    const wsPort = await allocPort();
    const mcpPort = await allocPort();

    const report = await runDoctor({ wsPort, mcpPort, vitePort: vite.port });
    const result = report.results.find((res) => res.check === "orphaned-vite");
    expect(result?.status).toBe("warn");
    // Ports must be reported against the right service. Transposing the
    // wsPort/mcpPort arguments at the call site left the suite green before
    // this assertion existed.
    expect(result?.message).toContain(String(vite.port));
    expect(result?.message).toContain(`:${wsPort} + :${mcpPort}`);
  });

  it("does not name Vite when the listener on the port is not a Vite server", async () => {
    // A TCP connect proves only that something holds the port. This is the
    // end-user-shaped case: some other dev server on the same port.
    await using notVite = await fakeViteServer({ serveViteClient: false });
    const wsPort = await allocPort();
    const mcpPort = await allocPort();

    const report = await runDoctor({ wsPort, mcpPort, vitePort: notVite.port });
    const result = report.results.find((res) => res.check === "orphaned-vite");
    expect(result?.status).toBe("pass");
    expect(result?.message).toContain("skipped");
    expect(result?.data?.reason).toBe("unconfirmed-vite");
    // Critically: no instruction to kill a process we could not identify.
    expect(result?.fix).toBeUndefined();
  });

  it("reports nothing at all when the Vite port is free", async () => {
    const freePort = await allocPort();
    const report = await runDoctor({ vitePort: freePort });
    expect(report.results.map((res) => res.check)).not.toContain("orphaned-vite");
  });
});

// ── evaluatePushPath ────────────────────────────────────────────────────────
//
// The PUSH path is a different connection from the pull path `hasSession`
// reports, and conflating them is how a user ends up staring at "AI connected"
// while nothing they do reaches Claude. These branches are the user-facing
// output of that distinction, and none of them were covered.

describe("evaluateAbsentChannelEntry", () => {
  // The renderer prints `fix` only when `status !== "pass"`. This check is a
  // PASS, so everything a user is meant to act on has to be in the message —
  // the first version returned a `{message, fix}` pair and its advice went to
  // `--json` and nobody else. Assert on the one string, which is also all the
  // call sites now pass.
  it("carries its guidance in the message, where a pass line is actually printed", () => {
    const msg = evaluateAbsentChannelEntry("~/.claude.json");
    expect(msg).toMatch(/--with-channel-shim/);
    expect(msg).toMatch(/watch/i);
  });

  it("does not send the reader to a command that no longer writes the entry", () => {
    // `tandem setup --apply` alone stopped writing this entry in Track E, so
    // the old remedy changed nothing and read as "your config is broken".
    const msg = evaluateAbsentChannelEntry("~/.claude.json");
    expect(msg).not.toMatch(/setup --apply(?! --with-channel-shim)/);
  });

  it("does not promise the watch outright — it has a host precondition", () => {
    // The `Monitor` tool is behind the remote `tengu_amber_sentinel` gate, so
    // "nothing to install" holds only where the host offers the tool. This line
    // read as an unconditional promise until 2026-08-09. Matching bare /Monitor/
    // rather than /Monitor tool/ on purpose: the capitalised word is the tool's
    // literal name and appears exactly once, so it has the same power to catch a
    // deleted caveat while surviving a reword to "a Monitor capability".
    expect(evaluateAbsentChannelEntry("~/.claude.json")).toMatch(/Monitor/);
  });

  it("points a Monitor-less reader at the shim, the one option that does not need it", () => {
    // Both headline options here read the same remote gate, so a reader without
    // the tool has neither — only the shim, which this line demotes to an aside.
    // Without this, the pass line lists two remedies that can fail together and
    // buries the one that cannot.
    const msg = evaluateAbsentChannelEntry("~/.claude.json");
    expect(msg).toMatch(/shim does not/);
  });

  it("says absence is expected rather than broken, and carries the caller's label", () => {
    expect(evaluateAbsentChannelEntry(".mcp.json")).toMatch(/^\.mcp\.json /);
    expect(evaluateAbsentChannelEntry("~/.claude.json")).toMatch(/^~\/\.claude\.json /);
    expect(evaluateAbsentChannelEntry(".mcp.json")).toMatch(/expected/i);
  });
});

describe("evaluatePushPath", () => {
  it("skips with an explanation when the server reports no push field", () => {
    // Silence would read as a passing check — the troubleshooting entry tells
    // the reader to look for this line.
    for (const absent of [undefined, null, "nope", 42]) {
      const out = evaluatePushPath(absent);
      expect(out?.status).toBe("skip");
      expect(out?.message).toMatch(/older/i);
    }
  });

  it("warns when nothing is attached, and names all three remedies", () => {
    const out = evaluatePushPath({ subscribers: 0, eventCount: 0, lastEventAt: null });
    expect(out?.status).toBe("warn");
    expect(out?.message).toMatch(/not notified/i);
    // All three transports, because `subscribers: 0` cannot say which one is
    // missing. The self-armed watch leads: it is the only one of the three that
    // needs neither an install nor a flag (ADR-049).
    expect(out?.fix).toMatch(/arm a watch/i);
    expect(out?.fix).toMatch(/plugin/i);
    expect(out?.fix).toMatch(/dangerously-load-development-channels/);
    // The shim is opt-in since Track E, so the remedy must say how to register
    // it — naming only the launch flag would send the reader to a flag with no
    // server entry behind it.
    expect(out?.fix).toMatch(/--with-channel-shim/);
    expect(out?.fix).toMatch(/choose one setup route where possible/i);
    expect(out?.fix).toMatch(/plugin[^.]*built-in Monitor[^.]*both automatically/i);
    expect(out?.fix).toMatch(/TaskStop/);
    expect(out?.data).toMatchObject({ subscribers: 0, eventCount: 0 });
  });

  it("qualifies the leading remedy and always names the Monitor-free fallback", () => {
    // The watch leads because it needs no install, but it needs a `Monitor`
    // tool. The shim is the only remedy that avoids every Monitor precondition;
    // the plugin shares the account gate but not the Windows Git Bash one.
    //
    // Asserted as "the sentence naming Monitor also redirects", so a reword of
    // either clause survives while deleting either one fails.
    const out = evaluatePushPath({ subscribers: 0, eventCount: 0, lastEventAt: null });
    expect(out?.fix).toMatch(/Monitor/);

    // Anchored on the sentence that fires when the tool is missing, not on the
    // whole string: "shim" appears further down regardless, as one of the three
    // remedies, so a whole-string match would pass even with the redirect gone.
    const redirect = out?.fix?.split(/(?<=\.)\s+/).find((s) => /has none/i.test(s));
    expect(redirect, "nothing tells the reader what to do when the tool is absent").toBeDefined();
    expect(redirect).toMatch(/shim/i);
    expect(out?.fix, "must warn that the plugin shares the account gate").toMatch(
      /plugin monitor shares (?:that|the) per-account (?:feature )?gate/i,
    );
    // And it must not send them to the path behind the same gate.
    expect(out?.fix).not.toMatch(/use one of the others/i);
  });

  it("names the account gate, and the version only where it is a precondition (#2302)", () => {
    // `tengu_amber_sentinel` is a remote gate: two first-party users on
    // byte-identical builds differ, so "not every Claude Code build exposes it"
    // — the wording this fix once shipped with — sends the reader hunting for an
    // upgrade that cannot help. But Claude Code 2.1.310 added the tool on
    // Bedrock, Vertex and Foundry and with telemetry or nonessential traffic
    // off, so for THAT population upgrading is exactly the fix; "upgrading will
    // not add it" was false for them. The copy names both, scoped.
    const out = evaluatePushPath({ subscribers: 0, eventCount: 0, lastEventAt: null });
    expect(out?.fix).not.toMatch(/Claude Code build/i);
    expect(out?.fix).toMatch(/per account/i);
    expect(out?.fix).toMatch(/Bedrock, Vertex or Foundry[^.]*2\.1\.310/);
    expect(out?.fix).not.toMatch(/upgrading (?:will not|won't|may not) add it/i);
  });

  it("distinguishes the shared account gate from the Monitor-only Git Bash requirement", () => {
    const out = evaluatePushPath({ subscribers: 0, eventCount: 0, lastEventAt: null });

    expect(out?.fix).toMatch(/on Windows it also needs Git Bash/i);
    expect(out?.fix).toMatch(/plugin monitor shares (?:that|the) per-account (?:feature )?gate/i);
    expect(out?.fix).toMatch(/plugin monitor does not require Git Bash on Windows/i);
    expect(out?.fix).toMatch(/PowerShell/i);
  });

  it("names the Bash permission rules, and that the plugin does not follow them (#2388)", () => {
    const fix = evaluatePushPath({ subscribers: 0, eventCount: 0, lastEventAt: null })?.fix;
    expect(fix).toMatch(/permission rule that denies every Bash command removes the tool/i);
    expect(fix).toMatch(/asks about every Bash command prompts you/i);
    expect(fix).toMatch(/plugin monitor[^.]*Bash permission rules do not affect it/i);
    // A denied Bash rule removes the tool but not the plugin, so "both need that
    // tool" sent such a reader past the route that works.
    expect(evaluateAbsentChannelEntry("~/.claude.json")).not.toMatch(/both need that tool/i);
  });

  it("passes without alarm when attached but nothing delivered yet", () => {
    const out = evaluatePushPath({ subscribers: 2, eventCount: 0, lastEventAt: null });
    expect(out?.status).toBe("pass");
    // Expected in Solo (the Solo filter sits above the heartbeat) and before any
    // edit — must not read as a fault.
    expect(out?.message).toMatch(/Solo/);
    expect(out?.message).toMatch(/NOT that this Claude session is covered/);
    expect(out?.data).toMatchObject({ subscribers: 2, eventCount: 0 });
  });

  it("reports elapsed time without claiming Claude saw anything", () => {
    const out = evaluatePushPath({
      subscribers: 1,
      eventCount: 7,
      lastEventAt: Date.now() - 41_000,
    });
    expect(out?.status).toBe("pass");
    expect(out?.message).toMatch(/4[01]s ago/);
    // The load-bearing disclaimer: an attached consumer may be inert.
    expect(out?.message).toMatch(/NOT that this Claude session is covered/);
    expect(out?.message).toMatch(/or saw them/);
  });

  it("tolerates a malformed push object rather than throwing", () => {
    const out = evaluatePushPath({ subscribers: "three", eventCount: null });
    expect(out?.status).toBe("warn"); // unparseable count falls back to 0 = nothing attached
    expect(out?.data).toMatchObject({ subscribers: 0, eventCount: 0 });
  });
});

/**
 * The Tandem plugin check.
 *
 * Two live field hazards, both reported by the same macOS tester: the plugin's
 * monitor exits 127 when Node is not on the PATH the client inherits, and the
 * plugin's MCP servers duplicate the ones setup writes. Nothing in a published
 * static manifest can fix either, so naming them is the whole remedy available.
 *
 * The tester saw the 127 in EVERY session, which is what made it a field
 * report rather than a footnote; #1354 narrowed that to sessions that actually
 * dispatched the Tandem skill (`on-skill-invoke` replaced `when: "always"`).
 * The check itself is unchanged — in an armed session it still fails every
 * time — but do not re-derive "every session" from this docblock.
 */
/** A raw ESC, built rather than typed — an escape byte in source is invisible. */
const ESC = String.fromCharCode(27);

/** The #2192 inputs at their "nothing known" values, so a case opts in to them. */
const PLUGIN_UNKNOWN = {
  wizardChannelEntry: false,
  readPluginRegistry: () => null,
  bundledVersion: null,
} as const;

/** A registry thunk holding one user-scope install of `version` (or nothing). */
const registryWith =
  (version: string | null, key = "tandem@tandem-editor") =>
  (): unknown =>
    version === null ? null : { plugins: { [key]: [{ scope: "user", version }] } };

/** Whether `text` holds any C0 control character or DEL (newline and ESC included). */
const hasControlChar = (text: string): boolean =>
  [...text].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);

/**
 * Every string an outcome carries to a terminal or `/api/diagnostics`, RAW —
 * `data` values are joined, not `JSON.stringify`d, which would escape a
 * newline into two printable characters and hide it from the assertion.
 */
const outcomeText = (
  outcomes: { message: string; fix?: string; data?: Record<string, unknown> }[],
): string =>
  outcomes
    .flatMap((o) => [o.message, o.fix ?? "", ...Object.values(o.data ?? {}).map(String)])
    .join("|");

describe("evaluateTandemPlugin", () => {
  it("says nothing when settings could not be read", () => {
    // Absence is not evidence. A missing or malformed settings file must not
    // be reported as "no plugin".
    expect(
      evaluateTandemPlugin({ ...PLUGIN_UNKNOWN, enabledPlugins: null, wizardTandemEntry: true }),
    ).toEqual([]);
  });

  it("says nothing when no Tandem plugin is enabled", () => {
    expect(
      evaluateTandemPlugin({
        ...PLUGIN_UNKNOWN,
        enabledPlugins: { "other@market": true },
        wizardTandemEntry: true,
      }),
    ).toEqual([]);
  });

  it("does NOT report a deliberately disabled plugin as installed", () => {
    // `false` is common — 20 of 31 entries on the dev machine this was written
    // on. A truthiness check here would nag a user who already opted out.
    expect(
      evaluateTandemPlugin({
        ...PLUGIN_UNKNOWN,
        enabledPlugins: { "tandem@tandem-editor": false },
        wizardTandemEntry: true,
      }),
    ).toEqual([]);
  });

  it("notes the npx dependency when the plugin is enabled, without warning", () => {
    const out = evaluateTandemPlugin({
      ...PLUGIN_UNKNOWN,
      enabledPlugins: { "tandem@tandem-editor": true },
      wizardTandemEntry: false,
    });
    expect(out).toHaveLength(1);
    // `pass`, not `warn`. Registry presence is not evidence the monitor failed
    // — with Node on PATH it starts fine — and `printPushStatus` actively
    // recommends installing this plugin. A permanent warning for following our
    // own advice is a report the user can never clean, so the mechanism lives
    // in `fix` while the status stays honest about what we observed.
    expect(out[0].status).toBe("pass");
    expect(out[0].message).toContain("npx");
    expect(out[0].fix).toContain("exit 127");
    // Names the actual mechanism, not just the symptom.
    expect(out[0].fix).toContain("non-login shell");
    // And the arming precondition (#1354) — a user who never asks for Tandem
    // by name sees no monitor at all, which reads as a broken install unless
    // the fix text says so. This sentence had no coverage of any kind.
    expect(out[0].fix).toContain("Tandem skill");
  });

  it("adds the duplication warning only when a wizard entry also exists", () => {
    const both = evaluateTandemPlugin({
      ...PLUGIN_UNKNOWN,
      enabledPlugins: { "tandem@tandem-editor": true },
      wizardTandemEntry: true,
    });
    expect(both).toHaveLength(2);
    expect(both[1].message).toContain("twice");

    // A plugin-only user has nothing duplicated — one warning, not two.
    const pluginOnly = evaluateTandemPlugin({
      ...PLUGIN_UNKNOWN,
      enabledPlugins: { "tandem@tandem-editor": true },
      wizardTandemEntry: false,
    });
    expect(pluginOnly).toHaveLength(1);
  });

  it("matches any marketplace the plugin was installed from", () => {
    // The install identity is `tandem@<marketplace>`, and a locally-registered
    // marketplace would carry a different name than the published one.
    const out = evaluateTandemPlugin({
      ...PLUGIN_UNKNOWN,
      enabledPlugins: { "tandem@some-local-marketplace": true },
      wizardTandemEntry: false,
    });
    expect(out).toHaveLength(1);
  });

  it("names the marketplace it actually found in the uninstall command", () => {
    // Detection is marketplace-agnostic but the remedy used to hardcode
    // `tandem@tandem-editor`, so a user who registered a local marketplace —
    // the no-git path `docs/spikes/plugin-delivery.md` recommends — was handed
    // a command that errors. Both outcomes carry an uninstall string.
    const out = evaluateTandemPlugin({
      ...PLUGIN_UNKNOWN,
      enabledPlugins: { "tandem@some-local-marketplace": true },
      wizardTandemEntry: true,
    });
    expect(out).toHaveLength(2);
    for (const outcome of out) {
      expect(outcome.fix).toContain("claude plugin uninstall tandem@some-local-marketplace");
      expect(outcome.fix).not.toContain("tandem@tandem-editor");
    }
  });

  it("still names the uninstall remedy on the duplication warn (#1811)", () => {
    // #1811's first half claims doctor documents the double toolset with no
    // remedy. It does not: this warn has named `claude plugin uninstall <key>`
    // since before the review baseline. Pinned because #1811 substitutes the
    // finder line this outcome is derived from.
    const out = evaluateTandemPlugin({
      ...PLUGIN_UNKNOWN,
      enabledPlugins: { "tandem@tandem-editor": true },
      wizardTandemEntry: true,
    });
    const warn = out.find((o) => o.status === "warn");
    expect(warn?.message).toContain("twice");
    expect(warn?.fix).toContain("claude plugin uninstall tandem@tandem-editor");
  });

  // #2192: a beta user ran a 0.20.1 plugin against a 0.28.0 server, and nothing
  // in doctor said so — the manifest hard-pins the npm version (#1790).
  it("warns when the installed plugin is older than this build (#2192)", () => {
    const out = evaluateTandemPlugin({
      ...PLUGIN_UNKNOWN,
      enabledPlugins: { "tandem@tandem-editor": true },
      wizardTandemEntry: false,
      readPluginRegistry: registryWith("0.20.1"),
      bundledVersion: "0.28.0",
    });
    const warn = out.find((o) => o.status === "warn");
    expect(warn?.message).toContain("tandem-editor@0.20.1");
    expect(warn?.message).toContain("0.28.0");
    expect(warn?.fix).toContain("claude plugin uninstall tandem@tandem-editor");
    expect(warn?.data).toEqual({ installedPluginVersion: "0.20.1", bundledVersion: "0.28.0" });
  });

  it.each([
    ["the same version", "0.28.0", "0.28.0"],
    ["a newer plugin", "0.29.0", "0.28.0"],
    // Unknown is not evidence: a registry we could not read, or tsx/vitest
    // with no bundled version, must not produce a warning.
    ["an unknown plugin version", null, "0.28.0"],
    ["an unknown bundled version", "0.20.1", null],
  ])("does not warn on version for %s", (_label, installed, bundled) => {
    const out = evaluateTandemPlugin({
      ...PLUGIN_UNKNOWN,
      enabledPlugins: { "tandem@tandem-editor": true },
      wizardTandemEntry: false,
      readPluginRegistry: registryWith(installed),
      bundledVersion: bundled,
    });
    expect(out.filter((o) => o.status === "warn")).toEqual([]);
  });

  it("compares versions numerically, not as strings", () => {
    // "0.9.0" > "0.10.0" as strings; numerically it is older.
    const out = evaluateTandemPlugin({
      ...PLUGIN_UNKNOWN,
      enabledPlugins: { "tandem@tandem-editor": true },
      wizardTandemEntry: false,
      readPluginRegistry: registryWith("0.9.0"),
      bundledVersion: "0.10.0",
    });
    expect(out.some((o) => o.status === "warn")).toBe(true);
  });

  it("names the duplicated channel shim only when ~/.claude.json has one (#2192)", () => {
    const withChannel = evaluateTandemPlugin({
      ...PLUGIN_UNKNOWN,
      enabledPlugins: { "tandem@tandem-editor": true },
      wizardTandemEntry: true,
      wizardChannelEntry: true,
    });
    expect(withChannel.find((o) => o.status === "warn")?.fix).toContain("tandem-channel");

    const without = evaluateTandemPlugin({
      ...PLUGIN_UNKNOWN,
      enabledPlugins: { "tandem@tandem-editor": true },
      wizardTandemEntry: true,
    });
    expect(without.find((o) => o.status === "warn")?.fix).not.toContain("tandem-channel");
  });

  // PR #2225 review: the registry is a file other programs write, and the old
  // prefix-only version test let anything after a leading `x.y.z` through to
  // the message, the fix and `data`.
  it.each([
    ["a newline", "0.20.1\nInjected line"],
    ["an ANSI escape", `0.20.1${ESC}[31mred`],
    ["an over-long (but SemVer-shaped) version", `0.20.1-${"a".repeat(64)}`],
  ])("prints no version carrying %s, and raises no version warning", (_label, version) => {
    const out = evaluateTandemPlugin({
      ...PLUGIN_UNKNOWN,
      enabledPlugins: { "tandem@tandem-editor": true },
      wizardTandemEntry: true,
      wizardChannelEntry: true,
      readPluginRegistry: registryWith(version),
      bundledVersion: "0.28.0",
    });
    expect(out.some((o) => o.data !== undefined)).toBe(false);
    const text = outcomeText(out);
    expect(hasControlChar(text)).toBe(false);
    expect(text).not.toContain("Injected");
    expect(text).not.toContain("a".repeat(64));
  });

  it("does not let an invalid install mask a valid older one (PR #2225 review)", () => {
    // Validation runs BEFORE the oldest is chosen. Choosing first would pick
    // the malformed `0.1.0…` and then discard it, leaving the real 0.20.1
    // install unreported.
    const out = evaluateTandemPlugin({
      ...PLUGIN_UNKNOWN,
      enabledPlugins: { "tandem@tandem-editor": true },
      wizardTandemEntry: false,
      readPluginRegistry: () => ({
        plugins: {
          "tandem@tandem-editor": [
            { scope: "user", version: `0.1.0${ESC}[31m` },
            { scope: "user", version: "0.20.1" },
          ],
        },
      }),
      bundledVersion: "0.28.0",
    });
    expect(out.find((o) => o.status === "warn")?.data).toEqual({
      installedPluginVersion: "0.20.1",
      bundledVersion: "0.28.0",
    });
  });

  it.each([
    ["a newline", "tandem@bad\nname"],
    ["an ANSI escape", `tandem@${ESC}[31mred`],
    ["an over-long suffix", `tandem@${"a".repeat(65)}`],
  ])(
    "still reports a plugin whose key carries %s, without printing the key (PR #2225 review)",
    (_label, key) => {
      const out = evaluateTandemPlugin({
        enabledPlugins: { [key]: true },
        wizardTandemEntry: true,
        wizardChannelEntry: true,
        // Looked up by the RAW key, so the version warning still fires.
        readPluginRegistry: registryWith("0.20.1", key),
        bundledVersion: "0.28.0",
      });
      // Detection is unclamped: the plugin is installed, so the report stays.
      expect(out.map((o) => o.status)).toEqual(["pass", "warn", "warn"]);
      expect(hasControlChar(outcomeText(out))).toBe(false);
      for (const outcome of out) {
        expect(outcome.message).not.toContain(key);
        expect(outcome.fix).not.toContain(key);
        // No copy-paste command naming something that is not the key.
        expect(outcome.fix).not.toContain("claude plugin uninstall");
        expect(outcome.fix).toContain(
          "the Tandem plugin (remove it from Claude Code's /plugin menu)",
        );
      }
    },
  );

  it("ignores a stale project-scope install when a user-scope one exists (PR #2225 review)", () => {
    // The enabled key came from the USER settings, so the user-scope install is
    // the one it enables; a project's own install is that project's business.
    const out = evaluateTandemPlugin({
      ...PLUGIN_UNKNOWN,
      enabledPlugins: { "tandem@tandem-editor": true },
      wizardTandemEntry: false,
      readPluginRegistry: () => ({
        plugins: {
          "tandem@tandem-editor": [
            { scope: "user", version: "0.28.0" },
            { scope: "project", version: "0.20.0", projectPath: "/some/old/project" },
          ],
        },
      }),
      bundledVersion: "0.28.0",
    });
    expect(out.filter((o) => o.status === "warn")).toEqual([]);
  });

  // SemVer precedence, prereleases included (PR #2225 review). The triplet
  // alone read an RC as equal to its release.
  it.each([
    ["an RC behind its release", "0.29.0-rc.1", "0.29.0", true],
    ["a release ahead of its RC", "0.29.0", "0.29.0-rc.1", false],
    ["rc.2 behind rc.10 (numeric identifiers)", "0.29.0-rc.2", "0.29.0-rc.10", true],
    ["rc.10 ahead of rc.2", "0.29.0-rc.10", "0.29.0-rc.2", false],
    ["a numeric identifier behind an alphanumeric one", "0.29.0-1", "0.29.0-alpha", true],
    ["a shorter prefix behind the longer list", "0.29.0-alpha", "0.29.0-alpha.1", true],
    ["identical prereleases", "0.29.0-rc.1", "0.29.0-rc.1", false],
    ["build metadata alone", "0.29.0+build.5", "0.29.0", false],
    ["an older triplet with a prerelease", "0.28.0-rc.1", "0.29.0", true],
    ["a newer triplet with a prerelease", "0.30.0-rc.1", "0.29.0", false],
  ])("orders %s", (_label, installed, bundled, warns) => {
    const out = evaluateTandemPlugin({
      ...PLUGIN_UNKNOWN,
      enabledPlugins: { "tandem@tandem-editor": true },
      wizardTandemEntry: false,
      readPluginRegistry: registryWith(installed),
      bundledVersion: bundled,
    });
    expect(out.some((o) => o.status === "warn")).toBe(warns);
  });

  it("reads the registry only once an enabled Tandem plugin is found (PR #2225 review)", () => {
    const readPluginRegistry = vi.fn(() => null);
    for (const enabledPlugins of [null, {}, { "other@x": true }, { "tandem@x": false }]) {
      evaluateTandemPlugin({
        ...PLUGIN_UNKNOWN,
        enabledPlugins,
        wizardTandemEntry: true,
        readPluginRegistry,
        bundledVersion: "0.28.0",
      });
    }
    expect(readPluginRegistry).not.toHaveBeenCalled();

    // And it IS read when one is — otherwise the assertion above proves nothing.
    evaluateTandemPlugin({
      ...PLUGIN_UNKNOWN,
      enabledPlugins: { "tandem@tandem-editor": true },
      wizardTandemEntry: false,
      readPluginRegistry,
      bundledVersion: "0.28.0",
    });
    expect(readPluginRegistry).toHaveBeenCalledTimes(1);
  });
});

describe("pluginVersionFromRegistry (#2192)", () => {
  const KEY = "tandem@tandem-editor";
  it.each([
    [
      "a list of installs",
      { plugins: { [KEY]: [{ scope: "user", version: "0.20.1" }] } },
      "0.20.1",
    ],
    ["a single install object", { plugins: { [KEY]: { version: "0.20.1" } } }, "0.20.1"],
    [
      "the oldest of several installs",
      { plugins: { [KEY]: [{ version: "0.28.0" }, { version: "0.20.1" }] } },
      "0.20.1",
    ],
    // Every unrecognised shape reads as unknown, so a format change fails
    // toward silence rather than a false warning.
    ["a missing key", { plugins: { "other@x": [{ version: "1.0.0" }] } }, null],
    ["no plugins map", { version: 2 }, null],
    ["a non-object registry", "nope", null],
    ["a non-string version", { plugins: { [KEY]: [{ version: 20 }] } }, null],
    ["a non-semver version", { plugins: { [KEY]: [{ version: "unknown" }] } }, null],
    // PR #2225 review: the whole string is validated, not a leading prefix.
    ["a version with a trailing newline", { plugins: { [KEY]: [{ version: "0.20.1\nx" }] } }, null],
    [
      "a version over 64 characters",
      { plugins: { [KEY]: [{ version: `1.0.0-${"a".repeat(59)}` }] } },
      null,
    ],
    [
      "a 64-character version",
      { plugins: { [KEY]: [{ version: `1.0.0-${"a".repeat(58)}` }] } },
      `1.0.0-${"a".repeat(58)}`,
    ],
    [
      "a valid install beside a malformed one",
      { plugins: { [KEY]: [{ version: "0.1.0\nx" }, { version: "0.20.1" }] } },
      "0.20.1",
    ],
    // PR #2225 review: a user-scope install wins over a project-scope one…
    [
      "the user-scope install over an older project-scope one",
      {
        plugins: {
          [KEY]: [
            { scope: "project", version: "0.20.0" },
            { scope: "user", version: "0.28.0" },
          ],
        },
      },
      "0.28.0",
    ],
    // …but with no user-scope install, every install still counts.
    [
      "the oldest when no install is user-scoped",
      {
        plugins: {
          [KEY]: [
            { scope: "project", version: "0.28.0" },
            { scope: "local", version: "0.20.1" },
          ],
        },
      },
      "0.20.1",
    ],
    [
      "the oldest prerelease by SemVer precedence",
      { plugins: { [KEY]: [{ version: "0.29.0-rc.10" }, { version: "0.29.0-rc.2" }] } },
      "0.29.0-rc.2",
    ],
  ])("reads %s", (_label, registry, expected) => {
    expect(pluginVersionFromRegistry(registry, KEY)).toBe(expected);
  });
});

describe("findEnabledTandemPluginKey (#1811)", () => {
  it.each([
    ["an enabled plugin", { "tandem@tandem-editor": true }, "tandem@tandem-editor"],
    // A truthiness check would report a deliberately disabled plugin as installed.
    ["a disabled plugin", { "tandem@x": false }, null],
    ["someone else's plugin", { "other@y": true }, null],
    ["an empty registry", {}, null],
    ["no registry at all", null, null],
    // A hardcoded suffix would miss the local-marketplace path
    // `docs/spikes/plugin-delivery.md` recommends.
    ["a local marketplace", { "tandem@local-marketplace": true }, "tandem@local-marketplace"],
  ])("returns %s", (_label, plugins, expected) => {
    expect(findEnabledTandemPluginKey(plugins)).toBe(expected);
  });

  it.each([
    ["a newline suffix", "tandem@bad\nname"],
    ["an ANSI suffix", `tandem@${ESC}[31mred`],
  ])("is UNCLAMPED and still returns %s", (_label, key) => {
    // The clamp deliberately does NOT live here: `evaluateTandemPlugin` returns
    // [] on an undefined key, so rejecting a suffix here would silence doctor's
    // report of a plugin that is genuinely installed — a regression, not a
    // hardening.
    expect(findEnabledTandemPluginKey({ [key]: true })).toBe(key);
  });
});

describe("detectEnabledTandemPluginKey (#1811)", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tandem-doctor-plugin-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  const writeSettings = (enabledPlugins: Record<string, unknown>) => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins }));
  };

  it("returns the key from ~/.claude/settings.json", () => {
    writeSettings({ "tandem@tandem-editor": true });
    expect(detectEnabledTandemPluginKey()).toBe("tandem@tandem-editor");
  });

  it("returns null when there is no settings file", () => {
    expect(detectEnabledTandemPluginKey()).toBeNull();
  });

  it.each([
    ["a newline suffix", "tandem@bad\nname"],
    ["an ANSI suffix", `tandem@${ESC}[31mred`],
  ])("clamps the key shape and rejects %s", (_label, key) => {
    // This is the only place the clamp is asserted. It reds both a missing
    // clamp and a clamp pushed down into the shared finder — `setup --apply`
    // prints this key into a copy-paste `claude plugin uninstall <key>`.
    writeSettings({ [key]: true });
    expect(detectEnabledTandemPluginKey()).toBeNull();
  });
});

/**
 * The two checks that exist because a beta tester's client could not spawn
 * `npx` and `tandem doctor` had nothing to say about it.
 *
 * Both are deliberately separate from the staleness probe, which returns early
 * on a bare command by design — so before these, the most common broken shape
 * was the one shape no check examined.
 */
describe("evaluateSpawnedEntryCommand", () => {
  it("warns on a bare command, naming the symptom the user actually sees", () => {
    const outcome = evaluateSpawnedEntryCommand(
      { command: "npx", args: ["-y", "tandem-editor@0.21.0", "mcp-stdio"] },
      "tandem",
      "Claude Desktop config",
      () => true,
    );
    expect(outcome?.status).toBe("warn");
    expect(outcome?.message).toContain("npx");
    expect(outcome?.message).toContain("Claude Desktop config");
    // The remedy has to cover BOTH surfaces: the entry Tandem manages (fixable
    // by re-running setup) and the plugin/Cowork ones (not fixable at all).
    expect(outcome?.fix).toContain("tandem setup --apply");
    expect(outcome?.fix).toMatch(/plugin|Cowork/);
  });

  it("stays silent on an absolute command (that is the staleness probe's job)", () => {
    expect(
      evaluateSpawnedEntryCommand(
        { command: "/opt/homebrew/bin/node", args: ["/opt/t/dist/stdio-bridge/index.js"] },
        "tandem",
        "Claude Desktop config",
        () => true,
      ),
    ).toBeNull();
  });

  it("stays silent on an HTTP entry, which spawns nothing", () => {
    expect(
      evaluateSpawnedEntryCommand(
        { type: "http", url: "http://127.0.0.1:3479/mcp" },
        "tandem",
        "~/.claude.json",
        () => true,
      ),
    ).toBeNull();
    expect(evaluateSpawnedEntryCommand(null, "tandem", "~/.claude.json", () => true)).toBeNull();
  });

  it("never echoes the entry's env, which carries the bearer token", () => {
    const outcome = evaluateSpawnedEntryCommand(
      {
        command: "npx",
        args: ["-y", "tandem-editor@0.21.0", "mcp-stdio"],
        env: { TANDEM_AUTH_TOKEN: "supersecrettokenvalue0123456789ab" },
      },
      "tandem",
      "Claude Desktop config",
      () => true,
    );
    // Doctor output reaches /api/diagnostics and the Copy Diagnostics
    // clipboard, i.e. public issues.
    const rendered = `${outcome?.message} ${outcome?.fix}`;
    expect(rendered).not.toContain("supersecrettokenvalue0123456789ab");
    expect(rendered).not.toContain("TANDEM_AUTH_TOKEN");
  });

  // The field report that prompted this: a Tauri-only macOS install, whose
  // Claude Desktop entry still named a bare `npx`, was told to run a command
  // that ships only with the npm package. #1404's doctrine — a remedy that
  // cannot work is worse than no remedy.
  it("prescribes the in-app wizard, not the CLI, when tandem is not launchable", () => {
    const outcome = evaluateSpawnedEntryCommand(
      { command: "npx", args: ["-y", "tandem-editor@0.21.0", "mcp-stdio"] },
      "tandem",
      "Claude Desktop config",
      () => false,
    );
    expect(outcome?.fix).toContain("Settings → AI Assistant");
    expect(outcome?.fix).not.toContain("tandem setup --apply");
    // The unmanaged half is identical either way — a plugin/Cowork entry is
    // beyond both remedies, and dropping that sentence would promise a fix the
    // wizard cannot deliver.
    expect(outcome?.fix).toMatch(/plugin|Cowork/);
  });

  // No default on the parameter: the historical text IS the bug being fixed, so
  // an unthreaded call site must be a compile error rather than a silent
  // prescription of an unrunnable command.
  it("keeps the CLI remedy when tandem IS launchable", () => {
    const entry = { command: "npx", args: ["-y", "tandem-editor@0.21.0", "mcp-stdio"] };
    const outcome = evaluateSpawnedEntryCommand(
      entry,
      "tandem",
      "Claude Desktop config",
      () => true,
    );
    expect(outcome?.fix).toContain("tandem setup --apply");
  });

  // This copy reaches the Copy Diagnostics clipboard and prefilled GitHub issue
  // bodies, and `redactHomePaths` collapses only home and app-data roots — so an
  // install path like /Applications/Tandem.app would survive verbatim.
  it("names a UI location, never a filesystem path", () => {
    const outcome = evaluateSpawnedEntryCommand(
      { command: "npx", args: ["-y", "tandem-editor@0.21.0", "mcp-stdio"] },
      "tandem",
      "Claude Desktop config",
      () => false,
    );
    expect(outcome?.fix).not.toMatch(/[/\\]/);
  });

  // An unmanaged call site must be able to REPLACE the remedy, not append a
  // retraction to it. `.mcp.json` used to lead with "run the wizard / run
  // `tandem setup --apply`" and withdraw it three sentences later; a reader who
  // acts on the first sentence — most of them — runs a command that cannot
  // touch the file.
  describe("bareCommandFix override", () => {
    const overridden = (cliAvailable: () => boolean) =>
      evaluateSpawnedEntryCommand(
        { command: "node", args: ["src/channel/index.ts"] },
        "tandem-channel",
        ".mcp.json",
        cliAvailable,
        "Edit .mcp.json by hand.",
      );

    it("replaces the whole remedy, including the plugin/Cowork half", () => {
      const outcome = overridden(() => true);
      expect(outcome?.fix).toBe("Edit .mcp.json by hand.");
      expect(outcome?.fix).not.toContain("setup --apply");
      expect(outcome?.fix).not.toMatch(/plugin|Cowork/);
    });

    it("still names the diagnosis — only the fix is overridable", () => {
      expect(overridden(() => true)?.message).toContain("bare command");
    });

    it("does not consult cliAvailable, whose answer it would discard", () => {
      let calls = 0;
      overridden(() => {
        calls++;
        return true;
      });
      // Not a micro-optimisation: `isOnPath` walks every PATH directory, and
      // this runs inside `/api/diagnostics`, a request path.
      expect(calls).toBe(0);
    });
  });
});

// The bug this suite exists for, reproduced from a real field report: a
// Tauri-only macOS install whose Claude Desktop entry named a bare `npx`. The
// restart caveat was concatenated into the *stale absolute path* remedy at the
// single call site, so the **bare-command** branch — the most common broken
// shape, and the one the user actually hit — silently dropped it. They were told
// to fix a file and not told the fix could not take effect until they restarted
// the client. Driving the real check against a real file is the only thing that
// catches a wiring defect like this; a test of the pure composer passed
// throughout.
describe("desktop-mcp-config remedies reach both branches", () => {
  let home: string;

  // Derived from the production helper rather than re-spelling its three-branch
  // layout. `tests/cli/setup.test.ts` deliberately hand-spells the same switch,
  // on the grounds that an expectation derived from the code under test cannot
  // fail — but that exemption is about asserting on PATHS. These tests assert on
  // remedy TEXT, and doctor reaches the file through this very helper, so a
  // second copy here could only ever drift away from the code path being tested.
  const writeDesktopConfig = (tandem: unknown): void => {
    const configPath = claudeDesktopConfigPath({ homeOverride: home });
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ mcpServers: { tandem } }, null, 2));
  };

  // Return type inferred from `report.results` on purpose: the hand-written
  // subset that used to sit here had drifted and no longer named `message`,
  // which nothing caught while `tests/` was outside every tsconfig.
  const desktopResult = async () => {
    const report = await runDoctor({ homeOverride: home });
    return report.results.find((x) => x.check === "desktop-mcp-config" && x.status === "warn");
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tandem-doctor-home-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("carries the restart caveat on a BARE-command entry", async () => {
    writeDesktopConfig({
      command: "npx",
      args: ["-y", "tandem-editor@0.21.0", "mcp-stdio"],
      env: { TANDEM_URL: "http://127.0.0.1:3479" },
    });

    const warn = await desktopResult();
    expect(warn?.fix).toContain("Restart Claude Desktop");
    // Same run, same fixture: the entry's own symptom still gets named...
    expect(warn?.fix).toMatch(/plugin|Cowork/);
    // ...and the join does not double the punctuation. Both were found by
    // reading real `tandem doctor` output, not by an assertion.
    expect(warn?.fix).not.toContain("..");
  });

  it("carries the restart caveat on a STALE absolute-path entry", async () => {
    writeDesktopConfig({
      command: join(home, "gone", "node"),
      args: [join(home, "gone", "dist", "stdio-bridge", "index.js")],
    });

    const warn = await desktopResult();
    expect(warn?.fix).toContain("Restart Claude Desktop");
  });

  // The two branches below reach NO entry at all, so they never touch
  // `reportEntryCommand` — which is exactly how the first version of this fix
  // missed them. They are not edge cases: "no tandem entry" is the state every
  // fresh desktop install is in before the wizard has ever run, i.e. the most
  // common way to arrive at this check.
  it("carries the restart caveat when there is no tandem entry at all", async () => {
    const configPath = claudeDesktopConfigPath({ homeOverride: home });
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ mcpServers: {} }, null, 2));

    const warn = await desktopResult();
    expect(warn?.message).toContain("not registered");
    expect(warn?.fix).toContain("Restart Claude Desktop");
    expect(warn?.fix).not.toContain("..");
  });

  it("carries the restart caveat when the config is unreadable JSON", async () => {
    const configPath = claudeDesktopConfigPath({ homeOverride: home });
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, "{ not json");

    const warn = await desktopResult();
    expect(warn?.fix).toContain("Restart Claude Desktop");
    expect(warn?.fix).not.toContain("..");
    // The parse detail must stay out: V8 SyntaxErrors quote the source, and
    // this file holds `env.TANDEM_AUTH_TOKEN`.
    expect(warn?.message).not.toContain("not json");
  });

  it("treats an EMPTY desktop config as unregistered, not as unreadable", async () => {
    // Round-2 review of #1802: `applyConfig` starts fresh on a zero-byte file,
    // so "Tandem will not rewrite a config it could not read" is false of it
    // and drops the one command that fixes it.
    const configPath = claudeDesktopConfigPath({ homeOverride: home });
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, "");

    const warn = await desktopResult();
    expect(warn?.message).toContain("not registered");
    expect(warn?.fix).toContain("Restart Claude Desktop");
    expect(warn?.fix).not.toContain("will not rewrite");
  });

  it("does not report a BOM-prefixed but valid desktop config as unreadable", async () => {
    const configPath = claudeDesktopConfigPath({ homeOverride: home });
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(
      configPath,
      `﻿${JSON.stringify({ mcpServers: { tandem: { type: "http", url: "http://127.0.0.1:3479/mcp" } } })}`,
    );

    const report = await runDoctor({ homeOverride: home });
    const entry = report.results.find((x) => x.check === "desktop-mcp-config");
    expect(entry?.status).toBe("pass");
    expect(entry?.message).toContain("tandem registered");
  });
});

// Three wiring gaps found in review: `checkUserMcpConfig` (~/.claude.json),
// `checkMcpJson`'s override object, and `brokenFileFix`'s four branches had
// zero test coverage of the REAL call sites, only of the underlying helpers
// in isolation — exactly the class of bug `desktop-mcp-config remedies reach
// both branches` above exists to catch for the desktop-config twin. Reverting
// each of these three sites to its pre-fix shape (verified by hand during
// review) left the rest of the suite green, which is what made them worth
// closing.
describe("checkUserMcpConfig wiring (~/.claude.json)", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tandem-doctor-usermcp-"));
    vi.stubEnv("HOME", home);
    // Both, so the specs are machine-independent on Windows, where `homedir()`
    // reads USERPROFILE (#1807).
    vi.stubEnv("USERPROFILE", home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  // Inferred, for the same reason as `desktopResult` above.
  const userMcpResult = async () => {
    const report = await runDoctor();
    return report.results.find((x) => x.check === "user-mcp-config" && x.status === "warn");
  };

  it("does not produce a dangling clause when ~/.claude.json is malformed JSON", async () => {
    writeFileSync(claudeCodeConfigPath({ homeOverride: home }), "{ not json");

    const warn = await userMcpResult();
    // The bug this closes: `${setupApplyRemedy(false)} — that rewrites it`
    // renders "...not the desktop app.) — that rewrites it", a dangling
    // clause after an already-finished sentence.
    expect(warn?.fix).not.toContain("..");
    // Since #1802 `applyConfig` refuses this exact input rather than backing
    // it up and rewriting, so the old promise is false in both halves.
    expect(warn?.fix).not.toContain("backs the file up");
    expect(warn?.fix).toContain("Tandem will not rewrite a config it cannot read as one.");
    // And `setup --apply` routes to that same refusal, so prescribing it here
    // would be a dead-end fix line for the condition being reported.
    expect(warn?.fix).not.toMatch(/setup --apply/);
  });

  it("does not call a parseable non-object ~/.claude.json invalid JSON", async () => {
    // Round-3 review. `readClaudeConfig` routes a non-object root into the same
    // `malformed` arm as a syntax error, and the arm asserted "is not valid
    // JSON" about a file whose JSON is perfectly valid — sending the user to
    // hunt a syntax error that is not there. `applyConfig`'s shape gate refuses
    // this same input, so the refusal is right; only the sentence was wrong.
    writeFileSync(claudeCodeConfigPath({ homeOverride: home }), "[]");

    const warn = await userMcpResult();
    expect(warn?.message).not.toContain("not valid JSON");
    expect(warn?.message).toContain("JSON object");
    // Still a refusal, so still no dead-end remedy.
    expect(warn?.fix).not.toMatch(/setup --apply/);
  });

  it("prescribes setup --apply for an EMPTY ~/.claude.json", async () => {
    // Round-2 review of #1802. `readClaudeConfig` had no emptiness screen, so a
    // crash-truncated (zero-byte) config landed on the malformed arm and was
    // told "Tandem will not rewrite a config it cannot parse" — while
    // `applyConfig` starts fresh on exactly this input, i.e. `setup --apply`
    // resolves it outright. The user was sent to hand-edit a file with no
    // content in it.
    writeFileSync(claudeCodeConfigPath({ homeOverride: home }), "");

    const warn = await userMcpResult();
    expect(warn?.message).toContain("empty");
    expect(warn?.fix).toMatch(/setup --apply|wizard/);
    expect(warn?.fix).not.toContain("will not rewrite");
    // Not folded into the absent branch: the file is right there.
    expect(warn?.message).not.toContain("not found");
  });

  it("does not report a BOM-prefixed but valid ~/.claude.json as broken", async () => {
    // The other side of the same screen. `applyConfig` strips U+FEFF and
    // rewrites this file happily, so any refusal wording about it is false.
    writeFileSync(
      claudeCodeConfigPath({ homeOverride: home }),
      `﻿${JSON.stringify({ mcpServers: { tandem: { type: "http", url: "http://127.0.0.1:3479/mcp" } } })}`,
    );

    const report = await runDoctor();
    const entry = report.results.find((x) => x.check === "user-mcp-config");
    // Read fine: what is reported is the entry's shape (#2358 PR 2b), never a
    // parse or emptiness complaint.
    expect(entry?.message).toContain("older direct-HTTP entry");
    expect(entry?.message).not.toMatch(/JSON|empty|not found/);
  });

  it("still names a fallback when ~/.claude.json does not exist at all", async () => {
    // No file written — home is a fresh empty temp dir.
    const warn = await userMcpResult();
    expect(warn?.message).toContain("not found");
    expect(warn?.fix).toContain("project-local .mcp.json");
    expect(warn?.fix).not.toContain("..");
  });

  // #1807 — the user level passed on key presence alone while its
  // project-level twin validated the same entry, so a leftover install read
  // green in the file Claude Code actually consults.
  describe("validates the tandem entry, not just its presence (#1807)", () => {
    const writeEntry = (tandem: unknown) => {
      writeFileSync(
        claudeCodeConfigPath({ homeOverride: home }),
        JSON.stringify({ mcpServers: { tandem } }),
      );
    };

    /** Every `user-mcp-config` outcome, stringified — `fix` and `data` too. */
    const userMcpAll = async (opts: Parameters<typeof runDoctor>[0] = {}) => {
      const report = await runDoctor(opts);
      return report.results.filter((x) => x.check === "user-mcp-config");
    };

    it("warns on a stdio type, naming the computed pathHasMcp", async () => {
      writeEntry({ type: "stdio", url: "http://127.0.0.1:3479/mcp" });

      const warn = await userMcpResult();
      expect(warn?.message).toContain("type=stdio");
      // Computed, not a hardcoded `false`: the path really does carry /mcp.
      expect(warn?.message).toContain("pathHasMcp=true");
    });

    // Round-2 review. This arm fires precisely when `type` is NOT enum-shaped,
    // so echoing it verbatim was echoing arbitrary JSON text from disk into a
    // terminal, into `/api/diagnostics`, and from there into a PUBLIC
    // Report-a-bug prefill. `\r\x1b[2K` repaints doctor's own warn as a pass;
    // a bare `\n` forges a second result line.
    it("clamps a control-byte type instead of echoing it", async () => {
      const hostile = "\u001b[2K\r  \u001b[32m ok \u001b[0m tandem registered in ~/.claude.json\nx";
      writeEntry({ type: hostile, url: "http://127.0.0.1:3479/mcp" });

      const warn = await userMcpResult();
      expect(warn?.message).toContain("type=(unexpected)");
      expect(warn?.message).not.toContain(String.fromCharCode(27));
      expect(warn?.message).not.toContain("\n");
      // And nothing repainted itself as the pass line.
      expect(
        (await userMcpAll()).some((x) => x.message === "tandem registered in ~/.claude.json"),
      ).toBe(false);
    });

    it("reports a missing type as (none), not the string undefined", async () => {
      writeEntry({ url: "http://127.0.0.1:3479/mcp" });

      const warn = await userMcpResult();
      expect(warn?.message).toContain("type=(none)");
      expect(warn?.message).not.toContain("undefined");
    });

    it("warns on a url with no /mcp path, without echoing the url", async () => {
      writeEntry({ type: "http", url: "http://127.0.0.1:3479/" });

      const warn = await userMcpResult();
      expect(warn?.message).toContain("pathHasMcp=false");
      expect(warn?.message).not.toContain("http://127.0.0.1:3479/");
    });

    // Round-3 review. Every other arm passes on this entry — type is "http",
    // the path carries /mcp, the host is loopback, the port is right — but
    // Tandem's MCP server is plaintext HTTP, so Claude Code's TLS handshake
    // fails and no `tandem_*` tool ever appears. Certifying it green is the
    // #1807 defect itself: a pass in the file Claude Code consults while
    // Claude Code cannot connect.
    it.each([
      ["https", "https://127.0.0.1:3479/mcp"],
      ["ws", "ws://127.0.0.1:3479/mcp"],
    ])("warns on the %s scheme, which the MCP server does not speak", async (scheme, url) => {
      writeEntry({ type: "http", url });

      const warn = await userMcpResult();
      expect(warn?.message).toContain(`scheme=${scheme}`);
      // Named, because `type=http, pathHasMcp=true` alone tells the reader
      // nothing they can act on — but nothing else about the url is.
      expect(JSON.stringify(await userMcpAll())).not.toContain("127.0.0.1:3479");
      // Here `setup --apply` IS the remedy: `buildMcpEntries` writes `http://`.
      expect(warn?.fix).toBeTruthy();
    });

    it("reports the scheme as (unparsable) when the url will not parse", async () => {
      writeEntry({ type: "http", url: "not a url" });

      const warn = await userMcpResult();
      expect(warn?.message).toContain("scheme=(unparsable)");
      expect(warn?.message).toContain("pathHasMcp=(unparsable)");
    });

    it("warns on a port that disagrees with the probed MCP port, with a remedy that works", async () => {
      writeEntry({ type: "http", url: "http://127.0.0.1:9999/mcp" });

      const warn = await userMcpResult();
      expect(warn?.message).toContain("9999");
      expect(warn?.message).toContain("3479");
      // `setup --apply` rewrites the same hardcoded 3479, so prescribing it
      // here would be a dead-end fix line for the condition being reported.
      expect(warn?.fix).not.toMatch(/setup --apply/);
    });

    // The one shape a green verdict would be worst on: right type, right
    // path, right port, someone else's machine. Claude Code would send every
    // `tandem_*` call — `tandem_getTextContent` output, `tandem_edit` payloads
    // — to that host.
    it.each([
      ["a remote host on the expected port", "http://attacker.example:3479/mcp"],
      ["a LAN address", "http://192.168.1.9:3479/mcp"],
    ])("warns on %s", async (_label, url) => {
      writeEntry({ type: "http", url });

      const warn = await userMcpResult();
      expect(warn?.message).toContain("non-loopback host");
      // History: "loopback-only" was false under `TANDEM_BIND_HOST`
      // while the LAN bind was supported, so a user who deliberately bound to the LAN
      // and pointed `~/.claude.json` at that IP was told to break a working
      // setup, and both strings carried a TANDEM_BIND_HOST condition. ADR-056
      // refuses that bind at server start, so no release build serves this url
      // and the remedy is unconditional; the re-enable checklist restores the
      // condition. "loopback-only" stays banned.
      expect(warn?.message).toContain("listens on this computer only");
      expect(warn?.message).not.toContain("loopback-only");
      expect(warn?.message).not.toContain("TANDEM_BIND_HOST");
      expect(warn?.fix).toMatch(/^Edit the tandem entry's url in /);
      expect(warn?.fix).toContain("127.0.0.1:3479");
      // Names the shape, not the hostname: this message rides the same
      // redaction rule as the rest, and the fix must not be the dead-end
      // `setup --apply` (it rewrites the DEFAULT port).
      expect(JSON.stringify(await userMcpAll())).not.toContain(new URL(url).hostname);
      expect(warn?.fix).not.toMatch(/setup --apply/);
    });

    // Round-2 review. `tauri.localhost` was in the loopback host set on the
    // grounds that the desktop WebView's origin is that name — but this arm
    // decides reachability. `server.ts` allowlists that host only when a LAN
    // IP resolved; on a default loopback bind the SDK's own
    // `localhostHostValidation()` answers every `/mcp` request carrying
    // `Host: tauri.localhost` with 403. Certifying it green is exactly the
    // #1807 defect the arm exists to prevent.
    it("warns on the Tauri WebView hostname, which the MCP server 403s", async () => {
      writeEntry({ type: "http", url: "http://tauri.localhost:3479/mcp" });

      const warn = await userMcpResult();
      expect(warn?.message).toContain("non-loopback host");
      expect(JSON.stringify(await userMcpAll())).not.toContain("tauri.localhost");
    });

    it.each([
      ["127.0.0.1", "http://127.0.0.1:3479/mcp"],
      ["localhost", "http://localhost:3479/mcp"],
      ["bracketed IPv6 loopback", "http://[::1]:3479/mcp"],
    ])("does not call the loopback form %s unexpected or non-loopback", async (_label, url) => {
      // Since #2358 PR 2b no HTTP entry passes outright: Tandem's own shape is
      // "the older direct-HTTP entry", any other "not an entry Tandem wrote".
      // What this pins is unchanged — the #1807 validator accepts all three.
      writeEntry({ type: "http", url });

      const results = await userMcpAll();
      const messages = results.map((x) => x.message).join("\n");
      expect(messages).not.toContain("unexpected config");
      expect(messages).not.toContain("non-loopback");
      expect(messages).toMatch(
        /older direct-HTTP entry|not an entry Tandem wrote|an older Tandem wrote \(on localhost\)/,
      );
    });

    it("names the pre-#686 localhost entry as Tandem's own, not foreign", async () => {
      writeEntry({ type: "http", url: "http://localhost:3479/mcp" });
      const messages = (await userMcpAll()).map((x) => `${x.message} ${x.fix ?? ""}`).join("\n");
      expect(messages).toContain("an older Tandem wrote (on localhost)");
      expect(messages).not.toContain("not an entry Tandem wrote");
    });

    it("names the >16 MiB skip instead of promising a switch that cannot land", async () => {
      writeFileSync(
        claudeCodeConfigPath({ homeOverride: home }),
        JSON.stringify({
          mcpServers: { tandem: { type: "http", url: "http://127.0.0.1:3479/mcp" } },
          projects: "x".repeat(16 * 1024 * 1024),
        }),
      );
      const rows = await userMcpAll();
      const text = rows.map((x) => `${x.message} ${x.fix ?? ""}`).join("\n");
      expect(text).toContain("is over 16 MiB, so Tandem will not rewrite it");
      expect(text).toContain("too large to rewrite");
      expect(text).not.toContain("it switches this entry when it starts");
    });

    it("a foreign entry carries the cost of keeping it (design §3.6)", async () => {
      writeEntry({ type: "http", url: "http://127.0.0.1:3479/mcp", headers: { "X-Mine": "1" } });
      const row = (await userMcpAll()).find((x) => x.message.includes("not an entry Tandem wrote"));
      expect(row?.fix).toContain("can't tell which Claude Code session is calling");
      expect(row?.fix).toContain("separate connection from the plugin's");
      expect(row?.fix).toContain("this discards your edits");
    });

    it.each([
      ["userinfo and a query token", "http://tok:s3cret@example.invalid:9999/mcp?key=abc"],
      ["a secret path segment", "http://example.invalid:9999/mcp/s3cret"],
    ])("never echoes the url (%s)", async (_label, url) => {
      writeEntry({ type: "http", url });

      const results = await userMcpAll();
      const serialized = JSON.stringify(results);
      expect(results.some((x) => x.status === "warn")).toBe(true);
      expect(serialized).not.toContain("s3cret");
      expect(serialized).not.toContain("key=abc");
      expect(serialized).not.toContain(url);
    });

    it("leaves a foreign stdio (command) entry alone, names it, and still runs reportEntryCommand", async () => {
      writeEntry({ command: "/abs/node", args: [] });

      const results = await userMcpAll();
      expect(results.some((x) => x.message.includes("not an entry Tandem wrote"))).toBe(true);
      expect(results.some((x) => x.message.includes("unexpected config"))).toBe(false);
      // reportEntryCommand's own outcome still appears alongside it.
      expect(results.length).toBeGreaterThan(1);
    });

    it("says nothing about a url it will not migrate (userinfo, query)", async () => {
      const url = "http://tok:s3cret@127.0.0.1:3479/mcp?key=abc";
      writeEntry({ type: "http", url });

      const results = await userMcpAll();
      const serialized = JSON.stringify(results);
      expect(results.some((x) => x.message.includes("not an entry Tandem wrote"))).toBe(true);
      expect(serialized).not.toContain("s3cret");
      expect(serialized).not.toContain("key=abc");
      expect(serialized).not.toContain(url);
    });

    it("warns on Tandem's own direct-HTTP entry (#2358 PR 2b)", async () => {
      writeEntry({ type: "http", url: "http://127.0.0.1:3479/mcp" });

      const results = await userMcpAll({ claudeCodeBridgeVerdict: async () => "bridge" });
      const warn = results.find((x) => x.status === "warn");
      expect(warn?.message).toContain("older direct-HTTP entry");
      expect(warn?.fix).toContain("Restart Tandem");
    });

    it("compares against the probed MCP port, not a hardcoded 3479", async () => {
      writeEntry({ type: "http", url: "http://127.0.0.1:3479/mcp" });

      const results = await userMcpAll({ mcpPort: 4918 });
      const warn = results.find((x) => x.status === "warn");
      expect(warn?.message).toContain("4918");
    });

    it("treats a port-less url as a mismatch and reports (none)", async () => {
      writeEntry({ type: "http", url: "http://127.0.0.1/mcp" });

      const warn = await userMcpResult();
      expect(warn?.message).toContain("(none)");
      expect(warn?.message).toContain("3479");
      expect(warn?.fix).not.toMatch(/setup --apply/);
    });
  });
});

describe("checkMcpJson wiring (.mcp.json)", () => {
  let repoDir: string;
  let cwdSpy: ReturnType<typeof vi.spyOn> | undefined;

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), "tandem-doctor-mcpjson-"));
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(repoDir);
  });

  afterEach(() => {
    cwdSpy?.mockRestore();
    cwdSpy = undefined;
    rmSync(repoDir, { recursive: true, force: true });
  });

  const mcpJsonResult = async (): Promise<{ status: string; fix?: string } | undefined> => {
    const report = await runDoctor();
    return report.results.find((x) => x.check === "mcp-json" && x.status === "warn");
  };

  it("overrides the default remedy for a bare-command tandem-channel entry", async () => {
    writeFileSync(
      join(repoDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          tandem: { type: "http", url: "http://127.0.0.1:3479/mcp" },
          "tandem-channel": {
            command: "node",
            args: ["src/channel/index.ts"],
            env: { TANDEM_URL: "http://127.0.0.1:3479" },
          },
        },
      }),
    );

    const warn = await mcpJsonResult();
    // The override this call site supplies, not the generic bare-command fix
    // (`setupApplyRemedy(...)`-shaped) that `.claude.json`/desktop-config
    // entries get — a project-local .mcp.json is outside anything those
    // remedies can touch.
    expect(warn?.fix).toContain("Edit .mcp.json and give tandem-channel an absolute path");
    expect(warn?.fix).toContain("not managed by Tandem's startup repair");
  });

  it.each([
    ["unreadable file", () => mkdirSync(join(repoDir, ".mcp.json"))],
    ["invalid JSON", () => writeFileSync(join(repoDir, ".mcp.json"), "{ not json")],
    ["missing mcpServers key", () => writeFileSync(join(repoDir, ".mcp.json"), "{}")],
    [
      "missing tandem entry",
      () => writeFileSync(join(repoDir, ".mcp.json"), JSON.stringify({ mcpServers: {} })),
    ],
  ])("%s gets brokenFileFix, not a hardcoded CLI-only remedy", async (_label, write) => {
    write();

    const warn = await mcpJsonResult();
    expect(warn?.fix).toContain(".mcp.json.example");
    // brokenFileFix routes through setupApplyRemedy rather than hardcoding
    // "tandem setup --apply" — a desktop-only reader has no way to run that.
    expect(warn?.fix).toMatch(/tandem setup --apply|AI Assistant/);
  });
});

describe("setupApplyRemedy", () => {
  it("offers the CLI when it is available", () => {
    expect(setupApplyRemedy(true)).toContain("tandem setup --apply");
  });

  it("offers the wizard when the CLI is not, and still mentions the command", () => {
    const remedy = setupApplyRemedy(false);
    expect(remedy).toContain("Settings → AI Assistant");
    // Mentioned, not prescribed. Probing from the sidecar sees the narrow PATH a
    // GUI launch inherits, so a user who DOES have the npm install can resolve
    // as "absent" — the copy must not tell them their CLI does not exist.
    expect(remedy).toContain("npm package");
  });

  it("never names a filesystem path in either branch", () => {
    expect(setupApplyRemedy(false)).not.toMatch(/[/\\]/);
  });
});

describe("evaluateAppTranslocation", () => {
  // A quarantined .app opened from ~/Downloads runs from a randomized read-only
  // mount that is gone next launch, so `resolveBundledDist` refuses to record a
  // path from it — which is why such an install falls to the bare-npx floor
  // forever. Until now the only trace was invisible sidecar stderr.
  it("warns when the running binary is under an AppTranslocation mount", () => {
    const outcome = evaluateAppTranslocation(
      "/private/var/folders/xy/AppTranslocation/ABC-123/d/Tandem.app/Contents/MacOS/node-sidecar",
    );
    expect(outcome?.status).toBe("warn");
    expect(outcome?.fix).toContain("Applications");
    // The restart caveat belongs here too: moving the app does nothing until
    // Claude Desktop is restarted to re-read the rewritten entry.
    expect(outcome?.fix).toContain("Restart Claude Desktop");
  });

  it("stays silent on an ordinary install", () => {
    expect(
      evaluateAppTranslocation("/Applications/Tandem.app/Contents/MacOS/node-sidecar"),
    ).toBeNull();
    expect(evaluateAppTranslocation("/usr/local/bin/node")).toBeNull();
    expect(evaluateAppTranslocation("C:\\Program Files\\Tandem\\node-sidecar.exe")).toBeNull();
  });

  // Separator-agnostic for the same reason `resolveBundledDist` is: a
  // Windows-shaped fixture is read on Linux in CI.
  it("matches the producer's rule on either separator", () => {
    expect(evaluateAppTranslocation("C:\\x\\AppTranslocation\\y\\node.exe")).not.toBeNull();
  });

  // A directory merely NAMED like the mount is not the mount — the segment match
  // is what the refusal in `resolveBundledDist` uses, so the diagnosis cannot
  // drift from the cause.
  it("does not match a partial segment", () => {
    expect(evaluateAppTranslocation("/opt/MyAppTranslocationTool/bin/node")).toBeNull();
  });
});

describe("evaluateNodeToolchain", () => {
  it("passes WITH the caveat when both resolve — a green tick alone would mislead", () => {
    const outcome = evaluateNodeToolchain({ node: true, npx: true });
    expect(outcome.status).toBe("pass");
    // This is the whole point: doctor reads the PATH of the shell it was
    // launched from, which is not the PATH a GUI-launched client inherits. The
    // tester would have run doctor, seen green, and learned nothing.
    expect(outcome.message).toMatch(/GUI-launched/);
    expect(outcome.message).toMatch(/narrower/);
  });

  it.each([
    [{ node: false, npx: true }, "node"],
    [{ node: true, npx: false }, "npx"],
  ])("warns when %o is missing", (present, expected) => {
    const outcome = evaluateNodeToolchain(present);
    expect(outcome.status).toBe("warn");
    expect(outcome.message).toContain(expected);
  });

  it("names both when neither resolves", () => {
    const outcome = evaluateNodeToolchain({ node: false, npx: false });
    expect(outcome.status).toBe("warn");
    expect(outcome.message).toContain("node and npx");
    expect(outcome.fix).toBeDefined();
  });

  it("never enumerates PATH directories in its output", () => {
    // Same enum-only posture as GET /api/integrations/claude-cli-status (F6):
    // this report is LAN-reachable and must not leak the user's home layout.
    for (const present of [
      { node: true, npx: true },
      { node: false, npx: false },
    ]) {
      const outcome = evaluateNodeToolchain(present);
      expect(`${outcome.message} ${outcome.fix ?? ""}`).not.toContain("/usr/bin");
    }
  });
});

// ── #1442: doctor's Node-version check must agree with the DECLARED floor,
// not just the major number ─────────────────────────────────────────────
describe("evaluateNodeVersion", () => {
  it("passes at the exact declared floor", () => {
    const outcome = evaluateNodeVersion("v22.12.0");
    expect(outcome.status).toBe("pass");
    // Asserted as the WHOLE rendered message, not `toContain("22.12.0")`:
    // at the boundary the input version and the floor are the same string,
    // so a substring check is satisfied by the echoed input alone. Proved,
    // not assumed — reverting the pass text to `(>= 22 required)` left the
    // substring form green.
    expect(outcome.message).toBe("Node.js v22.12.0 (>= 22.12.0 required)");
  });

  it("quotes the declared floor in the pass message rather than echoing the version it was handed", () => {
    // One patch ABOVE the floor, so MIN_NODE_VERSION can only reach the
    // message via the template.
    const outcome = evaluateNodeVersion("v22.12.1");
    expect(outcome.status).toBe("pass");
    expect(outcome.message).toContain(MIN_NODE_VERSION);
  });

  it("warns one patch below the floor — the issue's own headline case", () => {
    // A Node 22.0-22.11 install is exactly what #1442 says slips past a
    // major-only `>= 22` check while failing the declared `engines` floor.
    // It is a WARN, not a fail, and that is a deliberate product choice
    // pinned here so flipping it is a visible test change: see
    // BELOW_FLOOR_STATUS in src/cli/doctor.ts. The floor is a build
    // toolchain floor, such an install runs Tandem, and doctor's exit code
    // keys off `failures` — so exiting 1 here would be a false alarm.
    const outcome = evaluateNodeVersion("v22.11.9");
    expect(outcome.status).toBe("warn");
    // Both fields must cite the real floor: a message citing 22.12.0 next
    // to a fix saying "Install Node.js 22+" is the same wrong-remedy
    // failure the issue reports, one field over.
    expect(outcome.message).toContain("22.12.0");
    expect(outcome.fix).toContain("22.12.0");
  });

  it("does not pass a lower minor with a numerically larger digit (rules out a string-compare comparator)", () => {
    // Lexicographically "9" > "1", so a comparator that string-compares the
    // minor component would wrongly pass this against the "12" floor.
    const outcome = evaluateNodeVersion("v22.9.0");
    expect(outcome.status).toBe("warn");
  });

  it("passes a triple-digit minor above the floor (rules out a string-compare comparator, the other direction)", () => {
    // Lexicographically "100" < "12", so a string-compare comparator would
    // wrongly fail this even though 100 > 12 numerically.
    const outcome = evaluateNodeVersion("v22.100.0");
    expect(outcome.status).toBe("pass");
  });

  it("passes any x.0.0 on a newer major (rules out a conjunctive major>=22 && minor>=12 comparator)", () => {
    const outcome = evaluateNodeVersion("v24.0.0");
    expect(outcome.status).toBe("pass");
  });

  it.each(["v25.0.0-nightly20250101abcdef", "v23.0.0-rc.1"])(
    "parses the leading numeric triplet of a nightly/RC build (%s) rather than failing closed on it",
    (version) => {
      // The parser is prefix-anchored only (no trailing `$`) precisely so a
      // build tag suffix doesn't make an otherwise-current Node version
      // unparseable. Both of these are well above the floor once parsed.
      const outcome = evaluateNodeVersion(version);
      expect(outcome.status).toBe("pass");
    },
  );

  it("fails closed on an unparseable version string (preserves the pre-existing NaN-fails behavior)", () => {
    // Deliberately a `fail` while a parseable below-floor version is only a
    // `warn`: the warn exists because such an install is KNOWN to work, and
    // an unreadable version string is not known to be anything. This also
    // keeps the invariant that nothing in this check became more lenient
    // than the major-only code it replaced.
    const outcome = evaluateNodeVersion("garbage");
    expect(outcome.status).toBe("fail");
  });

  it("still FAILS below the CLI startup guard's floor, where the warn's justification does not hold", () => {
    // The warn band is exactly "runs, but below engines.node". Node 18-21
    // are not in it: src/cli/node-version.ts refuses to start below major
    // 22, so a warn there would report exit 0 on an install that cannot
    // launch Tandem at all. evaluateNodeVersion asks that guard's own
    // predicate rather than keeping a second copy of its floor.
    for (const version of ["v18.0.0", "v20.19.0", "v21.9.9"]) {
      expect(evaluateNodeVersion(version).status, version).toBe("fail");
    }
  });

  it("puts the warn/fail edge exactly at the startup guard's floor", () => {
    expect(evaluateNodeVersion("v21.99.99").status).toBe("fail");
    expect(evaluateNodeVersion("v22.0.0").status).toBe("warn");
  });
});

describe("isNodeVersionSupported / MIN_NODE_VERSION drift guard", () => {
  it("MIN_NODE_VERSION matches package.json's declared engines.node floor", () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf8")) as {
      engines: { node: string };
    };
    expect(pkg.engines.node).toBe(`>=${MIN_NODE_VERSION}`);
  });

  it("MIN_NODE_VERSION is itself judged supported by the comparator", () => {
    // Pins two things the string-equality check above cannot see: a `>` vs
    // `>=` off-by-one exactly at the boundary (isBelowFloor answering true
    // for the floor itself), and MIN_NODE_VERSION set to something the
    // parser cannot read at all — e.g. "twenty-two", where parseNodeVersion
    // returns null and this returns null rather than true.
    // What it does NOT catch, mutation-checked rather than assumed: a bare
    // "24" paired with an equally sloppy engines: ">=24" stays green here,
    // because parseNodeVersion defaults a missing minor/patch to 0 by
    // design (see its docblock). Sloppy-but-parseable is not this guard's
    // job.
    expect(isNodeVersionSupported(MIN_NODE_VERSION)).toBe(true);
  });
});

describe("evaluateNodeSecurity (newest known security floor per line, #2305)", () => {
  // Exact literals, like DEFAULT_NODE_VERSION's pin: a floor bump edits these
  // lines deliberately. tests/scripts/node-sidecar-pin-wiring.test.ts checks the
  // floors against nodejs.org. A fixed `now` keeps the end-of-life branch
  // (ADR-059) from moving these cases as the calendar does.
  const NOW = new Date("2026-12-16T12:00:00Z");

  it.each([
    ["v22.23.5", "22.24.0"],
    ["v22.12.0", "22.24.0"],
    ["v24.2.0", "24.24.0"],
    ["v24.23.0", "24.24.0"],
    ["v26.14.0", "26.15.0"],
  ])("warns on unpatched %s and names its own line's fix, %s", (version, fixed) => {
    const outcome = evaluateNodeSecurity(version, NOW);
    expect(outcome.status).toBe("warn");
    expect(outcome.message).toContain("unpatched");
    expect(outcome.message).toContain(fixed);
    expect(outcome.fix).toContain(fixed);
  });

  it.each(["v22.24.0", "v22.100.0", "v24.24.0", "v24.25.0", "v26.15.0", "v27.0.0", "garbage"])(
    "passes %s (patched, a newer line, or unreadable — node-version fails that one)",
    (version) => {
      expect(evaluateNodeSecurity(version, NOW).status).toBe("pass");
    },
  );
});

describe("evaluateNodeSecurity on end-of-life and prerelease Node (ADR-059)", () => {
  const NOW = new Date("2026-12-16T12:00:00Z");

  it("still points a line neither the floors nor the end-of-life table list at the next fixed line", () => {
    // 21.x: not in the table, so not known to be end-of-life (node-version fails it anyway).
    const outcome = evaluateNodeSecurity("v21.7.3", NOW);
    expect(outcome.status).toBe("warn");
    expect(outcome.message).toContain("no fix");
    expect(outcome.fix).toContain("22.24.0");
  });

  it.each([
    ["v20.19.0", "2026-04-30", "22"],
    ["v23.11.0", "2025-06-01", "24"],
    ["v25.9.0", "2026-06-01", "26"],
  ])(
    "warns that %s is past end of life (%s) and names the next LTS line, %s",
    (version, end, next) => {
      const outcome = evaluateNodeSecurity(version, NOW);
      expect(outcome.status).toBe("warn");
      expect(outcome.message).toContain(`reached end of life on ${end}`);
      expect(outcome.fix).toBe(`Upgrade to Node.js ${next} or later from https://nodejs.org`);
    },
  );

  it("passes a patched 22.x up to the last moment before its end-of-life date, then warns", () => {
    expect(evaluateNodeSecurity("v22.24.0", new Date("2027-04-29T23:59:59Z")).status).toBe("pass");
    const after = evaluateNodeSecurity("v22.24.0", new Date("2027-04-30T00:00:00Z"));
    expect(after.status).toBe("warn");
    expect(after.message).toContain("22.x line reached end of life on 2027-04-30");
    expect(after.fix).toBe("Upgrade to Node.js 24 or later from https://nodejs.org");
  });

  it("names the newest supported LTS line below when no higher line is LTS yet", () => {
    // 25.x ended 2026-06-01; 26.x became LTS only on 2026-10-28.
    const outcome = evaluateNodeSecurity("v25.9.0", new Date("2026-07-01T00:00:00Z"));
    expect(outcome.fix).toBe("Upgrade to Node.js 24 or later from https://nodejs.org");
  });

  it("tells a desktop user on the bundled Node to update Tandem, not to install Node", () => {
    const outcome = evaluateNodeSecurity("v22.24.0", new Date("2027-05-01T00:00:00Z"), true);
    expect(outcome.status).toBe("warn");
    expect(outcome.message).toContain("bundled with Tandem");
    expect(outcome.fix).toBe("Update Tandem to the latest version");
  });

  it("names no line when the table knows no supported LTS line at all", () => {
    const outcome = evaluateNodeSecurity("v26.15.0", new Date("2030-05-01T00:00:00Z"));
    expect(outcome.status).toBe("warn");
    expect(outcome.fix).toBe("Upgrade to a supported Node.js LTS line from https://nodejs.org");
  });

  it.each(["v27.0.0-alpha.1", "v26.0.0-rc.2", "v25.0.0-nightly20250101abcdef"])(
    "warns on the prerelease build %s",
    (version) => {
      const outcome = evaluateNodeSecurity(version, NOW);
      expect(outcome.status).toBe("warn");
      expect(outcome.message).toContain("prerelease");
    },
  );
});

describe("checkNodeVersion wiring (via runDoctor(), not the pure evaluator)", () => {
  // evaluateNodeVersion is directly unit-tested above, but checkNodeVersion
  // reads process.version itself and is not parameterized — a suite that
  // only exercised the pure function would go green even if someone added
  // evaluateNodeVersion and left the old inline `major >= 22` check wired
  // into checkNodeVersion. Forcing process.version through the real
  // runDoctor() harness is what actually proves the wiring, not just the
  // logic.
  let originalDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalDescriptor = Object.getOwnPropertyDescriptor(process, "version");
  });

  afterEach(() => {
    if (originalDescriptor) {
      Object.defineProperty(process, "version", originalDescriptor);
    }
  });

  function setNodeVersion(value: string): void {
    Object.defineProperty(process, "version", { ...originalDescriptor, value, configurable: true });
  }

  it("runDoctor reports an unpatched runtime under node-security as a warn", async () => {
    // A fixed clock: on the real one, 24.x goes end-of-life on 2028-04-30
    // and this would test the EOL branch instead of the floor.
    const now = new Date("2026-12-16T12:00:00Z");
    setNodeVersion("v24.2.0");
    const report = await runDoctor({ now });
    const result = report.results.find((r) => r.check === "node-security");
    expect(result?.status).toBe("warn");
    expect(result?.fix).toContain("24.24.0");
    // A warn, not a fail: the same environment on a patched Node must report
    // the same failure count, so an unpatched runtime never moves the exit code.
    setNodeVersion("v24.24.0");
    const patched = await runDoctor({ now });
    expect(patched.results.find((r) => r.check === "node-security")?.status).toBe("pass");
    expect(report.failures).toBe(patched.failures);
  });

  it("a version above the floor reports the full declared floor, not just the major", async () => {
    setNodeVersion("v22.13.0");
    const report = await runDoctor();
    const result = report.results.find((r) => r.check === "node-version");
    expect(result?.status).toBe("pass");
    expect(result?.message).toContain("22.12.0");
  });

  it("a version below the declared floor but above the old major-only check WARNS, with both message and fix citing 22.12.0", async () => {
    // On master this exact version passes silently (major-only `>= 22`),
    // with a message that can never contain "22.12.0" — this is the
    // load-bearing assertion for #1442. It is reported, and reported with
    // the real floor; see BELOW_FLOOR_STATUS for why it is a warn.
    setNodeVersion("v22.5.0");
    const report = await runDoctor();
    const result = report.results.find((r) => r.check === "node-version");
    expect(result?.status).toBe("warn");
    expect(result?.message).toContain("22.12.0");
    expect(result?.fix).toContain("22.12.0");
    // The status assertion above is the exit-code assertion: runDoctorCli
    // computes `report.failures > 0 ? 1 : 0`, and only `r.fail` increments
    // `failures` — so "warn" is what keeps `tandem doctor` at exit 0 on an
    // install that works.
  });
});

// #1806 — `tandem doctor` ignored TANDEM_PORT / TANDEM_MCP_PORT, so a user who
// moved the server with the documented env vars got "server not running" plus a
// remedy that starts a SECOND instance on the defaults.
describe("resolveDoctorPortsFromEnv (#1806)", () => {
  let home: string;

  beforeEach(() => {
    // The two wiring specs below run the WHOLE doctor, including
    // `checkUserMcpConfig` and `checkTandemPlugin`, which read HOME/USERPROFILE
    // directly — `runDoctorCli` has no `homeOverride` seam. Both variables,
    // because `homedir()` reads USERPROFILE on Windows.
    home = mkdtempSync(join(tmpdir(), "tandem-doctor-ports-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it.each([
    ["an explicit port", { TANDEM_PORT: "4918" }, 4918, 3479],
    ["nothing set", {}, 3478, 3479],
    // The `||` arm — which is why the server's `parseInt(raw || fallback)`
    // spelling matters and `Number(raw)` would not do.
    ["an empty string", { TANDEM_PORT: "" }, 3478, 3479],
    // The server binds 4918abc on 4918; a stricter parser here would re-create
    // the false "not running" for an input the server accepts.
    ["a trailing-garbage port", { TANDEM_PORT: "4918abc" }, 4918, 3479],
    ["an unparseable port", { TANDEM_PORT: "abc" }, 3478, 3479],
    // The probe-side clamp: `listen(0)` is undiagnosable from outside.
    ["zero", { TANDEM_PORT: "0" }, 3478, 3479],
    ["an out-of-range port", { TANDEM_PORT: "70000" }, 3478, 3479],
    ["the MCP override", { TANDEM_MCP_PORT: "4919" }, 3478, 4919],
    ["both overrides", { TANDEM_PORT: "4918", TANDEM_MCP_PORT: "4919" }, 4918, 4919],
  ])("resolves %s", (_label, env, wsPort, mcpPort) => {
    expect(resolveDoctorPortsFromEnv(env as NodeJS.ProcessEnv)).toEqual({ wsPort, mcpPort });
  });

  /**
   * An HTTP listener that answers immediately, NOT a bare `net` server:
   * `runDoctor` runs `checkHealth` whenever the MCP probe succeeds, and
   * `httpGet` waits 3s for a socket that never replies.
   */
  async function listenEphemeral(): Promise<{ port: number; close(): Promise<void> }> {
    const server = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        resolve(typeof addr === "object" && addr ? addr.port : 0);
      });
    });
    return {
      port,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  async function portsMessage(): Promise<string> {
    const chunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      await runDoctorCli({ json: true });
    } finally {
      stdoutSpy.mockRestore();
    }
    const parsed = JSON.parse(chunks.join(""));
    const ports = parsed.results.find((x: { check: string }) => x.check === "ports");
    return String(ports?.message ?? "");
  }

  // Generous budget: these drive the real doctor end to end, including
  // `cliAvailable`'s PATH walk (~335 `statSync` calls) on top of the probes.
  const WIRING_TIMEOUT_MS = timeoutMs(20_000, 60_000);

  it(
    "runDoctorCli probes the TANDEM_PORT the server would bind",
    async () => {
      const listener = await listenEphemeral();
      try {
        vi.stubEnv("TANDEM_PORT", String(listener.port));
        const message = await portsMessage();
        // Word boundaries, never `toContain`: ephemeral ports like 33478 or
        // 34780 contain "3478" and the kernel picks which one we get.
        expect(message).toMatch(new RegExp(String.raw`\b${listener.port}\b`));
        expect(message).not.toMatch(/\b3478\b/);
      } finally {
        await listener.close();
      }
    },
    WIRING_TIMEOUT_MS,
  );

  it(
    "runDoctorCli probes the TANDEM_MCP_PORT the server would bind",
    async () => {
      const listener = await listenEphemeral();
      try {
        vi.stubEnv("TANDEM_MCP_PORT", String(listener.port));
        const message = await portsMessage();
        expect(message).toMatch(new RegExp(String.raw`\b${listener.port}\b`));
        // 3479 must be gone; 3478 is EXPECTED — the ws port is still the
        // default, and `checkPorts` names it in both surviving branches.
        expect(message).not.toMatch(/\b3479\b/);
        expect(message).toMatch(/\b3478\b/);
      } finally {
        await listener.close();
      }
    },
    WIRING_TIMEOUT_MS,
  );
});

describe("describeHealthSession", () => {
  it("reports an active session when one is live", () => {
    expect(describeHealthSession({ hasSession: true, sessionCount: 1 })).toEqual({
      label: "session active",
      warning: null,
    });
  });

  // A client that exited without disconnecting stays listed until reaped.
  it("calls a leftover-only registry a leftover, and warns", () => {
    const out = describeHealthSession({ hasSession: true, sessionCount: 0 });
    expect(out.label).toBe("only a leftover MCP session");
    expect(out.warning).toMatch(/No live MCP session/);
  });

  it("trusts hasSession when the server sends no count", () => {
    expect(describeHealthSession({ hasSession: true }).label).toBe("session active");
  });

  it("warns that nothing has connected when there is no session", () => {
    expect(describeHealthSession({ hasSession: false, sessionCount: 0 })).toEqual({
      label: "no MCP session",
      warning: "No active MCP session — Claude Code hasn't connected yet",
    });
  });
});

// #2358 PR 2b — Claude Code's `tandem` entry is now Tandem's stdio bridge. The
// doctor classifies it with the SAME matcher the boot migration uses, so what it
// promises about the next start is what the next start does, and it never
// offers a setup step that would write the direct-HTTP entry again.
describe("Claude Code's bridge entry (#2358 PR 2b)", () => {
  let home: string;
  let bridgeNode: string;
  let bridgeScript: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tandem-doctor-bridge-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    bridgeNode = join(home, "opt", "node");
    bridgeScript = join(home, "lib", "dist", "stdio-bridge", "index.js");
    mkdirSync(dirname(bridgeNode), { recursive: true });
    mkdirSync(dirname(bridgeScript), { recursive: true });
    writeFileSync(bridgeNode, "");
    writeFileSync(bridgeScript, "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  const writeTandem = (tandem: unknown) =>
    writeFileSync(
      claudeCodeConfigPath({ homeOverride: home }),
      JSON.stringify({ mcpServers: { tandem } }),
    );
  const userMcp = async (opts: Parameters<typeof runDoctor>[0] = {}) =>
    (await runDoctor(opts)).results.filter((x) => x.check === "user-mcp-config");

  // Review M1: the states the boot sweep never acts on. With a `tandem` CLI on
  // PATH (the arm that used to carry the claim), no row may promise a startup
  // repair for them.
  it.each([
    ["no config file", null],
    ["an empty config", ""],
    ["a malformed tandem entry", JSON.stringify({ mcpServers: { tandem: { type: "sse" } } })],
  ])("never promises a startup repair for %s (review M1)", async (_label, content) => {
    const cfg = claudeCodeConfigPath({ homeOverride: home });
    if (content === null) rmSync(cfg, { force: true });
    else writeFileSync(cfg, content);
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    const cli = join(bin, process.platform === "win32" ? "tandem.cmd" : "tandem");
    writeFileSync(cli, "#!/bin/sh\n");
    chmodSync(cli, 0o755);
    vi.stubEnv("PATH", bin);

    const rows = await userMcp();
    const warn = rows.find((x) => x.status === "warn");
    expect(warn, JSON.stringify(rows)).toBeDefined();
    expect(warn?.fix).toContain("tandem setup --apply");
    for (const row of rows) expect(row.fix ?? "").not.toContain("attempts this at startup");
  });

  // Review of 3739b2c, M1: the stale-path remedy promises a startup repair
  // only where the boot sweep makes one. Both directions are asserted, so the
  // claim cannot silently vanish from the rows that should carry it either.
  describe("the stale-path remedy's startup claim (review M1)", () => {
    const withCliOnPath = () => {
      const bin = join(home, "bin");
      mkdirSync(bin, { recursive: true });
      const cli = join(bin, process.platform === "win32" ? "tandem.cmd" : "tandem");
      writeFileSync(cli, "#!/bin/sh\n");
      chmodSync(cli, 0o755);
      vi.stubEnv("PATH", bin);
    };
    const gone = () => join(home, "gone", process.platform === "win32" ? "node.exe" : "node");
    const writeServers = (servers: Record<string, unknown>) =>
      writeFileSync(
        claudeCodeConfigPath({ homeOverride: home }),
        JSON.stringify({ mcpServers: servers }),
      );

    it("is absent for a hand-made tandem entry, which the sweep leaves alone", async () => {
      writeServers({ tandem: { command: gone(), args: [join(home, "my-server.js")] } });
      withCliOnPath();

      const rows = await userMcp();

      expect(rows.some((x) => x.message.includes("not an entry Tandem wrote"))).toBe(true);
      const stale = rows.filter((x) => x.status === "warn" && x.fix?.includes("setup --apply"));
      expect(stale.length, JSON.stringify(rows)).toBeGreaterThan(0);
      for (const row of rows) expect(row.fix ?? "").not.toContain("attempts this at startup");
    });

    it("is present for a stale tandem-channel path, which the sweep does repair", async () => {
      writeServers({
        tandem: { command: bridgeNode, args: [bridgeScript] },
        "tandem-channel": { command: gone(), args: [join(home, "dist", "channel", "index.js")] },
      });
      withCliOnPath();

      const all = (await runDoctor({})).results.filter((x) => x.message.includes("tandem-channel"));

      expect(
        all.some((x) => x.status === "warn" && x.fix?.includes("attempts this at startup")),
        JSON.stringify(all),
      ).toBe(true);
    });
  });

  it("never promises that startup adds a missing entry (Windows smoke, finding 4)", async () => {
    writeFileSync(claudeCodeConfigPath({ homeOverride: home }), JSON.stringify({ mcpServers: {} }));
    // A `tandem` command on PATH selects the CLI arm, the one that used to say
    // startup "also attempts this".
    const bin = join(home, "bin");
    mkdirSync(bin);
    const cli = join(bin, process.platform === "win32" ? "tandem.cmd" : "tandem");
    writeFileSync(cli, "#!/bin/sh\n");
    chmodSync(cli, 0o755);
    vi.stubEnv("PATH", bin);

    const warn = (await userMcp()).find(
      (x) => x.message === "tandem not registered in ~/.claude.json",
    );
    expect(warn?.status).toBe("warn");
    expect(warn?.fix).toContain("tandem setup --apply");
    expect(warn?.fix).toContain("never adds a missing one");
    expect(warn?.fix).not.toContain("attempts this at startup");
  });

  it("passes a live bridge with only the restart reminder (pre-flip smoke P3)", async () => {
    writeTandem({
      command: bridgeNode,
      args: [bridgeScript],
      env: { TANDEM_URL: "http://127.0.0.1:3479" },
    });

    // The `tandem-channel` line is about the shim, not this entry.
    const results = (await userMcp()).filter((x) => !x.message.includes("tandem-channel"));

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("pass");
    // In the MESSAGE, never a pass's `fix`: both human renderers print `fix`
    // only for a non-pass row, so the Windows smoke never saw the reminder.
    expect(results[0]?.message).toMatch(
      /^tandem registered in ~\/\.claude\.json \(through Tandem's bridge\)\. .*until you restart it\.$/,
    );
    expect(results[0]?.fix).toBeUndefined();
  });

  it("names the desktop-update caveat for the bundled Node", async () => {
    const sidecar = join(home, "app", "node-sidecar-x86_64-pc-windows-msvc.exe");
    mkdirSync(dirname(sidecar), { recursive: true });
    writeFileSync(sidecar, "");
    writeTandem({ command: sidecar, args: [bridgeScript] });

    const [result] = await userMcp();

    expect(result?.status).toBe("pass");
    expect(result?.message).toContain("bundled with the desktop app");
    // The update caveat is Windows-only (the NSIS hook ends the bridges); the
    // PATH note is macOS-specific there. Both judged by the doctor's platform.
    const real = process.platform;
    const noteFor = async (platform: NodeJS.Platform) => {
      Object.defineProperty(process, "platform", { value: platform });
      try {
        const [row] = await userMcp();
        expect(row?.fix).toBeUndefined();
        return row?.message ?? "";
      } finally {
        Object.defineProperty(process, "platform", { value: real });
      }
    };
    expect(await noteFor("win32")).toContain("desktop app updates");
    expect(await noteFor("linux")).not.toContain("desktop app updates");
    const mac = await noteFor("darwin");
    expect(mac).not.toContain("desktop app updates");
    expect(mac).toContain("/usr/bin:/bin:/usr/sbin:/sbin");
  });

  it("warns ONCE for a dead Node or script, and promises only an attempt", async () => {
    writeTandem({ command: join(home, "gone", "node"), args: [bridgeScript] });
    const deadNode = await userMcp();
    writeTandem({
      command: bridgeNode,
      args: [join(home, "gone", "dist", "stdio-bridge", "index.js")],
    });
    const deadScript = await userMcp();

    for (const results of [deadNode, deadScript]) {
      const warns = results.filter((x) => x.status === "warn");
      expect(warns).toHaveLength(1);
      expect(warns[0]?.message).toContain("no longer exists");
      expect(warns[0]?.fix).toContain("tries to repoint");
      // No path from a config file reaches the report.
      expect(JSON.stringify(results)).not.toContain(home);
    }
  });

  it("refuses to stat a UNC bridge script (the value can come from a model's `claude mcp add`)", async () => {
    writeTandem({
      command: bridgeNode,
      args: ["\\\\attacker\\share\\dist\\stdio-bridge\\index.js"],
    });

    const results = await userMcp();

    // `isRecordedPathGone` answers "cannot tell" for UNC, never "gone".
    expect(results.some((x) => x.message.includes("no longer exists"))).toBe(false);
  });

  it.each([
    ["not-installed", "never switches the entry"],
    ["translocated", "Move Tandem to Applications"],
    ["no-node", "Node 22.12 or newer"],
    ["bridge", "Restart Tandem"],
  ] as const)(
    "picks the direct-HTTP remedy that works when the verdict is %s",
    async (verdict, want) => {
      writeTandem({ type: "http", url: "http://127.0.0.1:3479/mcp" });

      const results = await userMcp({ claudeCodeBridgeVerdict: async () => verdict });

      const warn = results.find((x) => x.status === "warn");
      expect(warn?.message).toContain("older direct-HTTP entry");
      expect(warn?.fix).toContain(want);
      if (verdict !== "bridge") expect(warn?.fix).not.toMatch(/setup --apply/);
      // With ownership on (every release since the flip, ADR-054): each arm
      // ends with what the entry costs while it stays direct HTTP, and none
      // states the dark-era cost (Tandem's own Claude unconfirmed), which the
      // launcher's own run config made false.
      expect(warn?.fix?.endsWith(DIRECT_HTTP_OWNERSHIP_COST)).toBe(true);
      expect(warn?.fix).not.toMatch(/confirm its own Claude|earlier connection lingers/);
    },
  );

  const unknownVerdicts: Array<[string, () => Promise<null>]> = [
    ["null", async () => null],
    ["a thrown error", async () => Promise.reject(new Error("import failed"))],
  ];
  it.each(unknownVerdicts)(
    "an unknown verdict (%s) never promises the switch the bridge arm promises (review L5)",
    async (_label, verdict) => {
      writeTandem({ type: "http", url: "http://127.0.0.1:3479/mcp" });

      const results = await userMcp({ claudeCodeBridgeVerdict: verdict });

      const warn = results.find((x) => x.status === "warn");
      expect(warn?.message).toContain("older direct-HTTP entry");
      expect(warn?.fix).toContain("An npm install of Tandem switches this entry");
      expect(warn?.fix).not.toContain("Restart Tandem (it switches this entry when it starts)");
      expect(warn?.fix?.endsWith(DIRECT_HTTP_OWNERSHIP_COST)).toBe(true);
    },
  );

  it.each(["no-node", "unprobed"] as const)(
    "on macOS the %s arm marks the Dock note as desktop-only, since npm users reach it too",
    async (verdict) => {
      writeTandem({ type: "http", url: "http://127.0.0.1:3479/mcp" });
      const real = process.platform;
      Object.defineProperty(process, "platform", { value: "darwin" });
      let fix = "";
      try {
        const results = await userMcp({ claudeCodeBridgeVerdict: async () => verdict });
        fix = results.find((x) => x.status === "warn")?.fix ?? "";
      } finally {
        Object.defineProperty(process, "platform", { value: real });
      }
      expect(fix).toContain("If you use the desktop app: opened from the Dock");
      // Never the unqualified desktop sentence an npm user would read as theirs.
      expect(fix).not.toContain("so a desktop entry stays on the Node the app ships with");
    },
  );

  it("names a hand-edited HTTP entry and warns that replacing it discards the edit (P11)", async () => {
    writeTandem({
      type: "http",
      url: "http://127.0.0.1:3479/mcp",
      headers: { Authorization: `Bearer ${"a".repeat(43)}`, "X-Mine": "1" },
    });

    const results = await userMcp();

    const warn = results.find((x) => x.status === "warn");
    expect(warn?.message).toContain("not an entry Tandem wrote");
    expect(warn?.fix).toContain("discards your edits");
  });

  it("warns on an npx entry where this build writes its bridge instead (#1610 H2)", async () => {
    writeTandem({ command: "npx", args: ["-y", "tandem-editor@0.30.0", "mcp-stdio"] });

    const results = await userMcp({
      entryExpectation: async () => ({
        mcpBase: "http://127.0.0.1:3479",
        claudeCodeBridgeWritable: true,
        desktopStdio: "node-bridge",
        npxSpecVersion: "1.2.3",
      }),
    });

    const npx = results.find((x) => x.message.includes("is an npx entry"));
    expect(npx?.status).toBe("warn");
    expect(npx?.data).toEqual({ client: "claude-code", entry: "tandem", fields: ["transport"] });
    expect(npx?.fix).toContain("restart any Claude Code terminal");
    // Review finding 4: Tandem never wrote npx here, so the row claims no provenance.
    expect(npx?.message).not.toContain("older Tandem");
    expect(results.some((x) => x.message.includes("started by npx"))).toBe(false);
    expect(results.some((x) => x.message.includes("not an entry Tandem wrote"))).toBe(false);
  });

  // Cloud review 7: where this build would write direct HTTP for Claude Code,
  // replacing the npx bridge would lose session attribution, so it stays a pass.
  it("keeps the pass for an npx entry when this build cannot write its bridge (#1610)", async () => {
    writeTandem({ command: "npx", args: ["-y", "tandem-editor@0.30.0", "mcp-stdio"] });

    const results = await userMcp({
      entryExpectation: async () => ({
        mcpBase: "http://127.0.0.1:3479",
        claudeCodeBridgeWritable: false,
        desktopStdio: "npx",
        npxSpecVersion: "1.2.3",
      }),
    });

    expect(results.some((x) => x.message.includes("is an npx entry"))).toBe(false);
    const pass = results.find((x) => x.message.includes("started by npx"));
    expect(pass?.status).toBe("pass");
  });
});

describe("the duplicate-toolset warning (#2358 PR 2b)", () => {
  const base = {
    enabledPlugins: { "tandem@tandem": true },
    wizardChannelEntry: false,
    readPluginRegistry: () => null,
    bundledVersion: null,
  };

  it("calls the duplicate cosmetic when the user entry is the bridge", () => {
    const out = evaluateTandemPlugin({
      ...base,
      wizardTandemEntry: true,
      wizardTandemIsBridge: true,
    });
    const warn = out.find((x) => x.status === "warn");
    expect(warn?.fix).toContain("only cosmetic");
  });

  it("does not call it cosmetic for a direct-HTTP entry", () => {
    const out = evaluateTandemPlugin({
      ...base,
      wizardTandemEntry: true,
      wizardTandemIsBridge: false,
    });
    const warn = out.find((x) => x.status === "warn");
    expect(warn?.fix).not.toContain("cosmetic");
    expect(warn?.fix).toContain("Keep one");
  });
});

describe("a moved TANDEM_MCP_PORT (#2358 PR 2b round-2 review)", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tandem-doctor-port-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const write = (tandem: unknown) =>
    writeFileSync(
      claudeCodeConfigPath({ homeOverride: home }),
      JSON.stringify({ mcpServers: { tandem } }),
    );
  const userMcp = async (mcpPort: number) =>
    (await runDoctor({ mcpPort })).results.filter((x) => x.check === "user-mcp-config");

  it("passes the user's own entry on the moved port and never offers setup", async () => {
    write({ type: "http", url: "http://127.0.0.1:4000/mcp" });

    const results = await userMcp(4000);

    const entry = results.find((x) => x.message.includes("port 4000"));
    expect(entry?.status).toBe("pass");
    expect(entry?.message).toContain("can't tell which Claude Code session");
    // (The tandem-channel line's opt-in hint names setup for the shim; this
    // entry's own report must not.)
    expect(JSON.stringify(entry)).not.toMatch(/setup --apply|integration wizard/);
    expect(results.some((x) => x.status === "warn")).toBe(false);
  });

  it("names port 80, not 'not this computer', for a loopback URL with no port", async () => {
    const node = join(home, "node");
    const script = join(home, "dist", "stdio-bridge", "index.js");
    mkdirSync(dirname(script), { recursive: true });
    writeFileSync(node, "");
    writeFileSync(script, "");
    write({ command: node, args: [script], env: { TANDEM_URL: "http://127.0.0.1" } });

    const warn = (await userMcp(3479)).find((x) => x.status === "warn");

    expect(warn?.message).toContain("port 80");
    expect(warn?.message).not.toContain("not this computer");
  });

  it("does not certify a bridge pointed at the default port when Tandem moved", async () => {
    const node = join(home, "node");
    const script = join(home, "dist", "stdio-bridge", "index.js");
    mkdirSync(dirname(script), { recursive: true });
    writeFileSync(node, "");
    writeFileSync(script, "");
    write({ command: node, args: [script], env: { TANDEM_URL: "http://127.0.0.1:3479" } });

    const results = await userMcp(4000);

    const warn = results.find((x) => x.status === "warn");
    expect(warn?.message).toContain("port 3479");
    expect(warn?.message).toContain("4000");
    expect(
      results.some((x) => x.status === "pass" && x.message.includes("through Tandem's bridge")),
    ).toBe(false);
  });
});

// #1610: an entry an older Tandem wrote, in a shape this build would write
// differently, is named — by client, entry and field, never by value.
describe("entry currency (#1610)", () => {
  let home: string;
  const BASE = "http://127.0.0.1:3479";
  const TOKEN = "SENTINELtok".padEnd(40, "q");
  const expectation =
    (over: Partial<EntryExpectation> = {}) =>
    async () => ({
      mcpBase: BASE,
      claudeCodeBridgeWritable: false,
      desktopStdio: "npx" as const,
      npxSpecVersion: "1.2.3",
      ...over,
    });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tandem-doctor-currency-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  const writeDesktop = (servers: Record<string, unknown>) => {
    const configPath = claudeDesktopConfigPath({ homeOverride: home });
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ mcpServers: servers }));
  };
  const writeClaudeCode = (servers: Record<string, unknown>) =>
    writeFileSync(
      claudeCodeConfigPath({ homeOverride: home }),
      JSON.stringify({ mcpServers: servers }),
    );
  const currencyRows = async (over: Partial<EntryExpectation> = {}) =>
    (await runDoctor({ homeOverride: home, entryExpectation: expectation(over) })).results.filter(
      (x) => x.data !== undefined && "fields" in x.data,
    );
  const oldNpx = {
    command: "npx",
    args: ["-y", "tandem-editor@0.0.1", "mcp-stdio"],
    env: { TANDEM_URL: BASE, TANDEM_AUTH_TOKEN: TOKEN },
  };

  it("names an old npx pin in the Claude Desktop config", async () => {
    writeDesktop({ tandem: oldNpx });

    const rows = await currencyRows();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      check: "desktop-mcp-config",
      status: "warn",
      data: { client: "claude-desktop", entry: "tandem", fields: ["npx-version"] },
    });
    expect(rows[0]?.fix).toContain("Restart Claude Desktop");
  });

  it("names the transport when this build writes the node bridge", async () => {
    writeDesktop({ tandem: oldNpx });

    const rows = await currencyRows({ desktopStdio: "node-bridge" });

    expect(rows.map((x) => x.data)).toEqual([
      { client: "claude-desktop", entry: "tandem", fields: ["transport"] },
    ]);
  });

  it("names a Claude Code npx entry's transport in user-mcp-config", async () => {
    writeClaudeCode({
      tandem: { command: "npx", args: ["-y", "tandem-editor@1.2.3", "mcp-stdio"] },
    });

    const rows = await currencyRows({ claudeCodeBridgeWritable: true });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      check: "user-mcp-config",
      status: "warn",
      data: { client: "claude-code", entry: "tandem", fields: ["transport"] },
    });
  });

  it("keeps the old pass for an npx entry carrying env Tandem never wrote (review B1)", async () => {
    writeClaudeCode({
      tandem: {
        command: "npx",
        args: ["-y", "tandem-editor", "mcp-stdio"],
        env: { TANDEM_URL: "http://127.0.0.1:4000" },
      },
    });

    const report = await runDoctor({ homeOverride: home, entryExpectation: expectation() });

    expect(report.results.filter((x) => x.data && "fields" in x.data)).toEqual([]);
  });

  it("stays silent for the current bridge entries, and never loads the expectation for them", async () => {
    const node = join(home, "bin", "node");
    const env = { TANDEM_URL: BASE, TANDEM_AUTH_TOKEN: TOKEN };
    writeDesktop({
      tandem: { command: node, args: [join(home, "dist", "stdio-bridge", "index.js")], env },
      "tandem-channel": { command: node, args: [join(home, "dist", "channel", "index.js")], env },
    });
    writeClaudeCode({
      tandem: { command: node, args: [join(home, "dist", "stdio-bridge", "index.js")], env },
    });
    let asked = 0;

    const report = await runDoctor({
      homeOverride: home,
      entryExpectation: async () => {
        asked++;
        return null;
      },
    });

    expect(report.results.filter((x) => x.data && "fields" in x.data)).toEqual([]);
    expect(asked).toBe(0);
  });

  // Review finding 2: the bare-npx command row already says the client must
  // find npx on its PATH, so the currency row never claims the entry works.
  it("never claims a Desktop entry still works", async () => {
    for (const tandem of [oldNpx, { type: "http", url: `${BASE}/mcp` }]) {
      writeDesktop({ tandem });
      for (const row of await currencyRows({ desktopStdio: "node-bridge" })) {
        expect(row.fix).not.toContain("still works");
      }
    }
  });

  // Review finding 5: the boot sweep converges a Desktop npx entry when this
  // build can write its own Node and bridge, so that remedy must not say
  // nothing rewrites it; the npx-version and direct-HTTP remedies may.
  it("says the next start may switch a Desktop npx entry, and only that one", async () => {
    writeDesktop({ tandem: oldNpx });
    const [transport] = await currencyRows({ desktopStdio: "node-bridge" });
    expect(transport?.fix).toContain("next Tandem start may also switch it");
    expect(transport?.fix).not.toContain("does not rewrite it");

    const [pin] = await currencyRows();
    expect(pin?.data).toMatchObject({ fields: ["npx-version"] });
    expect(pin?.fix).toContain("does not rewrite it on its own");

    writeDesktop({ tandem: { type: "http", url: `${BASE}/mcp` } });
    const [http] = await currencyRows();
    expect(http?.data).toMatchObject({ fields: ["transport"] });
    expect(http?.fix).toContain("does not rewrite it on its own");
  });

  it("stays silent when the expectation is unknown", async () => {
    writeDesktop({ tandem: oldNpx });

    const report = await runDoctor({ homeOverride: home, entryExpectation: async () => null });

    expect(report.results.filter((x) => x.data && "fields" in x.data)).toEqual([]);
  });

  it("puts no path, token or pinned version in a currency row (review I2, L3)", async () => {
    writeDesktop({ tandem: oldNpx });
    writeClaudeCode({
      tandem: {
        command: "npx",
        args: ["-y", "tandem-editor@0.0.1", "mcp-stdio"],
        env: { TANDEM_AUTH_TOKEN: TOKEN },
      },
    });

    const rows = await currencyRows({ claudeCodeBridgeWritable: true });

    expect(rows).toHaveLength(2);
    const text = JSON.stringify(rows);
    for (const leak of [home, "SENTINEL", "0.0.1", BASE]) expect(text).not.toContain(leak);
  });

  // PR #2615 cloud review 1: every Tandem writer refuses a client config over
  // MAX_CLIENT_CONFIG_BYTES, so no row may send the user to a setup that refuses it.
  it.each([
    ["user-mcp-config", () => claudeCodeConfigPath({ homeOverride: home })],
    ["desktop-mcp-config", () => claudeDesktopConfigPath({ homeOverride: home })],
  ])("prescribes no setup for an npx entry in an oversize config (%s)", async (check, path) => {
    mkdirSync(dirname(path()), { recursive: true });
    writeFileSync(
      path(),
      JSON.stringify({
        mcpServers: { tandem: oldNpx },
        projects: "x".repeat(16 * 1024 * 1024),
      }),
    );

    const report = await runDoctor({
      homeOverride: home,
      entryExpectation: expectation({
        claudeCodeBridgeWritable: true,
        desktopStdio: "node-bridge",
      }),
    });

    const rows = report.results.filter((x) => x.check === check);
    const stale = rows.find((x) => x.data !== undefined && "fields" in x.data);
    expect(stale?.status).toBe("warn");
    expect(stale?.fix).toContain("over 16 MiB");
    expect(stale?.fix).not.toContain("may also switch it");
    // The fixes only: the absent-channel pass names `setup --with-channel-shim` as an opt-in.
    const text = rows.map((x) => x.fix ?? "").join("\n");
    expect(text).not.toContain("setup --apply");
    expect(text).not.toContain("integration wizard");
  });
});
