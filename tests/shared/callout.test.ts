import { describe, expect, it } from "vitest";
import { CALLOUT_LOOKS, calloutOf } from "../../src/shared/callout.js";

/** The look, the name, the marker and the title of a quote's text. */
const read = (text: string) => {
  const c = calloutOf(text);
  if (!c) return null;
  expect(text[c.bracket]).toBe("]");
  return [c.look, c.name, text.slice(0, c.markerTo), text.slice(c.markerTo, c.titleTo)];
};

describe("calloutOf", () => {
  it.each([
    ["[!warning] Passport\nBring it.", ["warning", "Warning", "[!warning] ", "Passport"]],
    ["[!note]", ["note", "Note", "[!note]", ""]],
    ["[!note]\nBody", ["note", "Note", "[!note]", ""]],
    ["[!note] \nBody", ["note", "Note", "[!note] ", ""]],
    ["[!NOTE]\nBody", ["note", "Note", "[!NOTE]", ""]],
    ["[!CAUTION] x", ["warning", "Caution", "[!CAUTION] ", "x"]],
    ["[!faq]- Are they open?", ["question", "Faq", "[!faq]- ", "Are they open?"]],
    ["[!tip]+", ["tip", "Tip", "[!tip]+", ""]],
    ["[!my-kind] x", ["note", "My kind", "[!my-kind] ", "x"]],
    ["[!info|right wide] x", ["info", "Info", "[!info|right wide] ", "x"]],
  ])("reads %j", (text, parts) => {
    expect(read(text)).toEqual(parts);
  });

  it.each([
    "[!note]Body",
    "[!note]: x",
    "[note] x",
    "[!] x",
    "[! ] x",
    "[!|x] y",
    "[!no\nte] x",
    " [!note]",
    "a [!note]",
    `[!${"x".repeat(300)}]`,
    "",
  ])("leaves %j a quote", (text) => {
    expect(calloutOf(text)).toBeNull();
  });

  it("knows each look by its own name", () => {
    expect(CALLOUT_LOOKS.map((l) => calloutOf(`[!${l}]`)?.look)).toEqual([...CALLOUT_LOOKS]);
  });
});
