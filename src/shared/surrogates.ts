/** Surrogate halves in UTF-16 text, for the server's ranges and the client's decorations. */

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

/**
 * Deliberately NOT exported. It once was, for an
 * outward snap, and on its own it is the wrong question: it asks what is AT `i`
 * without asking what precedes it, so it fires on any lone low surrogate — one
 * at offset 0, or one following a non-high unit — where nothing is split and the
 * snap corrupts a valid offset (at offset 0 it produced -1). Every caller wants
 * {@link splitsSurrogatePair}, the paired form.
 */
function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/**
 * Does offset `i` fall BETWEEN the two halves of a surrogate pair?
 *
 * The paired form is the whole point. A one-sided "the unit at `i` is any
 * surrogate" check passes every `"a<emoji>b"` case and then rejects offset 2 of
 * `"<emoji><emoji>"` — the legal boundary between two adjacent astral
 * characters, where the unit at `i` is a HIGH surrogate and nothing is split.
 * That offset has no alternative, so rejecting it is a dead end. At
 * `i === text.length` `charCodeAt` is NaN, which is neither half, so the
 * document end is always legal; and `i <= 0` returns false, so the document
 * start is too.
 */
export function splitsSurrogatePair(text: string, i: number): boolean {
  if (i <= 0) return false;
  return isHighSurrogate(text.charCodeAt(i - 1)) && isLowSurrogate(text.charCodeAt(i));
}
