import { z } from "zod";

/**
 * Closed set of non-local MCP/ACP client attributions (#2115, #2455, ADR-060 D1).
 *
 * Stored separately from `AgentIdentity` (which marks in-process local-model
 * writes) so `isLocalModelRecord` and inbox settlement predicates never confuse
 * an MCP/ACP client with a local model.
 *
 * Never stores arbitrary untrusted `clientInfo.name` strings: unknown clients
 * map to `"other"` (rendered as `"Assistant"`, #2455 L1).
 */
export const CLIENT_ATTRIBUTION_VALUES = ["claude", "opencode", "codex", "other"] as const;

export const ClientAttributionSchema = z.enum(CLIENT_ATTRIBUTION_VALUES);
export type ClientAttribution = z.infer<typeof ClientAttributionSchema>;

/** Runtime allowlist check for `sanitizeAnnotation` and defensive readers. */
export function isClientAttribution(value: unknown): value is ClientAttribution {
  return (CLIENT_ATTRIBUTION_VALUES as readonly unknown[]).includes(value);
}

/** The record field for a valid attribution, or nothing: absent stays absent. */
export function attributionField(value: unknown): { clientAttribution?: ClientAttribution } {
  return isClientAttribution(value) ? { clientAttribution: value } : {};
}

const KNOWN_CLAUDE_CLIENT_NAMES: ReadonlySet<string> = new Set([
  "claude",
  "claude-code",
  "claude-ai",
  "claude-desktop",
]);

/**
 * Map a validated MCP `clientInfo.name` to a closed attribution value.
 *
 * Absent names and known Claude clients return `undefined` (omitted from
 * durable records so Claude writes stay byte-identical to pre-attribution
 * rows and render via the default `"Claude"` family label).
 */
export function classifyClientName(clientName?: string): ClientAttribution | undefined {
  if (!clientName) return undefined;
  const normalized = clientName.trim().toLowerCase();
  if (!normalized) return undefined;
  if (KNOWN_CLAUDE_CLIENT_NAMES.has(normalized) || normalized.startsWith("claude-")) {
    return undefined;
  }
  if (normalized === "opencode" || normalized.startsWith("opencode-")) {
    return "opencode";
  }
  // Every Codex surface sends this one name; a lookalike stays "other".
  if (normalized === "codex-mcp-client") return "codex";
  return "other";
}

/**
 * Human-readable display label for a stored `clientAttribution`, or `undefined`
 * when the caller should fall back to the default `"Claude"` family label.
 */
export function clientAttributionLabel(attribution?: ClientAttribution): string | undefined {
  if (attribution === "opencode") return "OpenCode";
  if (attribution === "codex") return "Codex";
  if (attribution === "other") return "Assistant";
  return undefined;
}

/**
 * True only when `identity` is an in-process local-model `AgentIdentity`
 * (provider starting with `"local-"`), preventing any future non-local
 * attribution from triggering local-model period/settlement exclusions.
 */
export function isLocalModelIdentity(identity: unknown): boolean {
  if (typeof identity !== "object" || identity === null) return false;
  const provider = (identity as { provider?: unknown }).provider;
  return typeof provider === "string" && provider.startsWith("local-");
}
