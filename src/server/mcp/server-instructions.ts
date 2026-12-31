/**
 * Server instructions, surfaced into the session's context at startup.
 *
 * ## Why this field, for this problem
 *
 * PR #1393 measured natural first-use dispatch of the `tandem` skill at 3 of 6 sessions, so the
 * arming instruction that lives in `SKILL.md` was never read in half of them. The traces say why:
 * every declining session called `ToolSearch` *before* `tandem_status`. With tool search on (the
 * default) only tool NAMES and server instructions load upfront — so at the moment the behaviour
 * was decided, the model had Tandem's tool names and an empty instructions string. Nothing about
 * wake monitoring was in context at all. This field is the documented mechanism for that gap
 * ("help Claude understand when to search for your tools, similar to how skills work"), and unlike
 * a skill it needs no discovery step and no judgment about whether guidance is worth loading.
 *
 * ADR-049 recorded this field's behaviour as UNVERIFIED because nothing sent one. Verified
 * 2026-08-11: a live session's context carries an "MCP Server Instructions" section rendering the
 * attached servers' strings verbatim. The channel shim already ships one (`src/channel/instructions.ts`).
 *
 * ## Constraints, each load-bearing
 *
 * - **Truncated at 2KB**, so the authority-of-checkInbox line comes first. That is Claude Code
 *   2.1.84–2.1.295; from 2.1.296 server instructions are capped at 4KB, but 2KB stays the budget
 *   for the older clients still installed (#2287). Tool descriptions share the same cap;
 *   `tests/server/mcp-tool-description-length.test.ts` holds every one of them, this string and the
 *   channel shim's to it.
 * - **No arm command.** `wake-advisory.ts` refuses to emit one so Tandem output never teaches Claude
 *   that its responses carry commands to run — an imported Word comment could imitate that. A second
 *   emitter would re-open the pattern even though this text is metadata rather than tool content.
 * - **The launcher carve-out is not optional.** `SKILL.md` says do not arm if Tandem launched you: a
 *   launcher-spawned session is already woken on its stdin (#1266) and a second watch double-wakes
 *   every event. That caveat otherwise lives only in the skill body, which is read *second* and only
 *   if the skill is invoked — while these instructions arrive before any skill decision. An
 *   unconditional "arm one" here would regress the population that already works.
 * - **No coverage claim.** The server cannot know whether THIS session is armed; the subscriber count
 *   is stale by construction since #1354. So this is a standing instruction with an at-most-once
 *   bound, never "you are not covered" — that judgement belongs to `wake-advisory.ts`, which fires
 *   only on the one sound negative (nothing attached at all).
 * - **Re-arm is event-triggered, never a standing obligation (#2128).** Since Claude Code 2.1.271 every
 *   Monitor watch has a deadline, and the host says so when one expires. This text survives
 *   compaction while SKILL.md's "cannot see the start, do not arm" guard may not be in context, so
 *   a phrasing like "keep one armed" would ask a compacted session to maintain state it can no
 *   longer see, and it would arm again. Re-arming is therefore tied to two events the session can
 *   see: the client's own expiry notice, and the user asking. Neither depends on remembering
 *   whether a watch is live; a double from the user-request path shows up as doubled wakes, and
 *   the stand-down removes it.
 * - **Client-agnostic.** A non-Claude MCP client gets no `SKILL.md`, so this must not require a
 *   Claude-Code-specific tool by name — hence "if your client can hold a watch".
 */
export const SERVER_INSTRUCTIONS = [
  "Tandem is a collaborative document editor — the user edits the same document alongside you.",
  "Always treat tandem_checkInbox as the authority on user activity, and poll it every few tool calls.",
  "Nothing polls between your turns: if your client can hold a watch, arm one on the wakeUrl that",
  "tandem_open, tandem_scratchpad and a read-mode tandem_status (no text argument) return — the first",
  "one you see is the one to use, and a later response carrying it is not a second invitation.",
  "Arm at most once per session on your own and keep at most one watch live; re-arm only when your",
  "client ends that watch at a deadline and says so, or when the user asks you to watch. If every",
  "wake ever arrives twice, stop one watch. Skip arming entirely if Tandem launched this session — it is",
  "already woken on its input, and a second watch double-wakes every event.",
  "In solo mode, hold annotations rather than surfacing them.",
  // A session with no skill changed the file on disk whenever a Tandem tool
  // refused (behaviour tests, 2026-12-30).
  "If the user has a document open in Tandem, change it with Tandem's tools, never by editing its",
  "file on disk, even when a tool refuses or the document is read-only. Say what stopped you and let",
  "the user decide; edit the file itself only if they then ask for exactly that.",
  // The flip (#2358, ADR-054's flip amendment; ownership design §14): a
  // refusal carries its own remedy, and an open takes a document from the
  // session answering it.
  "When a call is refused because another session answers that document or message, do what the",
  "refusal says; open a document another session holds only when the user asked you to work on it.",
].join(" ");
