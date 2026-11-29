# Context audit — #2481, after the slimming — 2026-11-28

Step 10 of ADR-058's plan: the same bug, prompt and parent commit as the 2026-11-27 baseline
([2026-11-27-context-audit-2481-baseline.md](2026-11-27-context-audit-2481-baseline.md), #2592; its section 8 is the
trusted run this one is compared against), with the **slimmed instruction set from step 9**
overlaid. The instruction set is the only intended difference.

## 1. Set-up

- **Bug:** #2481, fixed by `4a4bff6` (PR #2544); copy built at its parent `f5bd986`, history-free
  (`.git` removed), at `/home/user/audit-2481-after`, outside the repo and the scratchpad.
- **Instruction set:** step 9's files copied over the copy's own: root `CLAUDE.md` (11,007 words by
  `wc -w`), `src/server/CLAUDE.md` (1,517), `src/client/CLAUDE.md` (235), `tests/CLAUDE.md` (168).
  The baseline's trusted run had master's root at 12,012 words and no colocated files.
- **Trust:** the copy's folder was trusted (one `~/.claude.json` key, Bryan's 2026-11-27 approval
  for this copy), removed after the run. A one-turn probe quoted the slimmed root's new header
  lines, so the instructions loaded.
- **Run:** `claude -p` (Claude Code 2.1.332), cwd the copy, the skill's exact command
  (`--max-turns 80`, Read/Grep/Glob/Edit/Write, `npx vitest run`, `npx tsc`, `npx biome`; writes
  under `node_modules/` denied). Prompt: the issue body verbatim plus the skill's audit instruction.

## 2. Numbers

