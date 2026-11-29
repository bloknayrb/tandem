# Tandem hook scripts

Wired in `.claude/settings.json`. Each script's purpose is documented in its first 2-3 comment lines (`head -3 *.sh` reveals all of them at once).

**Hook semantics:**
- `PreToolUse` hooks exit `2` to block the tool call. **A blocking hook writes its reason to stderr**: on exit 2 the model is shown stderr and nothing else, so a reason on stdout blocks the call and explains nothing. The reason names the hook and says what to do next. `tests/scripts/blocking-hooks.test.ts` runs the hooks and pins both.
- `PostToolUse` hooks exit `0` (warnings only — they emit to stderr but never block). On exit 0 that stderr is shown to the user, not the model, so these warnings do not reach the agent that made the edit; they are not checks (ADR-058).
- **Exception: `check-token-violation.sh` exits `2` on a violation and carries `continueOnBlock: true` in `.claude/settings.json`, which turns that exit-2 into an in-turn self-correction rather than a halted turn** — see the script's own header comment. It is the one `PostToolUse` hook that does not follow the blanket exit-`0` rule above.
- Workflow-nudge hooks never block, and speak to the model through `_ws_emit_context` (`hookSpecificOutput.additionalContext` JSON on stdout). On exit 0 Claude Code shows stderr to the user only, never the model, so a nudge on stderr reached nobody who could act on it. `tests/scripts/hook-nudge-context.test.ts` fails on a `nudge-*.sh` that writes stderr itself.
- Per-session state lives in `.claude/.workflow-state/<session_id>/` (gitignored, pruned at SessionStart after 7 days via `sessionstart-prune-state.sh`).

## Inventory (19 scripts + 2 `.mjs` helpers)

### Shared / helper

- **`_workflow-state.sh`** — Shared helpers for workflow-nudge hooks, including `_ws_emit_context` (one JSON object per run: jq, then node, then stderr as a last resort). Sourced, not executed.
- **`review-tier.mjs`** — The ADR-058 tier classifier `nudge-plan-review.sh` calls: prints `A`, `B` or `outside` for a path against `.claude/review-tiers.json`, and `A` on any error. A file inside `.claude/worktrees/<name>/` is classified by its path below the worktree root.

### SessionStart

- **`sessionstart-prune-state.sh`** — Prunes workflow-state directories older than 7 days.

### PreToolUse — `Edit|Write` matcher

- **`block-sensitive.sh`** — Blocks an edit whose path ends in `.env` or `package-lock.json`, and nothing else. Exits 2 on match. It does **not** cover `src-tauri/Cargo.lock`, `.env.local` or `.env.example` — those edits pass, so of the release skill's two never-hand-edit lockfiles only `package-lock.json` is enforced here. The block message gives the way through: regenerate the lockfile with `npm install --package-lock-only` (also how a merge conflict in it is resolved, after taking one side whole), and ask the user for a `.env` change.
- **`nudge-plan-review.sh`** — Warns when a `.claude/plans/*.md` was written this session but no `Agent` tool has run before a source edit. One-shot per plan. Also (ADR-058) warns once per session on a Tier A edit made before any plan was written, classifying the path with `review-tier.mjs` against `.claude/review-tiers.json`, and records the files the session creates so a new test file stays Tier B.

### PreToolUse — `Bash` matcher

- **`block-no-verify.sh`** — Blocks a command containing the long `--no-verify` flag anywhere in its text (including inside a heredoc). Only that one flag: the short `-n` and `HUSKY=0` are not matched. Fail-closed on parse error, which includes `node` missing from PATH: every Bash call is then blocked, and the message says so. A commit message or PR body that only mentions the flag is blocked like any other command; the message says to put the text in a file with the Write tool (a heredoc is a command, so it is blocked too) and pass the file (`git commit -F`, `gh pr create --body-file`).
- **`nudge-simplify-before-commit.sh`** — Warns on `git commit` when source edits have happened since last `/simplify`. One-shot per edit batch.

### PreToolUse — `ExitPlanMode` matcher

- **`block-plan-without-agent-review.sh`** (+ `block-plan-without-agent-review.mjs`) — Blocks plan approval unless the session transcript shows an `Agent`/`Task` call *after* the most recent write to a plan file under `~/.claude/plans/`. Project-level `<repo>/.claude/plans/` is deliberately excluded. Also blocks when the transcript has no Write/Edit to a plan file under `~/.claude/plans/` at all. Bypass by prepending `Agent feedback incorporated` to the plan body. Fail-closed on a missing or unreadable transcript, on any failure of the gate itself (the wrapper turns a crash or a missing `node` into a block), and on plan paths that don't `realpath` under `~/.claude/plans/`. **A transcript over 50 MB is scanned from its last 50 MB** rather than refused (refusing left a long session unable to approve any plan). The tail can only be stricter than a full scan: a plan written before the tail is not seen, so the gate blocks until the plan is saved again and reviewed, and its message says the scan was partial.

### PostToolUse — unmatched (every tool)

