# What the launched Claude Code says when it refuses (#2339, #2387, #2678, #2727)

Measured 2026-12-24 on Claude Code 2.1.358, Linux, against a stand-in API server on this computer,
with the flags the launcher passes (`CLAUDE_STREAM_JSON_FLAGS`). Read by
`src/server/launcher/cli-verdicts.ts`. The parts that were **not** seen are in the last section.

## A tool call the safety check never judged

`--permission-mode auto` sends each tool call that no allow rule covers to Claude Code's own safety
check. When there is no check, or it gives no answer, the call is refused and the turn goes on.

- The turn's `result` lists the call in `permission_denials` with an `auto_mode_unchecked` field:
  - `no_check_in_session`: this session has no check at all. Seen with telemetry off, with feature
    flags off, and behind a gateway that does not pass the check on.
  - `no_verdict`: the check was asked and gave no answer.
- The same `result` says `subtype: "success"`, `is_error: true`, `terminal_reason: "completed"`,
  `api_error_status: null`, and has an `errors` entry ending in `[auto_mode_unchecked]`. So
  `is_error` alone does not mean the turn failed: Claude spoke, and the child stays up and takes the
  next turn.
- Adding the tool to `--allowedTools` makes the same call run, because an allow rule is decided
  before the check.

`CLAUDE_CODE_AUTO_MODE_SERVER=0` brings back the older check that runs without the server's. Claude
Code's documentation says v2.1.345 and later ignore it from 2027-02-16, outside cloud sessions.
Tandem never sets it.

## A start that is refused

With `CLAUDE_CODE_STARTUP_FAILURE_RESULTS=1` (2.1.274 and later), a refused start writes a `result`
with a `startup_failure_reason` before it exits 1. Under `--resume`:

| Cause | `startup_failure_reason` |
|---|---|
| Transcript missing, empty or corrupt | `resume_target_not_found` (also "No conversation found with session ID" on stderr) |
| `~/.claude.json` is not valid JSON | `config_file_invalid` |
| Unknown flag, or a `--settings` / `--mcp-config` file that is missing | none: stderr only, no `result` |

The other reasons come from the Agent SDK documentation (`SDKStartupFailureReason`). Only the first
row says anything about the saved conversation, so it is the only reason that clears it. A start
that fails with no reason at all (the last row, a crash, or Claude Code before 2.1.274) keeps the
conversation once and clears it when the next start fails the same way (`shouldClearSession`): a
conversation that crashes Claude Code as it loads would otherwise never end.

## Not seen

- **The stop after an account switch.** Claude Code's documentation says a resume under a different
  account or API key is stopped before anything is sent, and that `--allow-account-switch` (2.1.341
  and later) carries on. It could not be produced, neither here with made-up credentials nor on a
  signed-in Windows laptop: the documentation says it is being rolled out. The texts
  `saysAccountChanged` looks for are from the documentation and the program file, not from a run.
  The documented reasons include none for this stop. Checking it for real needs a second valid
  account or API key on a machine where the stop is switched on.
- **Whether carrying on holds.** If a later resume on the same new account is stopped again, Tandem
  asks again. Nobody has seen whether it is.
- **Windows and macOS.** Everything above ran on Linux.
