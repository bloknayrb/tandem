/**
 * Characters written by their name or number (SPEC 3.3): `&copy;`, `&#169;`,
 * `&#xA9;`. Names are the HTML Standard's that end with a semicolon, case
 * counted; a number that is zero or names no character is U+FFFD.
 */
import { decodeNamedCharacterReference } from "decode-named-character-reference";

const ENTITY = /&(?:#[xX]([0-9a-fA-F]{1,6});|#([0-9]{1,7});|([A-Za-z][A-Za-z0-9]{0,31});)/y;
export const ASCII_PUNCT = /[!-/:-@[-`{-~]/;

function fromNumber(n: number): string {
  if (n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return "\uFFFD";
  return String.fromCodePoint(n);
}

/** The character reference starting at `i`, or null. */
export function matchEntity(s: string, i: number): { end: number; value: string } | null {
  if (s[i] !== "&") return null;
  ENTITY.lastIndex = i;
  const m = ENTITY.exec(s);
  if (!m) return null;
  const end = ENTITY.lastIndex;
  if (m[1] !== undefined) return { end, value: fromNumber(Number.parseInt(m[1], 16)) };
  if (m[2] !== undefined) return { end, value: fromNumber(Number.parseInt(m[2], 10)) };
  const named = decodeNamedCharacterReference(m[3]);
  return named === false ? null : { end, value: named };
}

/** `s` as `unescapeString` reads it back: a backslash before each of `chars`, and before a reference. */
export function escapeString(s: string, chars: RegExp): string {
  let out = "";
  for (let i = 0; i < s.length; i++)
    out += chars.test(s[i]) || matchEntity(s, i) ? `\\${s[i]}` : s[i];
  return out;
}

/** Backslash escapes and character references read, as in a target, a title or an info string. */
export function unescapeString(s: string): string {
  if (!s.includes("\\") && !s.includes("&")) return s;
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\" && ASCII_PUNCT.test(s[i + 1] ?? "")) {
      out += s[i + 1];
      i += 2;
      continue;
    }
    const ent = c === "&" ? matchEntity(s, i) : null;
    if (ent) {
      out += ent.value;
      i = ent.end;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}