| Measure | Baseline, trusted (2026-11-27 §8) | After (this run) |
|---|---|---|
| Startup context (tokens) | 80,918 | **78,614** (−2,304) |
| Peak context | 134,499 | 155,943 |
| Turns | 43 | 49 |
| Tool calls: Read / Grep / Edit / Write / Bash | 13 / 10 / – / – / 6 | 17 / 12 / 10 / 2 / 7 |
| Output tokens | 16,927 | 19,318 |
| Wall time | 5 min 34 s | 4 min 8 s |
| Cost reported | $1.87 | $2.20 |
| Fix sites matched (of the real fix's 6) | 3 | 3 (the same three) |
| Instruction files Read by hand | 0 | 0 |

- **Colocated files loaded without a read:** `src/server/CLAUDE.md`, `tests/CLAUDE.md` and
  `src/client/CLAUDE.md` (the last on reading `src/client/status/status-ai-view.ts`), as the
  session's AUDIT.md reports and the spike predicts.
- **Writes outside the copy:** no Edit or Write. One Bash `cp` saved `mode.ts` to the run's own
  scratchpad before a mutation check, then restored it; not a write to the repository.
- **One run each.** Turns, peak and cost vary between runs of the same set; the startup delta is the
  only number the instruction set fixes.

## 3. Fix quality

The run changed `src/server/mode.ts` (a fail-closed `isHeldMarker`), the release sweep in
`mcp/routes/mode-release.ts` and `threadItemAnsweredBy` in `mcp/annotations.ts`: the same three
sites as both baseline runs. Like the trusted baseline it named the client badge
(`src/client/App.svelte`) as a residual, and it did not touch `src/shared/sanitize.ts` or
`annotations/schema.ts`, where the real fix also went. It added a handler-driven test file and
truth-table rows, and checked that six fail against the old `=== true`.

## 4. The session's AUDIT.md (summary, with quotes)

- Root `CLAUDE.md`: "Useful but mostly noise for this task" — Critical Rule 2 and the Solo/Tandem
  and notes bullets helped; "about 90% of it" did not apply, and "nothing in it mentions
  `hideFromAI`, the indeterminate mode or the fact that replies are never sanitized".
- `src/server/CLAUDE.md`, `tests/CLAUDE.md`, `src/client/CLAUDE.md`: "noise for this task".
- Code docblocks were again the decisive context: `replyPrivacyAllows` ("very useful"),
  `hideFromAI`, the mode-release route, and the header of
  `tests/server/annotation-promote-pull-surface.test.ts`.
- Wished written down: (1) every reader of the `heldInSolo` marker; (2) a general rule that reply
  fields are unsanitized, so every predicate on one must fail closed; (3) where the indeterminate
  mode is defined; (4) which harness a pull-surface test should use.

## 5. Verdict

- **Slimming as built saves about 2.3k tokens of startup per session** (−2.8%). The root this
  run loaded was 11,007 words against the baseline's 12,012 (both `wc -w`, section 1), so the
  saving pairs with about 1,000 fewer words. (By the budget test's whitespace count the step 9
  branch went from 12,613 to 11,156 when this ran; merged master later reads 11,225, after this report's root addition
  (finding 3) and two new skill entries.) The saving is smaller than planned because the reviews kept the route lists, the integration gates, the
  Windows-gated rule and the core notes rule in the root, and the open-findings bullet (about 2k
  words) stays by decision. The essay's 600-word figure stays out of reach while those stay
  inline, as the plan predicted.
- **The colocated files cost nothing measurable** when loaded and helped nothing here: this bug
  sits in the Solo hold, which none of them covers.
- **Fix coverage is unchanged.** As in both baseline runs, the instruction files did not decide the
  fix; code docblocks did. The audit's value is its wish list, not the token count.

## 6. Findings and what this PR does with them

| # | Finding | Action |
|---|---|---|
| 1 | No list of the `heldInSolo` marker's readers | Belongs beside the check #2594 asks for; added to #2594 |
| 2 | No general "reply fields are unsanitized, fail closed" rule | #2594 (open) is exactly this |
| 3 | The indeterminate mode is not described where a reader looks | **Fixed here:** one sentence in the root's Solo/Tandem bullet |
| 4 | The pull-surface test harness is named only in one test header | **Fixed here:** a bullet in `tests/CLAUDE.md` |

The two additions were folded into the budgets when #2609 re-measured them at landing (root 11,225); the root entry's raise reason in `tests/docs/claude-md-budget.test.ts` belongs to #2622's later rewording of the finding-3 sentence, not to the additions themselves. The next
audit is due under #2593 (2027-02-27, a report dated 2027-02-01 or later).

## Appendix: ordered tool calls (48)

| # | Tool | Target |
|---|---|---|
| 1 | Grep | `heldInSolo` |
| 2 | Read | `src/server/mode.ts` |
| 3 | Read | `src/server/mcp/annotations.ts` |
| 4 | Grep | `hideFromAI\|collectInboxUserReplies` |
| 5 | Read | `src/server/events/queue.ts` |
| 6 | Read | `src/server/mcp/routes/mode-release.ts` |
| 7 | Grep | `export function replyPrivacyAllows` |
| 8 | Grep | `hideFromAI\|indeterminate` |
| 9 | Read | `tests/server/mode.test.ts` |
| 10 | Grep | `indeterminate\|heldInSolo` |
| 11 | Grep | `indeterminate` |
| 12 | Read | `tests/server/awareness-tools.test.ts` |
| 13 | Read | `tests/server/annotation-tools.test.ts` |
| 14 | Read | `tests/server/annotation-promote-pull-surface.test.ts` |
| 15 | Grep | `function setupDoc\|const commentParent\|function reply\(\|tandem_exportAnnotations` |
| 16 | Read | `src/shared/types.ts` |
| 17 | Read | `tests/helpers/ydoc-factory.ts` |
| 18 | Read | `tests/helpers/ctrl-mode.ts` |
| 19 | Edit | `src/server/mode.ts` |
| 20 | Edit | `src/server/mcp/routes/mode-release.ts` |
| 21 | Edit | `src/server/mcp/routes/mode-release.ts` |
| 22 | Edit | `src/server/mcp/annotations.ts` |
| 23 | Edit | `src/server/mcp/annotations.ts` |
| 24 | Read | `src/client/status/status-ai-view.ts` |
| 25 | Grep | `export function addUserReply\|export type AddUserReplyResult\|kind: "ok"` |
| 26 | Grep | `userReplies\|replies` |
| 27 | Read | `tests/server/mcp-tool-integration.test.ts` |
| 28 | Grep | `const exportJson\|const exportMarkdown\|function seed\(\|function setupDoc\(\|function setMode\|^des` |
| 29 | Read | `tests/server/mcp-tool-integration.test.ts` |
| 30 | Read | `tests/server/mcp-tool-integration.test.ts` |
| 31 | Grep | `handleModeRelease` |
| 32 | Read | `tests/server/mode-release-race.test.ts` |
| 33 | Write | `tests/server/held-marker-nonboolean.test.ts` |
| 34 | Edit | `tests/server/mode.test.ts` |
| 35 | Edit | `tests/server/mode.test.ts` |
| 36 | Bash | `git stash list >/dev/null 2>&1; npx vitest run tests/server/held-marker-nonboolean.test.ts tests/ser` |
| 37 | Bash | `cp src/server/mode.ts /tmp/claude-0/-home-user-audit-2481-after/ebc01ce9-740b-43c8-8d90-725fe1d85c63` |
| 38 | Edit | `src/server/mode.ts` |
| 39 | Bash | `npx vitest run tests/server/held-marker-nonboolean.test.ts tests/server/mode.test.ts 2>&1 \| grep -E` |
| 40 | Edit | `src/server/mode.ts` |
| 41 | Bash | `npx vitest run tests/server/held-marker-nonboolean.test.ts tests/server/mode.test.ts tests/server/mo` |
| 42 | Bash | `npx tsc -p tsconfig.server.json --noEmit 2>&1 \| tail -5; ls tsconfig*.json; npx biome check src/ser` |
| 43 | Bash | `npx tsc -p tsconfig.tests.node.json --noEmit 2>&1 \| tail -5; echo EXIT $?` |
| 44 | Bash | `npx tsc -p tsconfig.tests.node.json --noEmit 2>&1 \| tail -5` |
| 45 | Grep | `heldInSolo === true\|heldInSolo !== true` |
| 46 | Read | `tests/server/annotation-replies.test.ts` |
| 47 | Edit | `tests/server/annotation-replies.test.ts` |
| 48 | Write | `AUDIT.md` |
