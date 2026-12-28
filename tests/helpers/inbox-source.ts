import { SRC_FILES } from "./src-tree.js";

/** The directory the inbox moved to when `mcp/awareness.ts` was split (tech-debt D1 step 2). */
export const INBOX_DIR = "src/server/inbox";

/** The file that registers the three inbox tools. */
export const INBOX_TOOLS_FILE = "src/server/mcp/inbox-tools.ts";

/**
 * Path to source text for every file that holds code which used to be
 * `mcp/awareness.ts`. Taken from the tree by prefix, at any depth, so a file
 * added under `src/server/inbox/` joins every pin that sums or scans "the
 * inbox" without being listed.
 */
export function inboxSources(): Map<string, string> {
  return new Map(
    [...SRC_FILES]
      .filter(([file]) => file.startsWith(`${INBOX_DIR}/`) || file === INBOX_TOOLS_FILE)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

/** The paths of {@link inboxSources}, sorted. */
export function inboxFiles(): string[] {
  return [...inboxSources().keys()];
}

/** Which inbox files match, as a sorted list of paths. */
export function inboxFilesMatching(
  pattern: RegExp,
  transform: (s: string) => string = (s) => s,
): string[] {
  const once = new RegExp(pattern.source, pattern.flags.replace("g", ""));
  return [...inboxSources()].filter(([, text]) => once.test(transform(text))).map(([file]) => file);
}

/** How many times the pattern occurs over all inbox files. */
export function countInInbox(pattern: RegExp): number {
  const all = new RegExp(
    pattern.source,
    pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
  );
  let total = 0;
  for (const text of inboxSources().values()) total += (text.match(all) ?? []).length;
  return total;
}
