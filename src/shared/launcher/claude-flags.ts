/**
 * How Tandem starts Claude Code: its command-line flags, and which of Tandem's
 * tools it may use without asking.
 */

/** Pre-approved in a launched session (#2286): server-state reads, annotation
 * work and chat. None of them opens, writes, renames or exports a file, none
 * changes document content (content edits reach disk through autosave), and
 * none destroys a record the user cannot get back. `tandem_diagnostics` does
 * spawn one process — `runDoctor`'s static `npm ls -g` probe — but it takes no
 * input, so the model cannot steer it. */
export const TANDEM_PREAPPROVED_TOOLS = [
  "tandem_checkInbox",
  "tandem_reply",
  "tandem_status",
  "tandem_listDocuments",
  "tandem_switchDocument",
  "tandem_scratchpad",
  "tandem_getTextContent",
  "tandem_getOutline",
  "tandem_getContext",
  "tandem_getAnnotations",
  "tandem_getActivity",
  "tandem_search",
  "tandem_resolveRange",
  "tandem_diagnostics",
  "tandem_comment",
  "tandem_annotationReply",
  "tandem_editAnnotation",
  "tandem_resolveAnnotation",
] as const;

/** Left to auto mode's classifier in a launched session (#2286): each can open
 * a caller-named path (#1666), change document content that autosave writes
 * back, write, rename, export, restore or close a file-backed document, or —
 * `tandem_removeAnnotation` — permanently delete a user's shared comment and
 * its whole reply thread, which has no undo. */
export const TANDEM_CLASSIFIER_GATED_TOOLS = [
  "tandem_open",
  "tandem_edit",
  "tandem_appendContent",
  "tandem_editList",
  "tandem_save",
  "tandem_rename",
  "tandem_close",
  "tandem_convertToMarkdown",
  "tandem_applyChanges",
  "tandem_exportAnnotations",
  "tandem_restoreBackup",
  "tandem_removeAnnotation",
] as const;

/**
 * The allow rules that pre-approve SOME of Tandem's MCP tools in a launched
 * session (#2286, ADR-047 §4 amendment 2026-10-28).
 *
 * Only `TANDEM_PREAPPROVED_TOOLS` are listed. A matched allow rule is decided
 * before auto mode's classifier, and the launched session reads third-party
 * text (opened documents, imported comments, chat) with nobody watching, so a
 * tool that can reach a file the user owns stays with the classifier — see
 * `TANDEM_CLASSIFIER_GATED_TOOLS`. Bryan chose this narrow grant over the full
 * `*` grant on 2026-10-28. `tests/server/launcher/allow-rules-coverage.test.ts`
 * fails on a registered tool that is in neither list, so whoever adds a tool
 * decides which side it sits on.
 *
 * Since Claude Code 2.1.299 an MCP allow rule matches a server's WHOLE
 * normalized name only, never a prefix, so each tool gets one rule per
 * spelling a user can have registered:
 *
 *   - `mcp__tandem__<tool>` — the entry `tandem setup` writes (server name
 *     `tandem`, whether it is the direct-HTTP entry or the stdio bridge).
 *   - `mcp__plugin_tandem_tandem__<tool>` — the plugin's server: `plugin.json`
 *     names it `tandem`, and Claude Code normalizes `plugin:tandem:tandem`.
 *
 * The opt-in channel shim's server (`tandem-channel`) is deliberately absent.
 * A user-scope `tandem-channel` entry does load in a supervised session
 * (smoke S1 on Windows, #2358, 2026-11-26), but the session never takes a turn
 * from it (see `CLAUDE_STREAM_JSON_FLAGS`), and with ownership on its one tool,
 * `tandem_reply`, is refused for the launcher's own child (`channelReplyGate`):
 * pre-approving it would grant nothing.
 *
 * An unmatched rule is a silent no-op, not an error, so a wrong spelling here
 * fails toward "auto mode alone decides" rather than toward a crash.
 *
 * An unlisted Tandem tool is screened by the classifier as any other tool is;
 * where auto mode is disabled it is refused (there is no approval surface).
 */
export const TANDEM_MCP_ALLOW_RULES: readonly string[] = allowRulesFor(TANDEM_PREAPPROVED_TOOLS);

function allowRulesFor(tools: readonly string[]): string[] {
  return ["mcp__tandem__", "mcp__plugin_tandem_tandem__"].flatMap((prefix) =>
    tools.map((tool) => `${prefix}${tool}`),
  );
}

/**
 * What `LauncherSettings.skipSafetyCheck` pre-approves on top of
 * `TANDEM_PREAPPROVED_TOOLS`: changing and saving a document that is already
 * open. `tandem_open` is deliberately absent. It opens any text file on the
 * computer (#1666), so with it here a document's hidden text could rewrite the
 * instruction files other AI tools obey; without it Claude reaches only what
 * the user, or a checked call, opened. The rest of
 * `TANDEM_CLASSIFIER_GATED_TOOLS` stays with the check too.
 */
export const TANDEM_CHECK_SKIPPED_TOOLS = [
  "tandem_edit",
  "tandem_appendContent",
  "tandem_editList",
  "tandem_save",
] as const satisfies readonly (typeof TANDEM_CLASSIFIER_GATED_TOOLS)[number][];

