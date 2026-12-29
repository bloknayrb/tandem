/**
 * Every call that resolves a CRDT anchor either shares a per-pass index or is
 * on the written list below (tech-debt plan step E2).
 *
 * Resolving one anchor walks the document from the top. A loop that resolves
 * one per annotation, per keystroke, is what made a 5 MB document with 300
 * comments take a second per key. The fix is an index built once per pass
 * (`flatStartIndexGetter` on the server, `pmAnchorLookup` in the client) and
 * handed to each call. Nothing in the types makes a caller pass it, so a new
 * loop written without one is slow again and every behaviour test still
 * passes. This test reads the source instead: a call with no index argument
 * must be counted here, with the reason it is bounded.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "../..");
const SRC = join(ROOT, "src");

/** Function name -> how many arguments a call has when it passes the index. */
const RESOLVERS: Record<string, number> = {
  relPosToFlatOffset: 3,
  refreshRange: 5,
  relRangeToPmPositions: 4,
  annotationToPmRange: 4,
  // A wrapper that forwards an optional index: its inner call always has the
  // full argument count, so the wrapper's own callers are counted instead.
  checkSuggestionTarget: 5,
  liveSpan: 4,
  writeKeep: 4,
};

/**
 * Calls without an index, by file. Each resolves a bounded number of anchors
 * per user action, so the walk is paid a fixed number of times, not once per
 * annotation. Adding a call to a file changes its count and fails this test:
 * either pass an index, or raise the count and say here why it is bounded.
 */
const BARE_CALLS: Record<string, { count: number; why: string }> = {
  "src/server/annotations/lifecycle.ts": {
    count: 1,
    why: "one annotation, named by id, per tool call",
  },
  "src/server/documents/open.ts": {
    count: 2,
    why: "only records whose anchor was rebuilt from a fallback, once per open",
  },
  "src/server/mcp/edit-deleted-annotations.ts": {
    count: 4,
    why: "one record per call, after the indexed capture pass picked it",
  },
  "src/client/editor/extensions/annotation-auto-dismiss.ts": {
    count: 2,
    why: "only annotations a transaction's changed ranges touch",
  },
  "src/client/editor/extensions/annotation-auto-dismiss-plan.ts": {
    count: 3,
    why: "only annotations a transaction's changed ranges touch",
  },
  "src/client/editor/extensions/annotationPing.ts": {
    count: 1,
    why: "the one annotation being pinged",
  },
  "src/client/editor/extensions/authorship.ts": {
    count: 1,
    why: "one coalesce candidate per insertion",
  },
  "src/client/panels/useAnnotationReview.svelte.ts": {
    count: 3,
    why: "the one annotation being accepted (checked, then resolved) or scrolled to",
  },
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|svelte)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Comments and string contents blanked, so a call named in prose is not counted. */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length))
    .replace(
      /(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g,
      (m) => `${m[0]}${" ".repeat(m.length - 2)}${m[0]}`,
    );
}

/** Top-level argument count of the call whose `(` is at `open`. */
function argCount(code: string, open: number): number {
  let depth = 0;
  let commas = 0;
  let sawToken = false;
  let trailingComma = false;
  for (let i = open; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return sawToken ? commas + (trailingComma ? 0 : 1) : 0;
    } else if (ch === "," && depth === 1) {
      commas++;
      trailingComma = true;
      continue;
    }
    if (depth >= 1 && i > open && !/\s/.test(ch)) {
      sawToken = true;
      trailingComma = false;
    }
  }
  throw new Error("unbalanced call");
}

function bareCallsByFile(): Record<string, number> {
  const found: Record<string, number> = {};
  const call = new RegExp(`(?<![\\w.])(${Object.keys(RESOLVERS).join("|")})\\(`, "g");
  for (const file of sourceFiles(SRC)) {
    const code = codeOnly(readFileSync(file, "utf8"));
    for (const match of code.matchAll(call)) {
      const before = code.slice(Math.max(0, match.index - 20), match.index);
      if (/function\s+$/.test(before)) continue; // the declaration itself
      const open = match.index + match[0].length - 1;
      if (argCount(code, open) >= RESOLVERS[match[1]]) continue;
      const key = relative(ROOT, file).replace(/\\/g, "/");
      found[key] = (found[key] ?? 0) + 1;
    }
  }
  return found;
}

/** The text between the `(` at `open` and its matching `)`. */
function parenBody(code: string, open: number): string {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")" && --depth === 0) return code.slice(open + 1, i);
  }
  throw new Error("unbalanced parameter list");
}

/** Declared functions that take an optional index parameter, by name. */
function optionalIndexFunctions(): string[] {
  const out: string[] = [];
  const decl = /function\s+(\w+)\s*(?:<[^>(]*>)?\s*\(/g;
  for (const file of sourceFiles(SRC)) {
    const code = codeOnly(readFileSync(file, "utf8"));
    for (const match of code.matchAll(decl)) {
      const params = parenBody(code, match.index + match[0].length - 1);
      if (/\b(lookup\?\s*:\s*PmAnchorLookup|getIndex\?\s*:)/.test(params)) out.push(match[1]);
    }
  }
  return out.sort();
}

describe("anchor resolution shares an index wherever it runs per annotation", () => {
  it("counts the arguments of a call, nested and multi-line", () => {
    expect(argCount("f()", 1)).toBe(0);
    expect(argCount("f(a, g(b, c), [d, e])", 1)).toBe(3);
    expect(argCount("f(\n  a,\n  b,\n)", 1)).toBe(2);
    expect(argCount("f(a, () => text, getIndex)", 1)).toBe(3);
  });

  it("finds the calls it is meant to find", () => {
    // If the scan matched nothing the list below would pass empty.
    const total = Object.values(bareCallsByFile()).reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(10);
  });

  it("every function that forwards an optional index has its own callers counted", () => {
    // A loop over such a wrapper, written without an index, walks the document
    // per annotation while the wrapper's inner call still looks indexed.
    // (Declared `function`s only: an arrow or a method that forwards one is not seen.)
    // Equal to the whole table, so a scan that stopped matching fails too.
    expect(optionalIndexFunctions()).toEqual(Object.keys(RESOLVERS).sort());
  });

  it("every call without an index is on the written list, with the same count", () => {
    const expected = Object.fromEntries(
      Object.entries(BARE_CALLS).map(([file, { count }]) => [file, count]),
    );
    expect(bareCallsByFile()).toEqual(expected);
  });
});
