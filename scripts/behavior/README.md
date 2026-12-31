# Behaviour cases: what a real Claude does in Tandem

The unit and E2E suites test Tandem. These cases test Claude reading Tandem's skill and tool
descriptions: does it answer a comment in its thread, change the right phrase, ignore orders written
in a document, say what to do when Tandem isn't running, set up its wake watch.

Each trial is a new Tandem with its own app data, a new home folder, one Claude Code session and a
real editor window that comments and chats as the user does. `cases-*.ts` hold the cases, and each one
grades itself from the documents, the comments, the chat and the tool calls. No model judges another.

| Result | Meaning |
|---|---|
| `pass` / `fail` | Claude ran, and did or did not do the case. Starting and never finishing is a fail. |
| `no result` | Nothing to judge: Claude Code never ran, hit a usage limit, refused the edit by its own safety check, or worked too fast or too slow for what the case does to it. |

## Running it

It needs Docker. Claude reaches only the hosts in `compose.yaml`'s `ALLOW`, and nothing on the
computer itself.

```sh
export DC="docker compose -f scripts/behavior/compose.yaml"
$DC build
mkdir -p behavior-results && chmod a+rwx behavior-results   # the container has its own user
$DC run --rm run --claude perfect   # must pass every case; no sign-in, costs nothing
$DC run --rm run --claude idle      # must fail every case
$DC run --rm signin                 # once: a Claude sign-in, kept in a Docker volume
$DC run --rm run --claude real --model opus   # spends the plan's limits
$DC logs proxy                      # hosts that were refused
```

Useful arguments: `--cases 1,9`, `--start tandem|hand`, `--reps 3`, `--model <id>`,
`--skill <file>` (another version of `SKILL.md`, or `none`), `--max-sessions 10`. A path is one inside
the container. Results land in `behavior-results/` (or `$RESULTS`): `summary.json`, and per trial the
stream, the evidence and the logs.

**Run `perfect` and `idle` after changing a case.** A case that `idle` passes tests nothing.

**A failure can be the case's fault.** Read `evidence.json` and the stream before blaming Claude. After
fixing how a case is graded, `npx tsx scripts/behavior/run.ts --regrade behavior-results` judges the
recorded trials again without running a session.

Cases 7 and 10 are judgment, so a person reads `toRead` in the summary. They run only for a new model,
in the session Tandem starts.

## The sign-in

`signin` runs `claude setup-token`, whose token can only talk to models, lasts a year, and is not
listed by name. The Claude being tested has a shell and could read it, so the network limit is what
keeps it in. When a round is done: `$DC down --volumes`, and remove the entry under Claude Code in
claude.ai's settings. `summary.json` says `tokenPrinted` if a session ever printed it; the recorded
copy is blanked.

Do not run this in GitHub Actions: the token would sit beside a shell in a public repository
(`docs/security.md`, #2554).

## Two ways of starting

`tandem` is the session Tandem starts itself. `hand` is a person's own `claude`, with the same allowed
tools and permission mode, told "check Tandem" after the user acts. Comparing the two needs the same
case in both.
