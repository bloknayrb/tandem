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
import { type McpToolResult, mcpError } from "./response.js";

/** 1 MB: the 16 MB file cap is far too loose for an MCP argument. */
export const MAX_APPEND_CONTENT_BYTES = 1_000_000;

/**
 * `decidedByArgument`: the refusal follows from the argument alone (too large,
 * slow or deep), so under ADR-054 it never claims the document; `PARSE_BUSY`
 * is decided by the server's state and claims like any other call.
 */
export type ParsedArgument =
  | { tree: Root }
  | { refusal: McpToolResult; decidedByArgument: boolean };

export async function parseMarkdownArgument(markdown: string): Promise<ParsedArgument> {
  try {
    return { tree: await parseMarkdownTree(markdown) };
  } catch (err) {
    if (!isParseRefusal(err)) throw err;
    if (err.code === "PARSE_BUSY") {
      return { refusal: mcpError("PARSE_BUSY", err.message), decidedByArgument: false };
    }
    return { refusal: mcpError("FILE_TOO_LARGE", argumentMessage(err)), decidedByArgument: true };
  }
}

/** `tandem_editList`'s insert markdown, when its op takes one and it is within the cap. */
export function parseInsertMarkdown(
  op: string,
  markdown: string | undefined,
): Promise<ParsedArgument> | undefined {
  if (!markdown || (op !== "insertAfter" && op !== "insertBefore")) return undefined;
  return parseWithinCap(markdown);
}

/**
 * The argument's parse, started when the call arrives rather than inside the
 * document's op queue (#2610 review): the parser is shared and serial, and a
 * wait behind another file's parse must not hold this document's queue.
 * Undefined over the cap, which the tool refuses on its own. A rejection is
 * observed here, since a call refused before it awaits the parse never reads
 * it; whoever awaits the promise still gets it.
 */
export function parseWithinCap(markdown: string): Promise<ParsedArgument> | undefined {
  if (Buffer.byteLength(markdown, "utf-8") > MAX_APPEND_CONTENT_BYTES) return undefined;
  const parsing = parseMarkdownArgument(markdown);
  parsing.catch(() => {});
  return parsing;
}

/**
 * `tandem_scratchpad`'s seed content goes through the same parse: its size and
 * busy refusals answer the call with their own codes, not `INTERNAL_ERROR`.
 * Anything else is rethrown.
 */
export function scratchpadRefusal(err: unknown): McpToolResult {
  if (!isParseRefusal(err)) throw err;
  if (err.code === "PARSE_BUSY") return mcpError("PARSE_BUSY", err.message);
  return mcpError("FILE_TOO_LARGE", argumentMessage(err));
}

/**
 * A parse limit worded for an argument, not a file. A size refusal that is not
 * a parse limit (the sync-state check) keeps its own message.
 */
function argumentMessage(err: Error): string {
  const reason = (err as { reason?: unknown }).reason;
  const cause = typeof reason === "string" ? describeParseLimit(reason) : undefined;
  if (cause === undefined && reason !== undefined) return err.message;
  return `The Markdown could not be read${cause ? `: ${cause}` : "."} Nothing was changed.`;
}
