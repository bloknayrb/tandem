import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  checkEolTable,
  checkSecurityFloors,
  compareVersions,
  EXIT_BEHIND,
  EXIT_CANNOT_EVALUATE,
  EXIT_OK,
  evaluatePin,
  evaluatePinEol,
  loadEolTable,
  loadSecurityFloors,
  main,
} from "../../scripts/ci/node-sidecar-pin.mjs";
import { DEFAULT_NODE_VERSION, NODE_ARCHIVE_SHA256 } from "../../scripts/node-sidecar-version.mjs";
import { NODE_SECURITY_FLOORS } from "../../src/cli/doctor.js";
import { isNodeLinePastEol } from "../../src/shared/node-eol.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Every injected `main()` run happens at this fixed moment, against the real
 * end-of-life table and a schedule that agrees with it, so neither the pin's
 * line reaching end of life (22.x on 2027-04-30) nor a network fetch of
 * Node's schedule can move a verdict below (ADR-059).
 */
const NOW = new Date("2026-12-16T12:00:00Z");
const EOL_TABLE = loadEolTable() as Record<string, { start: string; lts?: string; end: string }>;
const scheduleOf = (table: typeof EOL_TABLE) =>
  Object.fromEntries(Object.entries(table).map(([k, v]) => [`v${k}`, { ...v }]));
const mainAt = (opts: Parameters<typeof main>[0] = {}) =>
  main({ now: NOW, eol: EOL_TABLE, loadSchedule: async () => scheduleOf(EOL_TABLE), ...opts });

/**
 * #1747 — the bundled Node sidecar was pinned at 22.17.0 (2025-06-24) for
 * fourteen months, five security releases behind, and every desktop user ran it.
 * CI never noticed because its own jobs used `node-version: 22` (the latest), so
 * the suite never exercised the runtime that actually shipped.
 *
 * The detection lives in an ADVISORY job, because it reaches the network and a
 * nodejs.org outage must not block merges. This is the ADR-051 half: the job
 * does the work, and this test — inside `check`, which IS required — pins the
 * job's shape and the constant it reads.
 *
 * **What this does not do, stated so the ADR row and the CHANGELOG do not
 * overclaim:** it pins the job's SHAPE, not the pin's CURRENCY. Nothing in
 * `check` can tell you the bundled Node is current; only the advisory job can,
 * and a red advisory job blocks nobody. What `check` CAN stop is the version
 * silently going backwards, which is why `DEFAULT_NODE_VERSION` is pinned below
 * as an exact literal rather than a `/^22\./` shape — under a shape assertion,
 * `"22.0.0"` passes every test here, passes every synthetic fixture, and reddens
 * only the job that cannot block.
 */

type Step = { uses?: string; run?: string; if?: unknown; "continue-on-error"?: unknown };
type Defaults = { run?: { shell?: unknown } };
type Job = {
  "runs-on"?: unknown;
  if?: unknown;
  "continue-on-error"?: unknown;
  defaults?: Defaults;
  steps: Step[];
};

const workflow = parse(readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf-8")) as {
  defaults?: Defaults;
  jobs: Record<string, Job>;
};

const RUNNER = "node scripts/ci/node-sidecar-pin.mjs";

function pinJob(): Job {
  const match = Object.entries(workflow.jobs).find(([, job]) =>
    (job.steps ?? []).some((s) => typeof s.run === "string" && s.run.trim() === RUNNER),
  );
  if (!match) {
    throw new Error(
      `.github/workflows/ci.yml: no job runs \`${RUNNER}\`. That job is #1747's drift ` +
        "detection; without it the bundled Node can go stale for months unnoticed.",
    );
  }
  return match[1];
}

function pinStepIndex(job: Job): number {
  const i = (job.steps ?? []).findIndex(
    (s) => typeof s.run === "string" && s.run.trim() === RUNNER,
  );
  if (i < 0) throw new Error("ci.yml: pin step vanished between lookups");
  return i;
}

