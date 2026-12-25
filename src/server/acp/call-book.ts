import type { AcpAgentAdapter, AcpCall } from "./adapters/types.js";
import type { AcpSessionUpdateParams } from "./protocol.js";

/** Calls kept for one run. A completion comes without the tool's name, and one
 *  from a cancelled turn can arrive in the next, so they outlive a turn. */
const MAX_CALLS = 1_000;

export interface AcpCallNews {
  readonly id: string;
  readonly call: AcpCall;
  readonly status?: string;
}

/** The tool calls of one run, in Tandem's words (ADR-060). */
export interface AcpCallBook {
  /** What an update says of a call, or null when it is not about one. */
  note(update: AcpSessionUpdateParams["update"]): AcpCallNews | null;
  get(id: string): AcpCall | undefined;
}

export function createCallBook(
  adapter: Pick<AcpAgentAdapter, "readCall">,
  serverName: string,
): AcpCallBook {
  const calls = new Map<string, { call: AcpCall; over: boolean }>();
  return {
    note: (update) => {
      const { sessionUpdate, toolCallId: id, status } = update;
      if (sessionUpdate !== "tool_call" && sessionUpdate !== "tool_call_update") return null;
      if (!id) return null;
      const known = calls.get(id);
      // Some models number their calls afresh every time, so an id can come back.
      const isNew = sessionUpdate === "tool_call" && known?.over;
      const call = adapter.readCall(update, isNew ? undefined : known?.call, serverName);
      const over = status === "completed" || status === "failed";
      // Nothing asks for a finished call's arguments, which may be a document.
      calls.set(id, { call: over ? { ...call, args: undefined } : call, over });
      if (calls.size > MAX_CALLS) calls.delete([...calls.keys()][0]);
      return { id, call, status };
    },
    get: (id) => calls.get(id)?.call,
  };
}

/** A tool that is not Tandem's ran, which must never happen. */
export function ranForeignTool({ call, status }: AcpCallNews): boolean {
  return status === "completed" && call.tool === null && !call.harmless;
}
