import { z } from "zod";
import type { FlatOffset } from "../../shared/positions/types.js";
import { toFlatOffset } from "../../shared/positions/types.js";
import { normalizeSpaceClass, validateFlatRange } from "../positions.js";
import { getDocumentStore } from "./document-store.js";
import { searchOutputShape } from "./output-schemas.js";
import {
  escapeRegex,
  getErrorMessage,
  mcpError,
  mcpStructured,
  mcpSuccess,
  noDocumentError,
  withErrorBoundary,
  withStructuredErrors,
} from "./response.js";
import { searchRegexInWorker } from "./search-worker.js";
import { READ_ONLY_TOOL } from "./tool-annotations.js";
import type { ToolHost } from "./tool-host.js";

export interface SearchMatch {
  from: FlatOffset;
  to: FlatOffset;
  text: string;
}

/**
 * Search for LITERAL text in a document. Pure logic extracted for testability.
 *
 * Literal-only by design (#1795). The `useRegex` branch used to live here and
 * compiled the caller's pattern on the main thread, where a catastrophic
 * backtrack froze the whole server — the old 2 s guard ran only BETWEEN
 * matches, so a single pathological `exec` never reached it. Regex search now
 * goes to `searchRegexInWorker`. Keeping the branch here as an exported,
 * unguarded `new RegExp(query)` would leave a loaded gun for the next caller,
 * so the parameter is gone rather than merely unused.
 *
 * What `escapeRegex` buys is exactly one thing: the compiled pattern is a plain
 * literal, so it cannot backtrack catastrophically. That is why there is no
 * time guard. It does NOT make compilation infallible — V8 caps a compiled
 * pattern at roughly 32,768 characters of source and escaping is
 * length-increasing, so a long enough `query` raises "Regular expression too
 * large" with a message that quotes the whole query back (33,062 characters,
 * for a 33,000-character query).
 *
 * Hence the try/catch, which is not vestigial: without it the throw escapes to
 * `withErrorBoundary` and a caller who merely typed too much gets
 * INTERNAL_ERROR — "the server broke" for what is a bad input — with their
 * entire query echoed into the envelope and into `console.error`. The mirror
 * image of the cap/timeout rule below, and just as wrong.
 *
 * **The catch must cover the LOOP, and one around `new RegExp` alone would
 * catch nothing at all.** V8 compiles a regex lazily — the same fact
 * `search-worker.ts` leans on to keep the main thread out of the pattern — so
 * the size failure surfaces from the FIRST `exec`, not from construction.
 * Measured on Node v24.14.1 at 33,000 and 40,000 characters, in several orders
 * including a cold first call: construction succeeded every time, `exec` raised
 * every time.
 *
 * The `regex: true` path had the SAME hole and is fixed in the same change.
 * That the worker wrapped its `new RegExp` in a try/catch at all is evidence
 * the author already knew an oversized pattern raises — but that try stopped
 * short of the loop, so it caught the EAGER SyntaxError from a malformed
 * pattern and missed the LAZY one from an over-long pattern entirely. There it
 * was worse than a mislabelled error: the throw was uncaught inside the worker,
 * so one oversized pattern killed the thread. `findOccurrence` and
 * `countOccurrences` share the class through `escapeRegex` and are still bare;
 * pre-existing, not touched here.
 *
 * `error` is therefore reachable on this path after all, which is the same
 * shape the worker returns, so callers can treat both search paths uniformly.
 */
export function searchText(
  fullText: string,
  query: string,
): { matches: SearchMatch[]; truncated?: "cap" | "timeout"; error?: string } {
  const MAX_MATCHES = 10_000;
  const matches: SearchMatch[] = [];
  try {
    const pattern = new RegExp(escapeRegex(query), "gi");
    let match;
    while ((match = pattern.exec(fullText)) !== null) {
      matches.push({
        from: toFlatOffset(match.index),
        to: toFlatOffset(match.index + match[0].length),
        text: match[0],
      });
      if (matches.length >= MAX_MATCHES) return { matches, truncated: "cap" };
      // Prevent infinite loops on zero-length matches
      if (match[0].length === 0) pattern.lastIndex++;
    }
  } catch (err) {
    // Only reachable for a query too long to compile. That fires on the first
    // `exec` (see above) and is deterministic for the pattern, so it lands
    // before any match — no partial results are being discarded here.
    return { matches: [], error: `Invalid search query: ${getErrorMessage(err)}` };
  }
  return { matches };
}

