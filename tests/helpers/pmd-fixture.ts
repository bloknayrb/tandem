/** A minimal valid Portable Markdown file whose body is `body`. */
export function pmdText(body: string): string {
  return `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n%PMD:end\n`;
}

/** `s` in tag characters, which a program reads and nothing shows (SPEC 4). */
export const tagChars = (s: string): string =>
  [...s].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");

/** The flag of England: a black flag, its name in tags, and the tag that ends it. */
export const ENGLAND_FLAG = `\u{1f3f4}${tagChars("gbeng")}\u{e007f}`;