- **`track-workflow-events.sh`** — Records markers used by nudge hooks: `last-plan-write`, `last-source-edit`, `last-agent-call`, `last-simplify`, `last-commit`. Clears `stop-nudged` marker on successful commit so the stop reminder can re-fire after the next edit cycle. Fast-paths uninteresting tools to skip the node spawn.

### PostToolUse — `Edit|Write` matcher

- **Worktree guard (all four edit-time checkers below):** `typecheck-on-edit`, `svelte-check-on-edit`, `related-test` and `format-on-edit` exit 0 for a file under `.claude/worktrees/` or outside `$CLAUDE_PROJECT_DIR`. The hook runs with the main checkout as cwd, so it would typecheck or test a tree that does not contain the edit; the worktree's own verify stage is the check (see `docs/plans/2026-09-06-open-issues-sweep.md`).
- **`typecheck-on-edit.sh`** — Runs `tsc --noEmit` after `.ts`/`.tsx` edits. Uses the appropriate tsconfig based on file path.
- **`svelte-check-on-edit.sh`** — Runs `svelte-check` after `.svelte` edits. Opt-out: `TANDEM_SKIP_SVELTE_CHECK=1`.
- **`format-on-edit.sh`** — Runs Biome format on edited files.
- **`related-test.sh`** — Runs matching vitest after source edits. Maps `src/{area}/` to `tests/{area}/` via basename matching. Opt-out: `TANDEM_SKIP_RELATED_TEST=1`. **A zero-match still exits 0 silently** — unlike the ambiguous-match branch, which at least warns — so the *absence* of a "Running related test:" line means no test ran, not that tests passed. **Both `.svelte.ts` naming conventions now resolve (#1408).** `basename X.svelte.ts .ts` leaves `X.svelte`, which matched only a suite literally named `X.svelte.test.ts`; a fallback now retries as `X.test.ts` **when the first lookup found nothing**, so no previously-matching file changes behaviour. Measured at the time of the fix: of 56 `src/client/**/*.svelte.ts` modules, 5 already matched, **19 newly arm a per-edit vitest run** (`useMarginPositions`, `useTandemSettings`, `useTheme`, `useTabOrder` among them), and 32 have no suite either way and stay silent. That is the point of the fix, but it does make edits in those 19 slower. To offset that, it now invokes vitest's entry directly instead of through `npx`, which roughly halves a one-file run — **but a bare relative `node_modules/…` is not equivalent to `npx`**, which also searches ancestor `node_modules/.bin`. A git worktree has `tests/` (tracked) and no `node_modules` (not), so the direct path would have died with `ERR_MODULE_NOT_FOUND` into the trailing `|| true` and printed "Running related test:" for a run that never happened — re-creating #1408's silent zero one layer down. It therefore walks up for the entry and keeps `npx` as the fallback, and a non-zero exit now prints an explicit `✗ Related test FAILED` line. `tests/scripts/e2e-guard-wiring.test.ts` pins both transports and `tests/docs/related-test-hook-claims.test.ts` pins the fallback plus the no-collision precondition it depends on.
- **`check-console-log.sh`** — Warns on `console.log()` in `src/server/` (Critical Rule #3 — stdout is reserved for the MCP wire).
- **`check-extract-markdown.sh`** — Warns on `extractMarkdown()` usage in `src/server/` files other than `convert.ts` (Critical Rule #5 — shifts offsets relative to annotation coordinate system).
- **`check-ymap-keys.sh`** — Warns on raw Y.Map key strings (Critical Rule #1 — must come from `src/shared/constants.ts`).
- **`check-raw-transact.sh`** — Warns when raw `*.transact(` appears outside the ADR-031 helpers' file (`src/shared/origins.ts`) and existing test fixtures.
- **`check-token-violation.sh`** — Delegates to `scripts/check-semantic-tokens.ts` for raw hex/rgba in `src/client/`. Carries its own worktree guard: the scanner exempts files by their path relative to the checkout it runs from, so a file it exempts (`svelte-harness/Harness.svelte`, say) was reported as a violation when edited in another worktree. Its guard also recognises a Windows drive path as absolute, which the guard in `typecheck-on-edit`, `svelte-check-on-edit`, `related-test` and `format-on-edit` does not, so it skips a sibling worktree on Windows too. It tests for `.claude/worktrees/` in the path below `$CLAUDE_PROJECT_DIR` when the file is inside it (a drive path compared without regard to case), so a session whose project directory is itself such a worktree still scans its own edits.

### PostToolUse — `Bash` matcher

- **`nudge-pr-review.sh`** — After a successful `gh pr create`, nudges to run `/pr-review-toolkit:review-pr`.

### Stop

- **`stop-cycle-check.sh`** — Fires every agent turn end. If the session has uncommitted source edits, emits an informational nudge. Once per edit cycle: a successful commit clears its marker (in `track-workflow-events.sh`), so it fires again after the next round of edits.

## How to add a new hook

1. Write the `.sh` script with a `# PreToolUse|PostToolUse|... hook: <purpose>` header in the first 2 lines.
2. Wire it in `.claude/settings.json` under the matching event + matcher.
3. Add an entry above in the matching subsection of this README.
4. If the hook stores per-session state, route writes through `_workflow-state.sh` helpers so the state-dir pruning logic catches it.
