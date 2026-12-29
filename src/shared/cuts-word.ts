/** Letters of scripts that put spaces between words; Chinese or Thai text has no such edge. */
const WORD = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}_]/u;

/** Is `[from, to)` cut out of the middle of a word at either end? */
export const cutsWord = (text: string, from: number, to: number): boolean =>
  [from, to].some((at) => WORD.test(text.charAt(at - 1)) && WORD.test(text.charAt(at)));
