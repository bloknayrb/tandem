import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * #1988 — on Linux the desktop shell starts its Node sidecar through
 * `tandem-reaper --exec-with-pdeathsig`, so the sidecar dies with the shell.
 * The only proof that mode works is `reaper/tests/exec_pdeathsig.rs` — most
 * importantly, that the parent-death signal follows the FORKING THREAD, which
 * is why the shell spawns from one long-lived thread. `rust-test` stubs the
 * reaper binary and never builds the crate, so those tests run only in the
 * advisory `reaper-build` job.
 *
 * #1994 — the launcher reaper must relay the supervisor's SIGTERM to Claude
 * and SIGKILL it after the grace, armed once. `reaper/tests/term_relay.rs` is
 * that proof, and on macOS the only one: it is `cfg(unix)` so the macos leg
 * runs it. A `cargo test` that compiled it to nothing would report 0 tests and
 * pass, the same trap as a Windows-gated spec no Windows job runs.
 *
 * ADR-051: an advisory job's guarantee is enforced by a wiring test inside
 * `check`. This one pins that the job runs `cargo test` on the reaper crate, on
 * an ubuntu and a macos leg, with nothing that would let it report success
 * without running. Steps are found by their `run` value, never by their `name`, and the
 * workflow is parsed rather than substring-matched, so a commented-out step
 * does not exist.
 */

type Step = { run?: string; if?: unknown; "continue-on-error"?: unknown };
type Job = {
  "runs-on"?: unknown;
  if?: unknown;
  "continue-on-error"?: unknown;
  strategy?: { matrix?: { os?: unknown; exclude?: unknown; include?: unknown } };
  steps?: Step[];
};

const workflow = parse(readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf-8")) as {
  jobs: Record<string, Job>;
};

const TEST_RUN = "cargo test --manifest-path reaper/Cargo.toml";

function reaperTestJob(): [string, Job, Step] {
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const step = (job.steps ?? []).find(
      (s) => typeof s.run === "string" && s.run.trim() === TEST_RUN,
    );
    if (step) return [id, job, step];
  }
  throw new Error(
    `.github/workflows/ci.yml: no step runs \`${TEST_RUN}\`. Without it the Linux sidecar ` +
      "trampoline's tests (#1988) run nowhere.",
  );
}

function legs(job: Job): string[] {
  const matrixOs = job.strategy?.matrix?.os;
  return Array.isArray(matrixOs) ? matrixOs.map(String) : [];
}

const readReaper = (rel: string) => readFileSync(path.join(ROOT, "reaper", rel), "utf-8");

describe("the reaper's tests run in CI (#1988, #1994, ADR-051)", () => {
  it("one job runs cargo test on the reaper crate", () => {
    const [id] = reaperTestJob();
    expect(id).toBe("reaper-build");
  });

  it("on an ubuntu leg, where the cfg(linux) tests exist", () => {
    const [, job] = reaperTestJob();
    const runsOn = String(job["runs-on"] ?? "");
    expect(runsOn.startsWith("ubuntu") || legs(job).some((os) => os.startsWith("ubuntu"))).toBe(
      true,
    );
  });

  it("and on a macos leg, where term_relay.rs is the relay's only proof (#1994)", () => {
    const [, job] = reaperTestJob();
    expect(legs(job).some((os) => os.startsWith("macos"))).toBe(true);
    // A matrix `exclude` naming macos would drop the leg the list still shows.
    expect(JSON.stringify(job.strategy?.matrix?.exclude ?? [])).not.toMatch(/macos/);
  });

  it("with no if: and no continue-on-error on the step or the job", () => {
    const [, job, step] = reaperTestJob();
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
    expect(job.if).toBeUndefined();
    expect(job["continue-on-error"]).toBeUndefined();
  });

  it("the test file it runs exists and holds the thread-death proof", () => {
    const source = readReaper("tests/exec_pdeathsig.rs");
    expect(source).toContain("fn the_child_dies_of_sigterm_when_its_forking_thread_ends()");
  });

  it("term_relay.rs holds the relay proofs under cfg(unix), never a linux-only gate (#1994)", () => {
    const source = readReaper("tests/term_relay.rs");
    expect(source).toMatch(/^#!\[cfg\(unix\)\]$/m);
    expect(source).not.toMatch(/^#!\[cfg\([^)]*target_os/m);
    for (const name of [
      "sigterm_to_the_reaper_ends_its_child",
      "a_child_that_ignores_sigterm_is_sigkilled_after_the_grace",
      "a_repeated_sigterm_does_not_postpone_the_sigkill",
    ]) {
      const at = source.indexOf(`fn ${name}()`);
      expect(at, name).toBeGreaterThan(-1);
      // The attributes right above the fn: #[test], no narrower cfg, and no
      // #[ignore], which `cargo test` reports as passed-by-skipping.
      const head = source.slice(source.lastIndexOf("}", at), at);
      expect(head, name).toContain("#[test]");
      expect(head, name).not.toMatch(/#\[cfg/);
      expect(head, name).not.toMatch(/#\[ignore/);
    }
  });

  it("the relay is armed only by the launcher modes, never by exec_with_pdeathsig (#1994, #1988)", () => {
    // A TERM mask left blocked by the exec-in-place mode would keep the
    // desktop sidecar from ever shutting down.
    const linux = readReaper("src/linux.rs");
    const exec = /pub fn exec_with_pdeathsig\([\s\S]*?\n\}\n/.exec(linux)?.[0];
    expect(exec, "exec_with_pdeathsig not found").toBeDefined();
    expect(exec).not.toMatch(/Relay|sigprocmask|sigaction/);
    for (const file of ["src/linux.rs", "src/macos.rs"]) {
      expect(readReaper(file), file).toContain("Relay::arm_before_fork()");
    }
  });
});
