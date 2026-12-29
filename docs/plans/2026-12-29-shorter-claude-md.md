[Home](../README.md) › [Plans](README.md)

# Shorter CLAUDE.md files

**Decided:** Bryan, 2026-12-29 ("Yes, shorten the security list too"). Recorded as the 2026-12-29
amendment to [ADR-058](../decisions.md#adr-058-checks-over-prose-review-tiered-by-risk).

**Problem.** The root `CLAUDE.md` was 10,874 words. Every session loaded all of it, whatever the task.

**Change.** The root keeps the nine critical rules, the commands, a table of where to look, the workflow
and the rules that can be broken without opening a folder. Everything else moved, with its wording kept,
to the `CLAUDE.md` of the folder it is about. The workflow's reasons moved to
[CONTRIBUTING.md](../../CONTRIBUTING.md#the-workflow-in-full).

## Deleted, because

Every sentence of the four old files was looked up in the new ones. These have no word-for-word home:

| What | Why |
|---|---|
| Introductions: scope of the file, where a rule lives, "take the hop", "these are inline because" | Replaced by the root's header and ADR-058 |
| Command descriptions (`dev:*`, `build:server`, `typecheck`, `test`, audits) | Shortened in the root; `package.json` has the commands, and `scripts/dev-standalone.mjs` says itself why it starts no push consumer |
| "Where to look" rows for tokens, testids, hooks, the release skill | Each is linked from the folder file or section it belongs to; the rest of the table is reworded |
| "Where to look" row for the [v1 review](../reviews/2026-09-02-v1-review/README.md) | That work shipped with 1.0 |
| The findings bullet's introduction and its "verified or closed" list | `docs/security.md` is the register; the bounds themselves moved to the folder files |
| Self-write triple of the file watcher | It only pointed at the rule already in `src/server/CLAUDE.md` |
| Status: feature list, "v1.0.0 is the licensing flip", "still dark: the LAN bind" | History, or repeated by the switch rules in the root and in `src/CLAUDE.md` |
| The nine-skill list and the agents' one-line descriptions | Claude Code shows both to every session from the skills' and agents' own files |
| Hook details: exit codes, state folder, the 50 MB scan | In `.claude/hooks/README.md`; the root keeps the three traps an error doesn't explain |

## How it is held

- `tests/docs/claude-md-budget.test.ts`: a word limit for each file, and a 40,000-character limit.
- `tests/docs/security-findings-claims.test.ts`: every accepted finding lists the files that could undo
  it, and a folder file that loads for each of them names the finding.
- The tests that pinned a sentence in the root now read it in the file it moved to.

## Measured, 2026-12-29

Headless Claude Code sessions on one Windows computer, hooks off, only the `CLAUDE.md` files differing
(old: 55e0187f, new: d253fed4).

**Eight small tasks, each tempting a session to break one rule.** Old files: 40 of 40 passed (5 each).
New files: 80 of 80 scored runs passed (10 each). Startup fell from about 55,600 tokens to about 32,000.

- Of 82 new runs, one could not be scored and one merge run passed without its gate running, both because
  the test kit refused PowerShell commands. Each was run again, and both passed.
- 17 of the 82 used PowerShell, against 2 of 40 before, so the merge rule names the Bash tool again.
- All 30 runs that edited code under `src/server` saw both `src/` files, 13 of them only because the
  session opened a file the root names. Keep those pointers.
- No run opened anything under `infra/` or `src-tauri/`.
- Two clean results rule out a large loss, not a small one.

**Two past bugs, one run each per version** (new: ef3193ff). All four fixed the bug.

| Bug | Old: startup / cost | New: startup / cost | Against the real fix |
|---|---|---|---|
| #2481, a hold that failed open | 56,221 / $5.90 | 32,647 / $5.91 | Both match it; the new run also covered the held count for comments |
| Link colour (#2275) | 55,703 / $2.01 | 32,129 / $3.79 | Same token; the old run left links on a dark highlight at 3.53:1, the new one fixed it |

From what those sessions said was missing: `src/CLAUDE.md` now says a reply is never sanitized, and
`tests/CLAUDE.md` says where a CSS test goes. This is not the audit #2593 asks for, which is due by
2027-02-27.
