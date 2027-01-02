/** Text written so that PMD reads it back as that text (SPEC 3.3): what the save and the editor's own inserts write. */
import { matchEntity } from "./entities.js";

export interface EscapeCtx {
  inTable?: boolean;
  inHeading?: boolean;
}

/**
 * Every `~` too: a tilde left bare where it reads as text alone (a run of
 * three) can still meet one beside it, or lose one to a line-start escape,
 * and become struck text (SPEC 3.3).
 */
const ALWAYS_ESCAPE = /[\\*`[\]~]/;

/** A letter or digit: a `_` between two of these can neither open nor close emphasis. */
const WORD_CHAR = /^[\p{L}\p{N}]$/u;

/** Would a `&` here be read as a character written by name or number? */
export function startsEntity(value: string, i: number): boolean {
  return value[i] === "&" && matchEntity(value, i) !== null;
}

function escapeChar(value: string, i: number, ctx: EscapeCtx): boolean {
  const c = value[i];
  if (ALWAYS_ESCAPE.test(c)) return true;
  // Inside a word (`snake_case`) a `_` stays bare; at a node's edge the
  // character beyond is unknown, so it is escaped.
  if (c === "_") return !(WORD_CHAR.test(value[i - 1] ?? "") && WORD_CHAR.test(value[i + 1] ?? ""));
  if (c === "&") return startsEntity(value, i);
  // A `<` before anything but whitespace could start an address or HTML.
  if (c === "<") return !/^[ \t\n]?$/.test(value[i + 1] ?? "");
  if (c === "|") return ctx.inTable === true;
  if (c === "{") return ctx.inHeading === true;
  if (c === ":") {
    // An inline directive starts at a colon not preceded by a letter, digit
    // or colon and followed by a lowercase name (SPEC 3.3).
    const prev = i === 0 ? "" : value[i - 1];
    return !/[A-Za-z0-9:]/.test(prev) && /[a-z]/.test(value[i + 1] ?? "");
  }
  return false;
}

export function escapeText(value: string, ctx: EscapeCtx): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    out += escapeChar(value, i, ctx) ? `\\${value[i]}` : value[i];
  }
  return out;
}
