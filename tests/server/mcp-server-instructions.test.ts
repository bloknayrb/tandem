import { describe, expect, it } from "vitest";

import { SERVER_INSTRUCTIONS } from "../../src/server/mcp/server-instructions.js";
import { WAKE_URL_PRODUCERS } from "../../src/server/mcp/wake-url.js";

/**
 * Prose constraints on the MCP `instructions` string.
 *
 * Lexical by necessity, and the precedent is `wake-advisory.test.ts`'s "what the text may never
 * contain" block: this string is a public interface delivered verbatim into every session's context,
 * with no executable implementation behind it. The constraints below each protect against a
 * regression that has either already happened once or is a documented failure mode.
 */
describe("MCP server instructions", () => {
  it("is populated at all — the whole mechanism is its presence at session start", () => {
    // Unset until 2026-08-11. Because only tool NAMES and server instructions load upfront when
    // tool search is on, an empty string meant nothing about wake monitoring was in context at the
    // moment a first-use session decided its behavior. PR #1393 measured that at 3/6 declines.
    expect(SERVER_INSTRUCTIONS.trim().length).toBeGreaterThan(0);
  });

  it("fits inside the host's 2KB truncation, with the authority line first", () => {
    expect(Buffer.byteLength(SERVER_INSTRUCTIONS, "utf8")).toBeLessThan(2048);
    // Critical detail near the start, per Claude Code's own guidance: a truncated tail must not be
    // able to remove the one instruction that always applies.
    expect(SERVER_INSTRUCTIONS.indexOf("tandem_checkInbox")).toBeLessThan(
      SERVER_INSTRUCTIONS.indexOf("wakeUrl"),
    );
  });

  it("carries no executable command", () => {
    // Same rule as the wake advisory: emitting a runnable command from Tandem teaches Claude that
    // Tandem's output legitimately carries commands, which an imported Word comment can imitate.
    // The command lives in SKILL.md, one place.
    expect(SERVER_INSTRUCTIONS).not.toContain("Monitor(");
    expect(SERVER_INSTRUCTIONS).not.toMatch(/```/);
    expect(SERVER_INSTRUCTIONS).not.toMatch(/\bnpx\b|\btandem setup\b/);
  });

  it("exempts the launcher-spawned population from arming", () => {
    // A launcher-spawned session is already woken on its stdin (#1266); a second watch double-wakes
    // every event. That caveat otherwise lives ONLY in SKILL.md's body, which is read second and
    // only if the skill is invoked at all — while these instructions arrive before any skill
    // decision. Without this clause, populating the field regresses the population that works.
    expect(SERVER_INSTRUCTIONS).toMatch(/if Tandem launched this session/i);
    expect(SERVER_INSTRUCTIONS).toMatch(/double-wakes/i);
  });

  it("makes no per-session coverage claim and no count", () => {
    // The server cannot know whether THIS session is armed — the subscriber count is stale by
    // construction since #1354. "Nothing is subscribed" is the wake advisory's job, and only on the
    // one sound negative. This text is a standing instruction, not a diagnosis.
    expect(SERVER_INSTRUCTIONS).not.toMatch(/nothing is (?:currently )?subscribed/i);
    expect(SERVER_INSTRUCTIONS).not.toMatch(/\bnot covered\b|\bno one is watching\b/i);
    expect(SERVER_INSTRUCTIONS).not.toMatch(/\d+ (?:subscriber|consumer|pending)/i);
  });

  it("does not require a Claude-Code-specific capability by name", () => {
    // Reaches every MCP client, and a non-Claude client has no SKILL.md and no Monitor tool. Naming
    // one as a requirement would make the text wrong for that population rather than merely
    // inapplicable.
    expect(SERVER_INSTRUCTIONS).toMatch(/if your client can hold a watch/i);
    expect(SERVER_INSTRUCTIONS).not.toMatch(/\bskill\b/i);
  });

  // These instructions load BEFORE any skill decision, so a model that never dispatches the
  // skill has only this text to learn which call can hand it an address. The producer set
  // lived here as prose with nothing tying it to `wake-url.ts` — which is how the old
  // `tandem_status`-only trigger stayed stated on this surface after the code widened.
  it("names every tool that can actually produce a wakeUrl", () => {
    for (const tool of WAKE_URL_PRODUCERS) {
      expect(
        SERVER_INSTRUCTIONS,
        `SERVER_INSTRUCTIONS never mentions ${tool}, which returns wakeUrl. A model reading ` +
          "only this text would not know it can arm from that response.",
      ).toContain(tool);
    }
  });

  it("bounds arming to once per session", () => {
    // A model re-reading an unbounded instruction late in a long session arms a second watch.
    expect(SERVER_INSTRUCTIONS).toMatch(/at most once/i);
  });

  it("ties re-arming to events the session can see, not to a standing obligation (#2128)", () => {
    // Watches have a deadline since Claude Code 2.1.271, so a re-arm must be allowed. But this
    // text survives compaction without SKILL.md's fail-closed guard, so "keep one armed" would
    // ask a compacted session to maintain state it cannot see, and it would arm a second watch.
    expect(SERVER_INSTRUCTIONS).toMatch(/keep at most one watch live/i);
    expect(SERVER_INSTRUCTIONS).toMatch(
      /re-arm only when your client ends that watch at a deadline and says so, or when the user asks you to watch/i,
    );
    // The user-request path cannot check liveness after compaction, so it carries its own
    // recovery instead of a condition the session cannot evaluate.
    // Its own sentence, not a parenthetical on the user-request path: a double can also come from
    // a post-compaction first arm, which this text alone does not guard.
    expect(SERVER_INSTRUCTIONS).toMatch(/\. If every wake ever arrives twice, stop one watch\./i);
    expect(SERVER_INSTRUCTIONS).not.toMatch(/none is live/i);
    expect(SERVER_INSTRUCTIONS).not.toMatch(/keep (?:one|a watch) armed|persistent watch/i);
  });

  it("keeps the launcher carve-out after the re-arm clause and scoped to ALL arming (#2128)", () => {
    // A bare "Skip that" placed right after the re-arm sentence reads as "skip the re-arm",
    // leaving the initial arm unexempted for launched sessions. The carve-out has to come last
    // and name arming as a whole.
    const rearm = SERVER_INSTRUCTIONS.search(/re-arm only when your client ends that watch/i);
    const carveOut = SERVER_INSTRUCTIONS.search(
      /Skip arming entirely if Tandem launched this session/i,
    );
    expect(rearm).toBeGreaterThan(-1);
    expect(carveOut).toBeGreaterThan(rearm);
  });

  it("forbids changing an open document on disk behind Tandem's back", () => {
    // Without the skill, Claude did this in three of twenty behaviour tests (2026-12-30).
    expect(SERVER_INSTRUCTIONS).toMatch(
      /never by editing its file on disk, even when a tool refuses/i,
    );
    expect(SERVER_INSTRUCTIONS).toMatch(/only if they then ask for exactly that/i);
  });

  it("states the Solo contract, which gates AI surfacing", () => {
    expect(SERVER_INSTRUCTIONS).toMatch(/solo/i);
    // Direction, not topic: /solo/i alone passes if "hold annotations" becomes "surface
    // annotations", which inverts the contract while still mentioning the mode.
    expect(SERVER_INSTRUCTIONS).toMatch(/hold annotations/i);
    expect(SERVER_INSTRUCTIONS).not.toMatch(/surface annotations|reveal annotations/i);
  });
});