/** The allow rules `skipSafetyCheck` adds to `--allowedTools`. */
export const TANDEM_CHECK_SKIPPED_ALLOW_RULES: readonly string[] = allowRulesFor(
  TANDEM_CHECK_SKIPPED_TOOLS,
);

/**
 * Flag prefix the supervisor passes to `claude`, ahead of the
 * session-selection flag (`--session-id` / `--resume`).
 *
 * `-p` + the two `stream-json` formats put the CLI in headless streaming mode:
 * it emits one JSON object per line on stdout and reads user turns as one JSON
 * object per line on stdin. `--verbose` is what makes the CLI emit the full
 * envelope stream rather than just a final answer — the supervisor needs the
 * `{"type":"result",...}` line to know a turn has finished, which is what gates
 * its wake-turn coalescing (see `SUPERVISOR_WAKE_PROMPT`).
 *
 * `--verbose` is NOT a readiness signal: the CLI emits no turn envelope until it has received a
 * turn, so there is no handshake (see `SUPERVISOR_INITIAL_PROMPT`). Claude Code 2.1.333+ may also
 * print `keep_alive` lines (timing unmeasured), not readiness or receipt: `stream-envelope.ts`.
 *
 * **`--permission-mode auto` and `--allowedTools` (#2286, ADR-047 §4
 * amendment 2026-10-28).** A supervised session has no approval surface, so
 * before this it could call Tandem's tools only when Claude Code happened to
 * start a `-p` session in auto mode. Claude Code 2.1.302 changed that default
 * to `default` (manual) for third-party providers, telemetry-off and fresh
 * installs, and every `tandem_*` call from a launched session was then refused.
 * The two flags make the posture explicit and are BOTH needed:
 *
 *   - `--permission-mode auto` restores what most launched sessions already got
 *     before 2.1.302: Claude Code's classifier, not a person, decides risky
 *     actions. It is a CLI flag, so it outranks a user's own
 *     `permissions.defaultMode` for this session (managed policy still wins).
 *     Where auto mode is unavailable (managed `disableAutoMode`, a model or plan
 *     without it) the CLI degrades to `default` rather than refusing to start —
 *     measured on 2.1.312 — and then:
 *   - `--allowedTools` keeps Tandem's read, annotate and chat tools
 *     (`TANDEM_PREAPPROVED_TOOLS`) working regardless of mode. Those calls skip
 *     the auto-mode classifier too, which is why the grant is narrow: the
 *     `TANDEM_CLASSIFIER_GATED_TOOLS` (`tandem_open`, `tandem_save`, …) are NOT
 *     listed, stay with the classifier, and are refused where auto mode is
 *     unavailable or has no check to run. `TANDEM_CHECK_SKIPPED_TOOLS` is the
 *     user's opt-in out of that. See ADR-047 §4's amendments and
 *     `docs/security.md`.
 *
 * The allow list is ONE comma-joined token, so the CLI's variadic
 * `<tools...>` parser cannot swallow a following argument. No shell is involved
 * on any OS (POSIX execs `claude` through the reaper; Windows resolves only a
 * `.exe`), so no rule is ever shell-expanded. Both pairs sit in this shared prefix so
 * the `--session-id` AND `--resume` arms carry them — whether a resumed `-p`
 * session keeps its creation-time mode is unestablished, and passing it on
 * both arms avoids depending on it. `--permission-prompts none` was considered
 * and not adopted: it names the posture but grants nothing.
 *
 * Lives here (not in `supervisor.ts`) because the spawn path and the stub-CLI
 * test harness must agree on it byte-for-byte; a drift between them would make
 * the harness green while the shipped launcher spoke a different protocol.
 *
 * **No `--dangerously-load-development-channels server:tandem-channel` here, and
 * do not re-add it.** It was carried on this vector until 2026-08-07 and never
 * did anything, for two independent reasons:
 *
 *   1. Claude Code parses the dev-channels flag only on the interactive path —
 *      the parse sits inside an `if (!isNonInteractiveSession)` branch (read
 *      statically from 2.1.223). `-p` above *is* that non-interactive mode, so
 *      the flag is dropped before it can register anything.
 *   2. Independently of the parse, #1266 measured the end-to-end behaviour
 *      against a real binary (`docs/spikes/channel-push-stream-json.md`): under
 *      these exact flags the shim loads and receives the frame, but the session
 *      never takes a turn. That is why `supervisor.ts` subscribes to the event
 *      queue in-process and writes wake turns onto the child's stdin instead.
 *
 * Deleting it removes nothing a supervised session was using. It stays correct
 * for a *hand-launched* interactive session, where it is the only mechanism
 * that works — see `docs/troubleshooting.md`. A regression pin in
 * `tests/server/launcher/supervisor.test.ts` guards this, because every other
 * assertion here slices by `.length` and so is green with or without it.
 */
export const CLAUDE_STREAM_JSON_FLAGS: readonly string[] = claudeStreamJsonFlags(false);

/** `CLAUDE_STREAM_JSON_FLAGS`, with or without the user's `skipSafetyCheck`. */
export function claudeStreamJsonFlags(skipSafetyCheck: boolean): string[] {
  const rules = skipSafetyCheck
    ? [...TANDEM_MCP_ALLOW_RULES, ...TANDEM_CHECK_SKIPPED_ALLOW_RULES]
    : TANDEM_MCP_ALLOW_RULES;
  return [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "auto",
    "--allowedTools",
    rules.join(","),
  ];
}