/** A synthetic release index. Built from raw shapes, not from anything the code under test produces. */
function entry(version: string, date: string, security = false) {
  return { version, date, security, lts: "Jod" };
}

/** A synthetic doctor security floor. */
function floor(version: string) {
  return { version, release: "test security release" };
}

describe("the bundled Node pin is checked for drift (#1747)", () => {
  describe("the constant", () => {
    it("is pinned by exact equality, so it cannot silently go backwards", () => {
      // Not `/^22\.\d+\.\d+$/`: under a shape assertion, "22.0.0" — fourteen
      // months of security releases behind — passes everything in `check` and
      // reddens only an advisory job. A bump edits this line, deliberately.
      expect(DEFAULT_NODE_VERSION).toBe("26.15.1");
    });

    it("carries a committed hash for every triple the downloader can build", () => {
      // The realistic bump mistake is a dropped or garbled entry, which would
      // otherwise surface on someone's first real download of that target.
      const source = readFileSync(path.join(ROOT, "scripts/download-node-sidecar.mjs"), "utf-8");
      const tripleBlock = source.slice(source.indexOf("const TRIPLE_MAP"));
      const triples = [...tripleBlock.matchAll(/"([a-z0-9_]+-[a-z0-9-]+)":\s*\{/g)].map(
        (m) => m[1],
      );
      expect(triples.length).toBeGreaterThan(0);
      expect(Object.keys(NODE_ARCHIVE_SHA256).sort()).toEqual([...triples].sort());
      for (const [triple, hash] of Object.entries(NODE_ARCHIVE_SHA256)) {
        expect(hash, `${triple}: not a SHA-256`).toMatch(/^[0-9a-f]{64}$/);
      }
    });

    it("is what the downloader actually uses", () => {
      // `toContain("DEFAULT_NODE_VERSION")` would pass on a file that imports the
      // constant and then falls back to a literal anyway, which is the exact
      // shape of the bug being fixed. So the binding is pinned, and so is the
      // absence of a dotted version literal anywhere in the file.
      const source = readFileSync(path.join(ROOT, "scripts/download-node-sidecar.mjs"), "utf-8");
      expect(source).toContain(
        'const nodeVersion = getArg("--node-version") || DEFAULT_NODE_VERSION;',
      );
      const literals = [...source.matchAll(/\b(\d{2}\.\d+\.\d+)\b/g)].map((m) => m[1]);
      expect(literals, "a hardcoded Node version literal is back in the downloader").toEqual([]);
    });

    it("routes every consumer through that one binding, not a shadow of it", () => {
      // Adversarial review defeated the two assertions above together. Both are
      // about the DECLARATION, and neither says the declaration is what gets
      // USED. Add this after it and everything above stays green:
      //
      //   let effectiveNodeVersion = nodeVersion;
      //   if (!process.env.CI) effectiveNodeVersion = ["22", "17", "0"].join(".");
      //
      // then thread `effectiveNodeVersion` into the download and verify calls.
      // The required line is still present verbatim, and the literal sweep finds
      // nothing because "22", "17" and "0" are never contiguous in the source —
      // reinstating the stale-version fallback #1747 removed, off CI, where it
      // would be found by a user rather than a test.
      //
      // Scanning harder for split literals is the wrong repair: any scan for a
      // TEXT SHAPE loses to a different spelling. Key on the structural fact
      // instead — every site that consumes a version takes `nodeVersion`, and
      // `nodeVersion` is assigned exactly once.
      const source = readFileSync(path.join(ROOT, "scripts/download-node-sidecar.mjs"), "utf-8");

      for (const consumer of [
        "const url = `https://nodejs.org/dist/v${nodeVersion}/${archiveName}`;",
        "verifyCommittedChecksum(archivePath, archiveName, nodeVersion, targetTriple);",
        "await verifyChecksum(archivePath, archiveName, nodeVersion);",
        "extractZip(archivePath, nodeVersion, info, outputPath, licencePath);",
        "extractTarGz(archivePath, nodeVersion, info, outputPath, licencePath);",
        "recorded === nodeVersion",
      ]) {
        expect(source, `a version consumer no longer reads \`nodeVersion\`: ${consumer}`).toContain(
          consumer,
        );
      }

      // Exactly one assignment, so the binding above cannot be reassigned later
      // and cannot be a `let` that something rewrites. Declaration only — the
      // matches inside function signatures are parameters, not assignments.
      const assignments = [
        ...source.matchAll(/^\s*(?:const |let |var )?nodeVersion\s*=(?!=)/gm),
      ].map((m) => m[0].trim());
      expect(assignments, "nodeVersion is assigned more than once").toEqual([
        "const nodeVersion =",
      ]);
    });

    it("re-downloads when the on-disk sidecar is a different version, or unmarked", () => {
      // The old check was size-only and exited 0 before the version was ever
      // read, so a bump was a no-op in any tree that already had a sidecar. A
      // MISSING marker has to count as stale too — that is the state every
      // existing checkout is in the first time this runs.
      const source = readFileSync(path.join(ROOT, "scripts/download-node-sidecar.mjs"), "utf-8");
      expect(source).toContain("const versionMarkerPath = `${outputPath}.version`;");
      expect(source).toContain("recorded === nodeVersion");
      expect(source).toContain("writeFileSync(versionMarkerPath, `${nodeVersion}\\n`);");
    });
  });

  describe("the evaluator", () => {
    const today = new Date("2026-09-02T00:00:00Z");

    it("reports BEHIND, naming every security release it is behind", () => {
      const index = [
        entry("v22.23.2", "2026-07-28", true),
        entry("v22.23.0", "2026-06-17", true),
        entry("v22.18.0", "2026-02-01"),
        entry("v22.17.0", "2025-06-24"),
      ];
      const result = evaluatePin({ pinned: "22.17.0", index, now: today });
      expect(result.code).toBe(EXIT_BEHIND);
      expect(result.message).toContain("22.23.0");
      expect(result.message).toContain("22.23.2");
    });

    it("reports OK when the pin is at the newest security release", () => {
      const index = [entry("v22.23.2", "2026-07-28", true), entry("v22.17.0", "2025-06-24")];
      expect(evaluatePin({ pinned: "22.23.2", index, now: today }).code).toBe(EXIT_OK);
    });

    it("compares numerically, not lexically", () => {
      // The fixture that matters: `localeCompare` puts "22.9.0" above "22.23.2",
      // so a string-comparing implementation calls a badly stale pin current.
      // Same-width fixtures pass under both implementations and prove nothing.
      expect(compareVersions("22.9.0", "22.23.2")).toBeLessThan(0);
      const index = [entry("v22.23.2", "2026-07-28", true), entry("v22.9.0", "2025-09-01")];
      expect(evaluatePin({ pinned: "22.9.0", index, now: today }).code).toBe(EXIT_BEHIND);
    });

    it("cannot evaluate a payload that is not the release index", () => {
      expect(evaluatePin({ pinned: "22.23.2", index: { error: "nope" }, now: today }).code).toBe(
        EXIT_CANNOT_EVALUATE,
      );
      expect(evaluatePin({ pinned: "22.23.2", index: [], now: today }).code).toBe(
        EXIT_CANNOT_EVALUATE,
      );
    });

    it("cannot evaluate once the line has gone quiet past its end of life", () => {
      // Node 22 leaves maintenance in April 2027. After that, "no newer security
      // release" stops meaning "up to date" and a two-outcome gate would report
      // 0 forever against an unsupported runtime — the quietest form of #1229.
      const index = [entry("v22.23.2", "2026-07-28", true)];
      const result = evaluatePin({
        pinned: "22.23.2",
        index,
        now: new Date("2027-09-01T00:00:00Z"),
      });
      expect(result.code).toBe(EXIT_CANNOT_EVALUATE);
      expect(result.message).toContain("end-of-life");
    });
  });

  describe("tandem doctor's security floors (#2305)", () => {
    // doctor's NODE_SECURITY_FLOORS is a hand-kept table of the newest Node
    // security release per line. Before #2305 nothing noticed when Node shipped
    // the next one, so doctor kept telling an unpatched user they were patched.

    it("are the same data doctor bundles and the CI job reads", () => {
      // Behavioural, not textual: a grep that both files name the JSON path
      // passes on a file that imports it and then shadows it.
      const json = JSON.parse(
        readFileSync(path.join(ROOT, "src/cli/node-security-floors.json"), "utf-8"),
      );
      expect(NODE_SECURITY_FLOORS).toEqual(json);
      expect(loadSecurityFloors()).toEqual(json);
    });

    it("are ascending by major, one per major, each a parseable x.y.z with its own release label", () => {
      // evaluateNodeSecurity takes the first floor whose major is >= the running
      // one, so an out-of-order or duplicated major sends users to the wrong fix.
      const majors = NODE_SECURITY_FLOORS.map((f) => {
        expect(f.version, `${f.version} is not x.y.z`).toMatch(/^\d+\.\d+\.\d+$/);
        expect(f.release.trim(), `${f.version} has no release label`).not.toBe("");
        return Number(f.version.split(".")[0]);
      });
      expect(majors.length).toBeGreaterThan(0);
      for (let i = 1; i < majors.length; i++) {
        expect(majors[i], "floors must be strictly ascending by major").toBeGreaterThan(
          majors[i - 1] as number,
        );
      }
    });

    it("reports nothing when every floor is its line's newest security release", () => {
      const index = [
        entry("v24.2.0", "2026-08-01", true),
        entry("v24.3.0", "2026-08-10"),
        entry("v22.23.2", "2026-07-28", true),
        entry("v22.23.3", "2026-08-10"),
      ];
      const result = checkSecurityFloors({ floors: [floor("22.23.2"), floor("24.2.0")], index });
      expect(result.findings).toEqual([]);
      expect(result.code).toBe(EXIT_OK);
    });

    it("reports BEHIND when a floor is behind its line's newest security release, naming both", () => {
      const index = [
        entry("v22.24.0", "2026-12-07", true),
        entry("v22.23.2", "2026-07-28", true),
        entry("v24.24.0", "2026-12-07", true),
      ];
      const result = checkSecurityFloors({ floors: [floor("22.23.2"), floor("24.24.0")], index });
      expect(result.code).toBe(EXIT_BEHIND);
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]?.message).toContain("22.23.2");
      expect(result.findings[0]?.message).toContain("22.24.0");
    });

    it("compares numerically, not lexically", () => {
      // Lexically "22.9.0" sorts above "22.23.2", so a string compare would call
      // the 22.9.0 floor current.
      const index = [entry("v22.23.2", "2026-07-28", true), entry("v22.9.0", "2025-09-01", true)];
      expect(checkSecurityFloors({ floors: [floor("22.9.0")], index }).code).toBe(EXIT_BEHIND);
    });

    it("reports a floor ahead of every release, or not a security release, rather than passing it", () => {
      // A typo like 22.24.1 would make doctor warn every patched user; a pure
      // "is the floor behind?" check passes it.
      const index = [entry("v22.24.0", "2026-12-07", true), entry("v22.24.1", "2026-12-20")];
      expect(checkSecurityFloors({ floors: [floor("22.25.0")], index }).code).toBe(EXIT_BEHIND);
      expect(checkSecurityFloors({ floors: [floor("22.24.1")], index }).code).toBe(EXIT_BEHIND);
    });

    it("reports an empty floors list as one clear finding, not every line ever shipped", () => {
      const index = [entry("v0.12.0", "2015-01-01", true), entry("v22.24.0", "2026-12-07", true)];
      const result = checkSecurityFloors({ floors: [], index });
      expect(result.code).toBe(EXIT_BEHIND);
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0].message).toMatch(/empty/);
    });

    it("names a floors entry with no X.Y.Z version instead of throwing", () => {
      const index = [entry("v22.24.0", "2026-12-07", true)];
      const result = checkSecurityFloors({
        floors: [floor("22.24.0"), { versoin: "24.24.0" } as unknown as ReturnType<typeof floor>],
        index,
      });
      expect(result.code).toBe(EXIT_BEHIND);
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0].message).toMatch(/entry 1 has no "version"/);
    });

    it("checks only the pin with pinOnly: a stale floor does not change the code", async () => {
      let floorsRead = false;
      const index = [entry("v22.99.0", "2026-08-01", true), entry("v26.99.0", "2026-08-01", true)];
      const code = await mainAt({
        pinned: "22.99.0",
        pinOnly: true,
        loadFloors: () => {
          floorsRead = true;
          return [floor("22.1.0")];
        },
        load: async () => index,
      });
      expect(code).toBe(EXIT_OK);
      expect(floorsRead).toBe(false);
      // The same index with floors checked is BEHIND, so the OK above is pinOnly's doing.
      expect(
        await mainAt({ pinned: "22.99.0", floors: [floor("22.1.0")], load: async () => index }),
      ).toBe(EXIT_BEHIND);
    });

    it("turns an unreadable floors file into a BEHIND verdict, not a rejection", async () => {
      let fetched = false;
      const code = await mainAt({
        loadFloors: () => {
          throw new SyntaxError("Unexpected end of JSON input");
        },
        load: async () => {
          fetched = true;
          return [];
        },
      });
      expect(code).toBe(EXIT_BEHIND);
      expect(fetched).toBe(false);
    });

    it("reports a security release on a line newer than every floor", () => {
      // evaluateNodeSecurity passes any major above the last floor, so without
      // this a new line's security release leaves its users passing unpatched.
      const index = [
        entry("v26.15.0", "2026-12-07", true),
        entry("v28.1.0", "2027-05-01", true),
        entry("v28.0.0", "2027-04-20"),
        entry("v27.0.0", "2027-01-10"),
      ];
      const result = checkSecurityFloors({ floors: [floor("26.15.0")], index });
      expect(result.code).toBe(EXIT_BEHIND);
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]?.message).toContain("28.1.0");
    });

    it("cannot evaluate a floor line the index has no entries for, or a non-index payload", () => {
      const index = [entry("v22.24.0", "2026-12-07", true)];
      expect(
        checkSecurityFloors({ floors: [floor("22.24.0"), floor("24.24.0")], index }).code,
      ).toBe(EXIT_CANNOT_EVALUATE);
      expect(
        checkSecurityFloors({ floors: [floor("22.24.0")], index: { error: "nope" } }).code,
      ).toBe(EXIT_CANNOT_EVALUATE);
    });

    it("lets a BEHIND finding win over a CANNOT_EVALUATE one within the floors", () => {
      const index = [entry("v22.24.0", "2026-12-07", true), entry("v22.23.2", "2026-07-28", true)];
      expect(
        checkSecurityFloors({ floors: [floor("22.23.2"), floor("24.24.0")], index }).code,
      ).toBe(EXIT_BEHIND);
    });
  });

  describe("the CLI, not just the evaluator", () => {
    // Without these, the whole script could be reduced to `process.exit(0)` with
    // every assertion above still green, because they only ever call the pure
    // function. windows-acl-proof-wiring.test.ts carries the same pair for the
    // same reason.
    it("returns CANNOT_EVALUATE when the index cannot be read", async () => {
      const code = await mainAt({
        pinned: "22.23.2",
        floors: [floor("22.23.2")],
        load: async () => {
          throw new Error("simulated network failure");
        },
      });
      expect(code).toBe(EXIT_CANNOT_EVALUATE);
    });

    describe("combines the pin and the floors worst-first: BEHIND > CANNOT_EVALUATE > OK", () => {
      const now = NOW.getTime();
      const recent = new Date(now - 7 * 86_400_000).toISOString().slice(0, 10);
      const longAgo = new Date(now - 400 * 86_400_000).toISOString().slice(0, 10);

      it("pin OK with a floor behind is BEHIND", async () => {
        const code = await mainAt({
          pinned: "22.23.2",
          floors: [floor("22.23.0")],
          load: async () => [entry("v22.23.2", recent, true), entry("v22.23.0", recent, true)],
        });
        expect(code).toBe(EXIT_BEHIND);
      });

      it("pin unevaluable (line gone quiet) with a floor behind is BEHIND", async () => {
        const code = await mainAt({
          pinned: "22.23.2",
          floors: [floor("22.23.0")],
          load: async () => [entry("v22.23.2", longAgo, true), entry("v22.23.0", longAgo, true)],
        });
        expect(code).toBe(EXIT_BEHIND);
      });

      it("pin OK with an unevaluable floor line is CANNOT_EVALUATE", async () => {
        const code = await mainAt({
          pinned: "22.23.2",
          floors: [floor("22.23.2"), floor("24.1.0")],
          load: async () => [entry("v22.23.2", recent, true)],
        });
        expect(code).toBe(EXIT_CANNOT_EVALUATE);
      });

      it("pin BEHIND with floors current is BEHIND", async () => {
        const code = await mainAt({
          pinned: "22.23.0",
          floors: [floor("22.23.2")],
          load: async () => [entry("v22.23.2", recent, true), entry("v22.23.0", recent, true)],
        });
        expect(code).toBe(EXIT_BEHIND);
      });

      it("both current is OK", async () => {
        const code = await mainAt({
          pinned: "22.23.2",
          floors: [floor("22.23.2")],
          load: async () => [entry("v22.23.2", recent, true)],
        });
        expect(code).toBe(EXIT_OK);
      });
    });

    it("defaults to the pinned constant rather than some other version", async () => {
      let seen: unknown;
      await mainAt({
        floors: [floor("22.23.2")],
        load: async () => {
          seen = true;
          return [entry("v22.23.2", "2026-07-28", true)];
        },
      });
      expect(seen).toBe(true);
      // Drive it against an index that is AHEAD of the pin: this can only come
      // back BEHIND if main() really passed DEFAULT_NODE_VERSION through. The
      // floors are injected and current, so the BEHIND is the pin's alone.
      const major = DEFAULT_NODE_VERSION.split(".")[0];
      const code = await mainAt({
        floors: [floor(`${major}.99.0`)],
        load: async () => [
          entry(`v${major}.99.0`, "2026-08-01", true),
          entry(`v${DEFAULT_NODE_VERSION}`, "2026-07-28", true),
        ],
      });
      expect(code).toBe(EXIT_BEHIND);
    });

    it("exits 0 as a real process against a current index (pin only)", () => {
      const result = spawnSync(
        process.execPath,
        ["scripts/ci/node-sidecar-pin.mjs", "--pin-only"],
        {
          cwd: ROOT,
          encoding: "utf-8",
          timeout: 60_000,
        },
      );
      // Network-dependent: an offline runner legitimately reports 3. Both are
      // acceptable here; what must never happen is a 0 that came from a crash
      // or a masked failure, so assert the message matches the code.
      //
      // This runs inside the REQUIRED `check` job against live nodejs.org, so a
      // stale pin turns `check` red on every PR from the day Node publishes the
      // security release until it is bumped. `--pin-only` keeps doctor's
      // security floors (#2305) out of it: a stale floor is reported only by the
      // advisory `node-sidecar-pin` job (Bryan's decision on #2728).
      // ADR-059: from the pinned line's end-of-life date this exits 1 on purpose,
      // the backstop to the yearly rotation issue; the stderr says why.
      expect([EXIT_OK, EXIT_CANNOT_EVALUATE], result.stderr).toContain(result.status);
      if (result.status === EXIT_OK) {
        expect(result.stdout).toContain(`Bundled Node ${DEFAULT_NODE_VERSION} is current`);
        expect(result.stdout).not.toContain("tandem doctor's security floors");
      } else {
        expect(result.stderr).toContain("::warning::");
      }
    });
  });

  describe("end-of-life lines (ADR-059)", () => {
    const at = (iso: string) => new Date(iso);

    it("the table is the one src/shared/node-eol.ts reads, and names the pin's line", () => {
      const major = DEFAULT_NODE_VERSION.split(".")[0] as string;
      expect(EOL_TABLE[major]?.end).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it("a pin is BEHIND from the first moment of its line's end-of-life date", () => {
      const eol = { "22": { start: "2024-04-24", end: "2027-04-30" } };
      expect(
        evaluatePinEol({ pinned: "22.24.0", eol, now: at("2027-04-29T23:59:59Z") }),
      ).toBeNull();
      const verdict = evaluatePinEol({ pinned: "22.24.0", eol, now: at("2027-04-30T00:00:00Z") });
      expect(verdict?.code).toBe(EXIT_BEHIND);
      expect(verdict?.message).toContain("end of life on 2027-04-30");
    });

    it("agrees with src/shared/node-eol.ts at every line's end-of-life boundary", () => {
      for (const [major, { end }] of Object.entries(EOL_TABLE)) {
        for (const now of [
          new Date(Date.parse(`${end}T00:00:00Z`) - 1),
          new Date(`${end}T00:00:00Z`),
        ]) {
          const ci = evaluatePinEol({ pinned: `${major}.0.0`, eol: EOL_TABLE, now }) !== null;
          expect(ci, `${major} at ${now.toISOString()}`).toBe(
            isNodeLinePastEol(Number(major), now),
          );
        }
      }
    });

    it("a line the table lacks is not called over", () => {
      expect(
        evaluatePinEol({ pinned: "28.1.0", eol: EOL_TABLE, now: at("2040-01-01") }),
      ).toBeNull();
    });

    it("an EOL pin is BEHIND under pinOnly even when nodejs.org cannot be reached", async () => {
      let scheduleRead = false;
      const code = await mainAt({
        pinned: "22.24.0",
        pinOnly: true,
        now: at("2027-05-01T00:00:00Z"),
        load: async () => {
          throw new Error("simulated network failure");
        },
        loadSchedule: async () => {
          scheduleRead = true;
          return {};
        },
      });
      expect(code).toBe(EXIT_BEHIND);
      expect(scheduleRead).toBe(false);
    });

    it("an unreadable table is a BEHIND verdict, not a rejection", async () => {
      const code = await main({
        pinOnly: true,
        loadEol: () => {
          throw new SyntaxError("Unexpected end of JSON input");
        },
        load: async () => [],
      });
      expect(code).toBe(EXIT_BEHIND);
    });

    it("the real table matches a schedule built from it", () => {
      const result = checkEolTable({ table: EOL_TABLE, schedule: scheduleOf(EOL_TABLE), now: NOW });
      expect(result.findings).toEqual([]);
      expect(result.code).toBe(EXIT_OK);
    });

    it("a moved date is BEHIND and names the line and field", () => {
      const schedule = scheduleOf(EOL_TABLE);
      (schedule.v22 as { end: string }).end = "2027-03-31";
      const result = checkEolTable({ table: EOL_TABLE, schedule, now: NOW });
      expect(result.code).toBe(EXIT_BEHIND);
      expect(result.findings[0]?.message).toContain("Line 22's end date is 2027-04-30");
    });

    it("a started line the table lacks is BEHIND; one not yet started, or an old one, is not", () => {
      const schedule = {
        ...scheduleOf(EOL_TABLE),
        v21: { start: "2023-10-17", end: "2024-06-01" },
        v28: { alpha: "2027-10-26", start: "2028-04-20", end: "2031-04-30" },
      };
      expect(checkEolTable({ table: EOL_TABLE, schedule, now: NOW }).code).toBe(EXIT_OK);
      const later = checkEolTable({ table: EOL_TABLE, schedule, now: at("2027-11-01") });
      expect(later.code).toBe(EXIT_BEHIND);
      expect(later.findings.map((f: { message: string }) => f.message).join()).toContain(
        "line 28 has started",
      );
    });

    it("a missing entry or a malformed date cannot be evaluated, and is never printed", () => {
      const schedule = scheduleOf(EOL_TABLE);
      delete schedule.v24;
      (schedule.v26 as { end: string }).end = "2029-04-30\n::error::forged";
      const result = checkEolTable({ table: EOL_TABLE, schedule, now: NOW });
      expect(result.code).toBe(EXIT_CANNOT_EVALUATE);
      const text = result.findings.map((f: { message: string }) => f.message).join("\n");
      expect(text).toContain("no v24 entry");
      expect(text).not.toContain("forged");
    });

    it("a schedule that is not an object cannot be evaluated", () => {
      expect(checkEolTable({ table: EOL_TABLE, schedule: [], now: NOW }).code).toBe(
        EXIT_CANNOT_EVALUATE,
      );
    });

    it("an index outage still runs the table check in the full run", async () => {
      const schedule = scheduleOf(EOL_TABLE);
      (schedule.v22 as { end: string }).end = "2027-03-31";
      const code = await mainAt({
        pinned: "22.23.2",
        floors: [floor("22.23.2")],
        load: async () => {
          throw new Error("simulated network failure");
        },
        loadSchedule: async () => schedule,
      });
      expect(code).toBe(EXIT_BEHIND);
    });

    it("an unreadable schedule makes the full run CANNOT_EVALUATE, never OK or BEHIND", async () => {
      const code = await mainAt({
        pinned: "22.23.2",
        floors: [floor("22.23.2")],
        load: async () => [entry("v22.23.2", "2026-12-01", true)],
        loadSchedule: async () => {
          throw new Error("simulated network failure");
        },
      });
      expect(code).toBe(EXIT_CANNOT_EVALUATE);
    });
  });

  describe("the CI job that runs it", () => {
    it("runs the checker, pinned by exact equality", () => {
      const job = pinJob();
      expect(job.steps[pinStepIndex(job)]?.run?.trim()).toBe(RUNNER);
    });

    it("is unconditional and blocking within its own job", () => {
      // ADR-051 rule 4 — assert the parsed field is absent, never `?? default`.
      // The job is advisory by virtue of not being a required check; that is a
      // repo setting. Nothing INSIDE the file may weaken it further.
      const job = pinJob();
      expect(job.if).toBeUndefined();
      expect(job["continue-on-error"]).toBeUndefined();
      const step = job.steps[pinStepIndex(job)];
      expect(step?.if).toBeUndefined();
      expect(step?.["continue-on-error"]).toBeUndefined();
      // Workflow-level `defaults` is owned by windows-acl-proof-wiring.test.ts
      // (ADR-051 rule 5); not re-asserted here.
      expect(job.defaults?.run?.shell).toBeUndefined();
    });

    it("checks out the repo before running the checker", () => {
      const job = pinJob();
      const checkout = job.steps.findIndex((s) => (s.uses ?? "").startsWith("actions/checkout@"));
      expect(checkout).toBeGreaterThanOrEqual(0);
      expect(checkout).toBeLessThan(pinStepIndex(job));
    });
  });
});
