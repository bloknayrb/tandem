import type { AcpSessionUpdateParams } from "./protocol.js";

/** What is known of a tool call: 1.x sends its key as `title`, 2.x as `name` too. */
export interface AcpToolCallName {
  title?: string;
  name?: string;
}

const MAX_CALLS = 1_000;

/**
 * Watches a whole run, between turns too, for a tool that is not Tandem's
 * having run (ADR-060). A completion comes without the tool's name, and one
 * from a cancelled turn can arrive in the next, so names are kept for the run.
 */
export function createToolWatch(
  isAllowed: (call: AcpToolCallName) => boolean,
): (update: AcpSessionUpdateParams["update"]) => "ok" | "foreign" {
  const calls = new Map<string, AcpToolCallName>();
  return (update) => {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return "ok";
    }
    const id = update.toolCallId;
    if (!id) return "ok";
    const call = calls.get(id) ?? {};
    if (update.title !== undefined) call.title ??= update.title;
    if (update.name !== undefined) call.name ??= update.name;
    calls.set(id, call);
    if (calls.size > MAX_CALLS) calls.delete([...calls.keys()][0]);
    return update.status === "completed" && !isAllowed(call) ? "foreign" : "ok";
  };
}
