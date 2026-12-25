import { createHash } from "node:crypto";

import {
  TANDEM_CLASSIFIER_GATED_TOOLS,
  TANDEM_PREAPPROVED_TOOLS,
} from "../../shared/launcher/claude-flags.js";
import { isCurrentAcpSpawn } from "./acp-handle-bind.js";

/**
 * What a managed agent may do with Tandem's own tools (ADR-060).
 *
 * Tandem enforces this itself. The agent's permission settings are only how a
 * card gets raised: a saved "always allow", or a plugin that answers for the
 * user, would otherwise let a call through that nobody saw. So for a
 * connection bound by the agent's handle, `POST /mcp` asks here before it
 * hands a call to the MCP server:
 *
 * - a tool in `TANDEM_PREAPPROVED_TOOLS` runs, as it does for Tandem's Claude;
 * - a tool in `TANDEM_CLASSIFIER_GATED_TOOLS` needs a ticket, which only the
 *   user's Allow on a card grants: one use, one minute, this spawn, this tool,
 *   exactly these arguments, and only while the text it changes is still
 *   what the card showed;
 * - any other tool is refused, so a new one is out until it is put in a list.
 *
 * A gated call must also say what it acts on. Several tools fall back to the
 * active document, and switching tabs while a card is up would change what an
 * Allow applied to.
 */

export type AcpGatedTool = (typeof TANDEM_CLASSIFIER_GATED_TOOLS)[number];

const PREAPPROVED: ReadonlySet<string> = new Set(TANDEM_PREAPPROVED_TOOLS);
const GATED: ReadonlySet<string> = new Set(TANDEM_CLASSIFIER_GATED_TOOLS);

/** How long an approved call may take to arrive. */
export const ACP_TICKET_TTL_MS = 60_000;

export function isAcpPreapprovedTool(name: string): boolean {
  return PREAPPROVED.has(name);
}

export function isAcpGatedTool(name: string): name is AcpGatedTool {
  return GATED.has(name);
}

/** The argument that names what a gated tool acts on. */
export function acpTargetArgument(tool: AcpGatedTool): "documentId" | "filePath" {
  return tool === "tandem_open" ? "filePath" : "documentId";
}

export function isPlainArguments(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a gated call names its target. */
export function namesItsTarget(tool: AcpGatedTool, args: Record<string, unknown>): boolean {
  const target = args[acpTargetArgument(tool)];
  return typeof target === "string" && target.trim() !== "";
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isPlainArguments(value)) return value;
  // Entries, so a key named `__proto__` counts like any other, and wrapped, so
  // an object never reads as the list of its entries.
  return {
    entries: Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  };
}

/** A digest of a call's arguments that ignores key order and nothing else. */
export function argumentsDigest(args: Record<string, unknown>): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(args)))
    .digest("hex");
}

interface Ticket {
  serial: number;
  tool: string;
  digest: string;
  /** Whether the call would still do what the card said. */
  stillTrue: () => boolean;
  expiresAt: number;
}

let tickets: Ticket[] = [];

/** The user allowed this one call. */
export function grantAcpTicket(
  ticket: { serial: number; tool: AcpGatedTool; digest: string; stillTrue: () => boolean },
  now = Date.now(),
): void {
  tickets = tickets.filter((t) => t.expiresAt > now && isCurrentAcpSpawn(t.serial));
  tickets.push({ ...ticket, expiresAt: now + ACP_TICKET_TTL_MS });
}

/** A turn ended or was cancelled: what was allowed in it and not used is over. */
export function dropAcpTickets(): void {
  tickets = [];
}

function takeTicket(serial: number, tool: string, digest: string, now: number): boolean {
  const at = tickets.findIndex(
    (t) => t.serial === serial && t.tool === tool && t.digest === digest && t.expiresAt > now,
  );
  if (at < 0) return false;
  const [ticket] = tickets.splice(at, 1);
  return ticket.stillTrue();
}

function refusalFor(serial: number, tool: string, args: unknown, now: number): string | null {
  if (!isCurrentAcpSpawn(serial)) return "This Tandem session has ended.";
  if (isAcpPreapprovedTool(tool)) return null;
  if (!isAcpGatedTool(tool)) return `${tool} is not available to this agent. Do not retry.`;
  const given = args === undefined ? {} : args;
  if (!isPlainArguments(given)) return `${tool} needs an object of arguments.`;
  if (!namesItsTarget(tool, given)) {
    return `${tool} needs ${acpTargetArgument(tool)} here. Pass it and call again.`;
  }
  if (takeTicket(serial, tool, argumentsDigest(given), now)) return null;
  return `The user has not allowed this ${tool} call, so nothing was done. Do not retry it unless the user asks. You can suggest the change with tandem_comment instead.`;
}

/**
 * The answer to a request on a managed agent's connection when it may not
 * run, or null when it may. A refused tool call is an ordinary tool result, so
 * the model reads the reason. A batch is refused whole: it could carry calls
 * past a check that reads one.
 */
export function refuseAcpRequest(serial: number, body: unknown, now = Date.now()): object | null {
  if (Array.isArray(body)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Batches are not accepted on this connection." },
    };
  }
  if (!isPlainArguments(body) || body.method !== "tools/call") return null;
  const params = isPlainArguments(body.params) ? body.params : {};
  const tool = typeof params.name === "string" ? params.name : "";
  const refusal = refusalFor(serial, tool, params.arguments, now);
  if (refusal === null) return null;
  return {
    jsonrpc: "2.0",
    id: body.id ?? null,
    result: { content: [{ type: "text", text: refusal }], isError: true },
  };
}
