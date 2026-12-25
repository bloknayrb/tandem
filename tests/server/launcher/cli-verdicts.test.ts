/**
 * The pure readings of what Claude Code says about its own session. The shapes
 * marked "measured" are from Claude Code 2.1.358 on Linux; see
 * `docs/spikes/launcher-cli-refusals.md`.
 */
import { describe, expect, it } from "vitest";
import {
  describeOutputErrors,
  describePermissionDenials,
  resultSaysAccountChanged,
  saysAccountChanged,
  startRefusalGroup,
  startRefusalReasonOf,
  turnErrored,
  uncheckedActionsOf,
} from "../../../src/server/launcher/cli-verdicts.js";

const denial = (cause?: unknown) => ({
  tool_name: "mcp__tandem__tandem_edit",
  ...(cause === undefined ? {} : { auto_mode_unchecked: cause }),
});

/** Measured: a turn that ran to its end with an edit refused unchecked. */
const UNCHECKED_TURN = {
  type: "result",
  subtype: "success",
  is_error: true,
  terminal_reason: "completed",
  api_error_status: null,
  errors: ["[auto_mode_unchecked] 1 action was not checked"],
  permission_denials: [denial("no_check_in_session")],
};

describe("uncheckedActionsOf", () => {
  it.each([
    [undefined, null],
    ["x", null],
    [[], null],
    [[null, 3, denial()], null],
    [[denial("")], null],
    [[denial(7)], null],
    [[denial("no_verdict")], "no-verdict"],
    [[denial("something_new")], "no-verdict"],
    [[denial("no_verdict"), denial("no_check_in_session")], "no-check"],
  ])("%j reads as %s", (denials, expected) => {
    expect(uncheckedActionsOf(denials)).toBe(expected);
  });
});

describe("turnErrored", () => {
  it("does not count a finished turn whose actions went unchecked", () => {
    expect(turnErrored(UNCHECKED_TURN)).toBe(false);
  });

  it.each([
    [{ subtype: "error_max_turns" }],
    [{ subtype: "success", is_error: true }],
    [{ ...UNCHECKED_TURN, api_error_status: 401 }],
    [{ ...UNCHECKED_TURN, terminal_reason: "api_error" }],
    [{ ...UNCHECKED_TURN, permission_denials: [denial()] }],
  ])("counts %j", (envelope) => {
    expect(turnErrored(envelope)).toBe(true);
  });

  it("does not count a plain success", () => {
    expect(turnErrored({ subtype: "success", is_error: false })).toBe(false);
  });
});

describe("a refused start", () => {
  it("is read only off an errored result, and an odd reason is not repeated", () => {
    const refused = (reason: unknown) => ({ is_error: true, startup_failure_reason: reason });
    expect(startRefusalReasonOf(refused("config_file_invalid"))).toBe("config_file_invalid");
    expect(startRefusalReasonOf(refused("C:\\Users\\someone"))).toBe("unrecognized");
    expect(startRefusalReasonOf(refused(""))).toBeNull();
    expect(startRefusalReasonOf(refused(4))).toBeNull();
    expect(
      startRefusalReasonOf({ is_error: false, startup_failure_reason: "proxy_invalid" }),
    ).toBeNull();
  });

  it("is grouped by what to do, and an unknown or inherited name is `other`", () => {
    expect(startRefusalGroup("cli_version_too_old")).toBe("update");
    expect(startRefusalGroup("org_signin_ended")).toBe("sign-in");
    expect(startRefusalGroup("proxy_invalid")).toBe("config");
    expect(startRefusalGroup("org_pin_mismatch")).toBe("organization");
    expect(startRefusalGroup("session_held_by_background")).toBe("held");
    expect(startRefusalGroup("brand_new_reason")).toBe("other");
    expect(startRefusalGroup("toString")).toBe("other");
  });
});

describe("saysAccountChanged", () => {
  it("a start that was passed the flag may mention it, but not ask the question again", () => {
    expect(saysAccountChanged("Carrying on (--allow-account-switch).", true)).toBe(false);
    expect(saysAccountChanged("This session was started with a@b.c", true)).toBe(true);
  });

  it.each([
    "This session was started with a@example.com",
    "Error: this session belongs to another account",
    "\u001b[31mError:\u001b[0m Nothing was sent: this session can’t continue on your current sign-in",
    "To go on, pass --allow-account-switch",
  ])("recognises %j", (text) => {
    expect(saysAccountChanged(text)).toBe(true);
  });

  it.each([
    "error: unknown option '--allow-account-switch'",
    "The user asked why this session was started with a blank page",
    "Not logged in · Please run /login",
    "",
  ])("leaves %j alone", (text) => {
    expect(saysAccountChanged(text)).toBe(false);
  });

  it("never reads Claude's own successful reply", () => {
    const result = "This session was started with a blank page";
    expect(resultSaysAccountChanged({ subtype: "success", is_error: false, result })).toBe(false);
    expect(resultSaysAccountChanged({ ...UNCHECKED_TURN, result })).toBe(false);
    expect(resultSaysAccountChanged({ is_error: true, result })).toBe(true);
  });
});

describe("what reaches the log", () => {
  it("names the two kinds of refusal apart", () => {
    const line = describePermissionDenials([denial(), denial("no_verdict")]) ?? "";
    expect(line).toContain("refused 1 tool call(s)");
    expect(line).toContain("could not safety-check 1 tool call(s)");
    expect(line).toContain("the check gave no answer");
  });

  it("leaves out the unchecked entry the denial line already covers", () => {
    expect(describeOutputErrors(UNCHECKED_TURN)).toBeNull();
    expect(describeOutputErrors({ is_error: true, errors: ["boom", "bang"] })).toBe("boom; bang");
  });
});
