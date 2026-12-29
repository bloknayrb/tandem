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
