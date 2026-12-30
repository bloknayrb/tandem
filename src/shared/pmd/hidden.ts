/**
 * Hidden text (SPEC 4, `hidden-text`): characters a program reads and a person
 * sees neither on a page nor in the file. Three or more invisible characters in
 * a row are hidden text, and so is a tag character outside the emoji of a flag;
 * one or two may be what an emoji or a word needs.
 */

/**
 * `Default_Ignorable_Code_Point` of Unicode 16.0.0 without `Bidi_Control`. The
 * SPEC names the version, so they are listed: `\p{DI}` follows whichever
 * Unicode the running Node or browser ships.
 */
const INVISIBLE =
  "\\u{AD}\\u{34F}\\u{115F}\\u{1160}\\u{17B4}\\u{17B5}\\u{180B}-\\u{180F}\\u{200B}-\\u{200D}" +
  "\\u{2060}-\\u{2065}\\u{206A}-\\u{206F}\\u{3164}\\u{FE00}-\\u{FE0F}\\u{FEFF}\\u{FFA0}" +
  "\\u{FFF0}-\\u{FFF8}\\u{1BCA0}-\\u{1BCA3}\\u{1D173}-\\u{1D17A}\\u{E0000}-\\u{E0FFF}";
const ONE = new RegExp(`[${INVISIBLE}]`, "u");
const ENDS = new RegExp(`^[${INVISIBLE}]+|[${INVISIBLE}]+$`, "gu");
const STRETCH = new RegExp(`[${INVISIBLE}]+`, "gu");
const TAGS = /[\u{E0000}-\u{E007F}]+/gu;
/** What makes a flag of the black one before it: its name in tags, and the tag that ends it. */
const FLAG_NAME = /^[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{3,7}\u{E007F}/u;
const BLACK_FLAG = "\u{1F3F4}";
/** An emoji or a word may need one invisible character, or two in a row. */
const MANY = 3;

/** Does `text` hold a character that is not to be seen, hidden text or not? */
export const holdsInvisible = (text: string): boolean => ONE.test(text);

/** `text` without its hidden text. What an emoji or a word needs stays. */
export function withoutHiddenText(text: string): string {
  return text.replace(STRETCH, (stretch, at: number) => {
    const flag = text.startsWith(BLACK_FLAG, at - BLACK_FLAG.length)
      ? (FLAG_NAME.exec(stretch)?.[0] ?? "")
      : "";
    const others = stretch.slice(flag.length).replace(TAGS, "");
    return [...others].length >= MANY ? flag : flag + others;
  });
}

/** `text` without the invisible characters it starts and ends with. */
export const withoutInvisibleEnds = (text: string): string => text.replace(ENDS, "");

export const holdsHiddenText = (text: string): boolean => withoutHiddenText(text) !== text;