/**
 * Find the nth occurrence of a pattern. Pure logic extracted for testability.
 *
 * The pattern is caller-supplied by construction (`tandem_resolveRange`, the
 * local-model `resolveAnchor`), so when the EXACT sweep finds **zero** matches
 * it re-sweeps under {@link normalizeSpaceClass} (#1622): a caller transcribing
 * `tandem_getTextContent` output cannot see a U+00A0 and sends back U+0020, and
 * the tool the skill recommends for "offsets correct by construction" is then
 * the one that cannot find the text. Exact wins: the fallback runs only on a
 * count of zero, never to reach a higher `occurrence`.
 *
 * The returned `text` is sliced from the ORIGINAL `fullText`, so the caller sees
 * the document's real bytes — the offsets are valid there because the
 * normalization is 1:1 and length-preserving.
 */
export function findOccurrence(
  fullText: string,
  pattern: string,
  occurrence: number = 1,
): { from: FlatOffset; to: FlatOffset; text: string } | { error: string; totalCount: number } {
  // An empty pattern compiles to a zero-length-match regex whose `lastIndex`
  // never advances, so `regex.exec` returns forever. With an integer
  // `occurrence` the count still terminates (and yields a degenerate {0,0}
  // span); with a NON-integer `occurrence` (`count` is always integer) it would
  // loop infinitely — a synchronous, un-abortable hang for any caller. Guard it
  // at the boundary so every caller (local-model resolveAnchor AND the
  // tandem_resolveRange MCP route) is safe, matching countOccurrences("")===0.
  if (pattern === "") return { error: 'Text "" not found (empty pattern)', totalCount: 0 };
  const regex = new RegExp(escapeRegex(pattern), "g");
  let match;
  let count = 0;
  while ((match = regex.exec(fullText)) !== null) {
    count++;
    if (count === occurrence) {
      return {
        from: toFlatOffset(match.index),
        to: toFlatOffset(match.index + match[0].length),
        text: match[0],
      };
    }
  }
  // The normalized fallback, on an exact count of ZERO only — the identical
  // trigger `countOccurrences` uses, which is what keeps the two in agreement.
  if (count === 0) {
    const normalizedRegex = new RegExp(escapeRegex(normalizeSpaceClass(pattern)), "g");
    const normalizedText = normalizeSpaceClass(fullText);
    let normalizedMatch;
    let normalizedCount = 0;
    while ((normalizedMatch = normalizedRegex.exec(normalizedText)) !== null) {
      normalizedCount++;
      if (normalizedCount === occurrence) {
        const start = normalizedMatch.index;
        const end = start + normalizedMatch[0].length;
        return {
          from: toFlatOffset(start),
          to: toFlatOffset(end),
          // Sliced from the ORIGINAL text, not from `normalizedMatch[0]`: the
          // caller asked where the text is, and must be handed the bytes that
          // are actually there.
          text: fullText.slice(start, end),
        };
      }
    }
    return {
      error: `Text "${pattern}" not found (occurrence ${occurrence}, found ${normalizedCount} total)`,
      totalCount: normalizedCount,
    };
  }
  return {
    error: `Text "${pattern}" not found (occurrence ${occurrence}, found ${count} total)`,
    totalCount: count,
  };
}

/**
 * Count how many times `pattern` occurs in `fullText`, using the SAME literal
 * (regex-escaped) matching as `findOccurrence` so the count and a subsequent
 * resolve can never disagree. `findOccurrence` only exposes the total on its
 * miss path; callers that need the count on a HIT (the local-model
 * occurrence-clamp, #1123, and `tandem_resolveRange`'s `totalCount` / `ambiguous`
 * fields, #2114) use this instead.
 *
 * **The pairing covers the {@link normalizeSpaceClass} fallback (#1622), and both
 * halves fall back only on an exact count of ZERO.** One trigger, evaluated the
 * same way on both sides, is what keeps the claim above true: a `count <
 * occurrence` trigger on either side would let one exact match queried at
 * `occurrence: 2` disagree, and `local-model/tools.ts` clamps on `count === 1`
 * before calling `findOccurrence`.
 */
