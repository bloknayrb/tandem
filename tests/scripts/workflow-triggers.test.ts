import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WORKFLOW_DIR = path.join(ROOT, ".github/workflows");

/**
 * Repo-wide guard on the GitHub Actions patterns an outside pull request can
 * exploit (the December 2026 "attacker PRs" campaign; docs/security.md, the
 * #1949 entry).
 *
 * - `pull_request_target`, `workflow_run` and `issue_comment` run with the base
 *   repository's secrets and a write token while reacting to something an
 *   outsider controls. `claude-review-wiring.test.ts` already refused them in
 *   the review workflow; this extends that to every workflow.
 * - Author-controlled event text (titles, bodies, branch names, comments)
 *   interpolated into a `run:` body becomes shell code. Pass it through `env:`.
 *
 * This is a guard against an honest mistake, not a security control: a pull
 * request runs its own copy of this test, so it can edit both together.
 */

const files = readdirSync(WORKFLOW_DIR).filter((f) => /\.ya?ml$/.test(f));

type Step = { run?: string; name?: string; uses?: string };
type Workflow = {
  on?: unknown;
  true?: unknown;
  jobs?: Record<string, { steps?: Step[] }>;
};

function load(file: string): Workflow {
  return parse(readFileSync(path.join(WORKFLOW_DIR, file), "utf8")) as Workflow;
}

/** The trigger names, whichever form `on:` takes (string, list or map). */
function triggers(wf: Workflow): string[] {
  // YAML 1.1 readers turn a bare `on` key into `true`; `yaml` keeps "on".
  const on = wf.on ?? wf.true;
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on.map(String);
  if (on && typeof on === "object") return Object.keys(on);
  throw new Error("workflow has no `on:`");
}

const FORBIDDEN_TRIGGERS = ["pull_request_target", "workflow_run", "issue_comment"];

const AUTHOR_TEXT =
  /\$\{\{[^}]*github\.(head_ref|event\.(pull_request\.(title|body|head\.ref|head\.label)|issue\.(title|body)|comment\.body|review\.body|head_commit\.message|commits))/;

describe("workflow triggers and script bodies", () => {
  it("finds the workflows", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  for (const file of files) {
    it(`${file} uses no trigger that runs privileged on outsider input`, () => {
      const found = triggers(load(file)).filter((t) => FORBIDDEN_TRIGGERS.includes(t));
      expect(found).toEqual([]);
    });

    it(`${file} interpolates no author-controlled text into a run body`, () => {
      for (const [job, def] of Object.entries(load(file).jobs ?? {})) {
        for (const step of def.steps ?? []) {
          expect(step.run ?? "", `${job}: ${step.name ?? step.uses ?? "step"}`).not.toMatch(
            AUTHOR_TEXT,
          );
        }
      }
    });
  }
});
