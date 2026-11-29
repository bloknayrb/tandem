import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Every `CLAUDE.md` in the repository, repo-relative and forward-slashed.
 *
 * Since the root `CLAUDE.md` was slimmed (ADR-058, amended 2026-11-28), rules
 * live in colocated files too (`src/server/CLAUDE.md`, `src/client/CLAUDE.md`,
 * `tests/CLAUDE.md`). A test that asserts "no instruction file claims X" must
 * scan all of them, or a claim moved out of the root passes vacuously.
 *
 * The set is `git ls-files` unioned with untracked-but-not-ignored files, the
 * same selection `scripts/check-doc-links.mjs` uses, so a new file counts
 * before it is `git add`ed and a gitignored tree never does. `.claude/worktrees/`
 * and `node_modules/` are excluded by path as well, in case either is not
 * ignored in some checkout. A tracked file deleted from the working tree is
 * excluded too (it loads into no session), as `check-doc-links.mjs` does.
 *
 * `rootOnly: true` answers just the root file, for a positive assertion about a
 * passage that by decision stays in the root. `trackedOnly: true` drops the
 * untracked half: a negative scan wants a new, unstaged file included, but a
 * budget must not fail a developer's pre-push over a stray scratch CLAUDE.md
 * that is not part of the change (models-dev-allowance-wiring's rule).
 */
export const REPO_ROOT = join(import.meta.dirname, "..", "..");

export function claudeMdFiles(opts: { rootOnly?: boolean; trackedOnly?: boolean } = {}): string[] {
  if (opts.rootOnly) return ["CLAUDE.md"];
  const list = (args: string[]): string[] =>
    execFileSync("git", ["ls-files", "-z", ...args, "--", "CLAUDE.md", "**/CLAUDE.md"], {
      cwd: REPO_ROOT,
      encoding: "utf-8",
    })
      .split("\0")
      .filter(Boolean);
  const all = new Set([
    ...list([]),
    ...(opts.trackedOnly ? [] : list(["--others", "--exclude-standard"])),
  ]);
  const files = [...all]
    .map((p) => p.replace(/\\/g, "/"))
    .filter(
      (p) =>
        (p === "CLAUDE.md" || p.endsWith("/CLAUDE.md")) &&
        !p.startsWith(".claude/worktrees/") &&
        !p.split("/").includes("node_modules") &&
        // A file deleted from the working tree but not yet `git rm`'d is still
        // in the index; it loads into no session, so it is not counted.
        existsSync(join(REPO_ROOT, p)),
    )
    .sort();
  if (!files.includes("CLAUDE.md")) {
    throw new Error(
      all.has("CLAUDE.md")
        ? "claudeMdFiles(): the root CLAUDE.md is tracked but missing from the working tree; restore it or `git rm` it"
        : "claudeMdFiles(): the root CLAUDE.md is not in the set; is this a git checkout?",
    );
  }
  return files;
}
