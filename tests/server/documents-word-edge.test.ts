import { describe, expect, it } from "vitest";
import { lineHunks, mapRange } from "../../src/server/documents/reload-remap.js";
import { toFlatOffset } from "../../src/shared/positions/types.js";

/** Where a comment on `word` goes when `before` becomes `after` on disk. */
function follow(before: string, after: string, word: string): string | null {
  const from = before.indexOf(word);
  const range = { from: toFlatOffset(from), to: toFlatOffset(from + word.length) };
  const mapped = mapRange(range, lineHunks(before, after));
  return mapped && after.slice(mapped.from, mapped.to);
}

describe("a deleted or added word whose letters its neighbor shares", () => {
  it.each([
    ["its own word deleted", "a brown bread", "a bread", "brown", ""],
    ["the word before it deleted", "a brown bread", "a bread", "bread", "bread"],
    ["a word added before it", "a bread", "a brown bread", "bread", "bread"],
    ["the end of a word deleted", "the foxes ran", "the fox ran", "foxes", "fox"],
    ["emoji that share a half", "x 😀😁 y", "x 😁 y", "😁", "😁"],
  ])("%s", (_name, before, after, word, expected) => {
    expect(follow(before, after, word)).toBe(expected);
  });
});
