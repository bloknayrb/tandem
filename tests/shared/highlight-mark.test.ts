import { expect, it } from "vitest";
import { NO_SIGN, scanHighlights } from "../../src/shared/highlight-mark.js";
import { expectWithinMs } from "../helpers/timing";

const marked = (text: string) =>
  scanHighlights(text).map((h) => {
    expect(text.slice(h.from, h.from + 2) + text.slice(h.to - 2, h.to)).toBe("====");
    const shown = text.slice(h.shownFrom, h.shownTo);
    return h.color === "yellow" ? shown : `${h.color}: ${shown}`;
  });

it.each<[string, string[]]>([
  ["==a==", ["a"]],
  ["See ==this one==, and ==that==.", ["this one", "that"]],
  ["==a b\nc==", ["a b\nc"]],
  ["==a == b==", ["a == b"]],
  ["这是==重点==内容", ["重点"]],
  ["word==mark== end", ["mark"]],
  ["==🔴stop== ==🟦sea== ==🟣\uFE0Fp==", ["red: stop", "blue: sea", "purple: p"]],
  ["==🟡a== ==🎈b==", ["a", "🎈b"]],
  ["==https://example.com/?a==b==", ["https://example.com/?a==b"]],
  ["(==https://example.com==).", ["https://example.com"]],
  ["x==1.26 and ==this==", ["this"]],
  ["==a=b==", ["a=b"]],
])("marks %j", (text, parts) => {
  expect(marked(text)).toEqual(parts);
});

it.each([
  "a == b and c == d",
  "if (a==b && c==d)",
  "numpy==1.26 and pandas==2.1",
  "==a",
  "a==",
  "====",
  "==a===",
  "===a==",
  "== a==",
  "==a ==",
  "==🔴==",
  "==a\n\nb==",
  "https://example.com/?a==b&c==d",
  `==a${NO_SIGN}${NO_SIGN}b`,
])("leaves %j as text", (text) => {
  expect(marked(text)).toEqual([]);
});

it("is quick on a long text of signs that never close", () => {
  const start = performance.now();
  expect(marked("==a ".repeat(100_000))).toEqual([]);
  expect(marked("x==a ".repeat(100_000))).toEqual([]);
  expectWithinMs(performance.now() - start, 2_000, "a scan that reads each sign once");
});