export function countOccurrences(fullText: string, pattern: string): number {
  if (pattern === "") return 0;
  const regex = new RegExp(escapeRegex(pattern), "g");
  let count = 0;
  while (regex.exec(fullText) !== null) count++;
  if (count > 0) return count;
  const normalizedRegex = new RegExp(escapeRegex(normalizeSpaceClass(pattern)), "g");
  const normalizedText = normalizeSpaceClass(fullText);
  let normalizedCount = 0;
  while (normalizedRegex.exec(normalizedText) !== null) normalizedCount++;
  return normalizedCount;
}

/** Extract context window around a range. Pure logic extracted for testability. */
export function extractContext(
  fullText: string,
  from: FlatOffset,
  to: FlatOffset,
  windowSize: number = 500,
) {
  const contextStart = toFlatOffset(Math.max(0, from - windowSize));
  const contextEnd = toFlatOffset(Math.min(fullText.length, to + windowSize));
  return {
    context: fullText.slice(contextStart, contextEnd),
    selection: fullText.slice(from, to),
    contextRange: { from: contextStart, to: contextEnd },
    selectionRange: { from, to },
  };
}

export function registerNavigationTools(server: ToolHost): void {
  server.registerTool(
    "tandem_search",
    {
      annotations: READ_ONLY_TOOL,
      description:
        "Find every occurrence of query in the document's flat text (the tandem_getTextContent " +
        "coordinate system) and return each match's [from, to) range and matched text. Matching is " +
        "case-insensitive in both literal and regex mode; use tandem_resolveRange for an exact-case " +
        "match. Regex flags are fixed at gi: ^/$ anchor to the whole document, . does not match the " +
        "newline between blocks, and a zero-length match returns an empty range. Results stop at " +
        "10,000 matches, and a regex search stops after about two seconds; either way the result " +
        "carries truncated: true with the matches found so far, so do not treat it as complete. An " +
        "invalid or oversized query returns FORMAT_ERROR; SEARCH_BUSY means too many regex searches " +
        "are running — retry shortly.",
      inputSchema: {
        query: z.string().describe("Text to find (literal unless `regex: true`)"),
        regex: z
          .boolean()
          .default(false)
          .describe("Treat query as a JavaScript regular expression (matched case-insensitively)"),
        documentId: z
          .string()
          .optional()
          .describe("Target document ID (defaults to active document)"),
      },
      outputSchema: searchOutputShape,
    },
    withStructuredErrors(
      withErrorBoundary("tandem_search", async ({ query, regex, documentId }) => {
        const store = getDocumentStore(documentId);
        if (!store) return noDocumentError();

        const fullText = store.getText();
        let result: { matches: SearchMatch[]; truncated?: "cap" | "timeout"; error?: string };
        if (regex) {
          // The worker rejects with a tagged Error when its queue is full; a
          // bare rejection would reach `withErrorBoundary` and be flattened to
          // INTERNAL_ERROR, which says nothing the caller can act on.
          try {
            result = await searchRegexInWorker(fullText, query);
          } catch (err) {
            if ((err as { code?: string }).code === "SEARCH_BUSY") {
              return mcpError("SEARCH_BUSY", getErrorMessage(err));
            }
            throw err;
          }
        } else {
          result = searchText(fullText, query);
        }
        if (result.error) return mcpError("FORMAT_ERROR", result.error);
        const truncated = result.truncated;
        // A cap or a timeout is a PARTIAL result, never a FORMAT_ERROR: the
        // matches collected so far are real and are returned. The spread must
        // not emit `truncated: undefined` — `structuredContent` is validated
        // with `additionalProperties: false` at the client (#1564).
        const response = mcpStructured({
          matches: result.matches,
          count: result.matches.length,
          ...(truncated ? { truncated: true, reason: truncated } : {}),
        });
        if (!truncated) return response;
        // Appended as an ADDITIONAL text block, never merged into content[0]
        // (four helpers index it) and never put in `data` (that is
        // `structuredContent` verbatim).
        return {
          ...response,
          content: [
            ...response.content,
            {
              type: "text" as const,
              text: `Results are incomplete (${truncated}). Do not use for replace-all; narrow the pattern.`,
            },
          ],
        };
      }),
    ),
  );

  server.tool(
    "tandem_resolveRange",
    "Return the flat [from, to) range and text of the Nth occurrence of a literal string. Matching " +
      "is literal and case-sensitive; only if there is no exact match at all does it retry treating " +
      "other Unicode spaces (e.g. non-breaking) as ordinary spaces. The returned text is the " +
      "document's actual characters. A miss returns INVALID_RANGE; the error message reports how " +
      "many occurrences exist. The range can be passed to tandem_edit or tandem_comment unless it " +
      'starts or ends in heading markup such as "## " (including a range ending at the newline before a ' +
      "heading), or, for tandem_edit or a suggestion, runs through it — they refuse those. It describes " +
      "the document at call " +
      "time — pass the returned text as textSnapshot on the follow-up call to detect concurrent edits. " +
      "The result also carries occurrence (the 1-based match returned), totalCount (all matches of the " +
      "pattern) and ambiguous (true when totalCount > 1). When ambiguous, the returned range is only " +
      "occurrence N of totalCount: before editing or annotating, pass a longer unique string or an " +
      "explicit occurrence, and check the returned text in context. Matching is substring matching, so a " +
      'short pattern can hit inside a longer string ("replaceme" inside "replacement").',
    {
      pattern: z.string().describe("Literal text to find (not a regex; case-sensitive)"),
      occurrence: z.number().optional().describe("Which occurrence to return, 1-based (default 1)"),
      documentId: z
        .string()
        .optional()
        .describe("Target document ID (defaults to active document)"),
    },
    READ_ONLY_TOOL,
    withErrorBoundary("tandem_resolveRange", async ({ pattern, occurrence = 1, documentId }) => {
      const store = getDocumentStore(documentId);
      if (!store) return noDocumentError();

      const fullText = store.getText();
      const result = findOccurrence(fullText, pattern, occurrence);
      if ("error" in result) return mcpError("INVALID_RANGE", result.error);
      const totalCount = countOccurrences(fullText, pattern);
      return mcpSuccess({ ...result, occurrence, totalCount, ambiguous: totalCount > 1 });
    }),
  );

  server.tool(
    "tandem_getContext",
    "Read content around a range without pulling the full document. Reduces token usage. " +
      "`selection` is the whole text of the range, so it is also how to read all of a quote or " +
      "selection that tandem_checkInbox returned cut, with `...` at its end.",
    {
      from: z.number().int().describe("Start position"),
      to: z.number().int().describe("End position"),
      windowSize: z
        .number()
        .optional()
        .describe("Characters of context before/after (default 500)"),
      documentId: z
        .string()
        .optional()
        .describe("Target document ID (defaults to active document)"),
    },
    READ_ONLY_TOOL,
    withErrorBoundary(
      "tandem_getContext",
      async ({ from: rawFrom, to: rawTo, windowSize = 500, documentId }) => {
        const store = getDocumentStore(documentId);
        if (!store) return noDocumentError();

        const from = toFlatOffset(rawFrom);
        const to = toFlatOffset(rawTo);
        const fullText = store.getText();
        // #1752: this used to CLAMP. (`extractContext` still clamps the context
        // WINDOW — a different job.) A `YDocStore` deliberately exposes no
        // `Y.Doc`, so the pure validator runs on the text the store already
        // handed over. `allowEmpty` because reading context around a cursor
        // position is a legitimate zero-length query.
        //
        // `!validation.ok` alone, with no `&& code === "INVALID_RANGE"`. That
        // second conjunct was dead — `validateFlatRange` has no other failure
        // code — and dead in the direction that hurts: had it ever grown one,
        // the rejected range would have fallen straight through to
        // `extractContext`. `FlatRangeValidation` now says so in the type, so the
        // compiler owns it rather than this comment.
        const validation = validateFlatRange(fullText, from, to, { allowEmpty: true });
        if (!validation.ok) {
          return mcpError("INVALID_RANGE", validation.message, { reason: validation.reason });
        }
        return mcpSuccess(extractContext(fullText, from, to, windowSize));
      },
    ),
  );
}
