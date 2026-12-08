/**
 * Markdown passed as a tool argument (`tandem_appendContent`'s `content`,
 * `tandem_editList`'s `markdown`), parsed through the bounded parser (#2610).
 *
 * A parse refusal answers the call instead of throwing: thrown, it reached
 * `withErrorBoundary` as `INTERNAL_ERROR` carrying the file-oriented copy ("this
 * Markdown file … still shows the previous version"), wrong for an argument and
 * not marked retryable (#2610 review).
 */

import type { MarkdownRoot as Root } from "../file-io/markdown.js";
import { describeParseLimit, isParseRefusal, parseMarkdownTree } from "../file-io/md-parse.js";
import { noClaim } from "./owned-op.js";
import { type McpToolResult, mcpError } from "./response.js";

/** 1 MB: the 16 MB file cap is far too loose for an MCP argument. */
export const MAX_APPEND_CONTENT_BYTES = 1_000_000;

export type ParsedArgument = { tree: Root } | { refusal: McpToolResult };

export async function parseMarkdownArgument(markdown: string): Promise<ParsedArgument> {
  try {
    return { tree: await parseMarkdownTree(markdown) };
  } catch (err) {
    if (!isParseRefusal(err)) throw err;
    if (err.code === "PARSE_BUSY") return { refusal: mcpError("PARSE_BUSY", err.message) };
    const reason = (err as { reason?: unknown }).reason;
    const cause = typeof reason === "string" ? describeParseLimit(reason) : undefined;
    const message = `The Markdown could not be read${cause ? `: ${cause}` : "."} Nothing was changed.`;
    return { refusal: mcpError("FILE_TOO_LARGE", message) };
  }
}

/** `tandem_editList`'s insert markdown, when its op takes one and it is within the cap. */
export function parseInsertMarkdown(
  op: string,
  markdown: string | undefined,
): Promise<ParsedArgument> | undefined {
  if (!markdown || (op !== "insertAfter" && op !== "insertBefore")) return undefined;
  if (Buffer.byteLength(markdown) > MAX_APPEND_CONTENT_BYTES) return undefined;
  return parseMarkdownArgument(markdown);
}

/**
 * The tool's own early refusal first, then the argument's parse refusal, so a
 * handler answers both with one check. A refused parse claims nothing.
 */
export function refusalBefore(
  early: McpToolResult | null,
  parsed: ParsedArgument | undefined,
): McpToolResult | null {
  if (early) return early;
  return parsed && "refusal" in parsed ? noClaim(parsed.refusal) : null;
}
