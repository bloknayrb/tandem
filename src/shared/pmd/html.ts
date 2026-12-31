/**
 * HTML and addresses between `<` and `>`, found where CommonMark 0.31.2 finds
 * them (SPEC 3.1 and 3.3). PMD gives HTML no meaning: it is found so that the
 * text around it reads as CommonMark reads it, kept as it is written, and
 * makes the file not valid (`raw-html`, SPEC 4).
 */

const TAG_NAME = "[A-Za-z][A-Za-z0-9-]*";
/**
 * Spaces and tabs with at most one line end among them. Written so that no
 * two quantifiers can split one run of spaces between them, which would make
 * a long run backtrack quadratically.
 */
const WS_OPT = "(?:[ \\t]*\\n)?[ \\t]*";
const WS_REQ = "(?:[ \\t]*\\n[ \\t]*|[ \\t]+)";
const ATTR_VALUE = `(?:${WS_OPT}=${WS_OPT}(?:[^"'=<>\`\\x00-\\x20]+|'[^']*'|"[^"]*"))`;
const ATTRIBUTE = `${WS_REQ}[A-Za-z_:][A-Za-z0-9_.:-]*${ATTR_VALUE}?`;
const OPEN_TAG = `<${TAG_NAME}(?:${ATTRIBUTE})*${WS_OPT}/?>`;
const CLOSE_TAG = `</${TAG_NAME}${WS_OPT}>`;

const TAG = new RegExp(`${OPEN_TAG}|${CLOSE_TAG}`, "y");
/** A whole line that is one open or closing tag (HTML block type 7). */
const TAG_LINE = new RegExp(`^ {0,3}(?:${OPEN_TAG}|${CLOSE_TAG})[ \\t]*$`);

const TYPE1 = /^ {0,3}<(?:pre|script|style|textarea)(?:[ \t>]|$)/i;
const TYPE1_END = /<\/(?:pre|script|style|textarea)>/i;
export const TYPE6_NAMES =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|" +
  "dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|" +
  "head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|" +
  "p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
const TYPE6 = new RegExp(`^ {0,3}</?(?:${TYPE6_NAMES})(?:[ \\t>]|/>|$)`, "i");
// The spec names the four raw tags as no type 7 start. commonmark.js, the
// reference here, applies no such exclusion: an opening tag that type 1
// takes never reaches type 7, and the rest (`</pre>`, `<pre/>`) start a
// type 7 block, as they do there.

/**
 * The HTML block type (1 to 7) that a line starts, or 0. Type 7 cannot
 * interrupt a paragraph.
 */
export function htmlBlockStart(line: string, interrupting: boolean): number {
  if (!/^ {0,3}</.test(line)) return 0;
  if (TYPE1.test(line)) return 1;
  if (/^ {0,3}<!--/.test(line)) return 2;
  if (/^ {0,3}<\?/.test(line)) return 3;
  if (/^ {0,3}<![A-Za-z]/.test(line)) return 4;
  if (/^ {0,3}<!\[CDATA\[/.test(line)) return 5;
  if (TYPE6.test(line)) return 6;
  if (!interrupting && TAG_LINE.test(line)) return 7;
  return 0;
}

/** Does this line hold the end of an HTML block of type 1 to 5? */
export function htmlBlockEnds(type: number, line: string): boolean {
  switch (type) {
    case 1:
      return TYPE1_END.test(line);
    case 2:
      return line.includes("-->");
    case 3:
      return line.includes("?>");
    case 4:
      return line.includes(">");
    case 5:
      return line.includes("]]>");
    default:
      return false;
  }
}

const CLOSERS: Record<number, string> = { 2: "-->", 3: "?>", 4: ">", 5: "]]>" };

/**
 * The line that would end an HTML block of type 1 to 5 holding `value`, when
 * no line of it does (those types run past a blank line to the end of their
 * container); undefined when it ends, or is of another type. Type 1 gets the
 * closing tag of the tag that opened it.
 */
export function htmlCloser(value: string): string | undefined {
  const lines = value.split("\n");
  const type = htmlBlockStart(lines[0], false);
  if (type < 1 || type > 5 || lines.some((l) => htmlBlockEnds(type, l))) return undefined;
  if (type !== 1) return CLOSERS[type];
  const tag = /<([A-Za-z]+)/.exec(lines[0]) as RegExpExecArray;
  return `</${tag[1].toLowerCase()}>`;
}

/**
 * Positions of a fixed string in `s`, found once per string so that many
 * unclosed comments in one paragraph stay linear.
 */
const occurrences = new Map<string, Map<string, number[]>>();

export function clearHtmlCache(): void {
  occurrences.clear();
}

function nextOf(s: string, needle: string, from: number): number {
  let bySource = occurrences.get(s);
  if (!bySource) {
    bySource = new Map();
    occurrences.set(s, bySource);
  }
  let list = bySource.get(needle);
  if (!list) {
    list = [];
    for (let k = s.indexOf(needle); k !== -1; k = s.indexOf(needle, k + 1)) list.push(k);
    bySource.set(needle, list);
  }
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid] < from) lo = mid + 1;
    else hi = mid;
  }
  return lo < list.length ? list[lo] : -1;
}

function endAfter(s: string, from: number, needle: string): number {
  const k = nextOf(s, needle, from);
  return k === -1 ? -1 : k + needle.length;
}

/** End of the inline HTML starting at `i` (a `<`), or -1. */
export function matchInlineHtml(s: string, i: number): number {
  if (s[i] !== "<") return -1;
  const next = s[i + 1];
  if (next === "!") {
    if (s.startsWith("<!-->", i)) return i + 5;
    if (s.startsWith("<!--->", i)) return i + 6;
    if (s.startsWith("<!--", i)) return endAfter(s, i + 4, "-->");
    if (s.startsWith("<![CDATA[", i)) return endAfter(s, i + 9, "]]>");
    if (/[A-Za-z]/.test(s[i + 2] ?? "")) return endAfter(s, i + 2, ">");
    return -1;
  }
  if (next === "?") return endAfter(s, i + 2, "?>");
  TAG.lastIndex = i;
  return TAG.exec(s) ? TAG.lastIndex : -1;
}

const URI_AUTOLINK = /<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\x00-\x20<>]*)>/y;
const EMAIL_AUTOLINK =
  /<([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/y;

/** The address between `<` and `>` at `i`, as a link's text and target, or null. */
export function matchAutolink(
  s: string,
  i: number,
): { end: number; text: string; url: string } | null {
  if (s[i] !== "<") return null;
  URI_AUTOLINK.lastIndex = i;
  const uri = URI_AUTOLINK.exec(s);
  if (uri) return { end: URI_AUTOLINK.lastIndex, text: uri[1], url: uri[1] };
  EMAIL_AUTOLINK.lastIndex = i;
  const mail = EMAIL_AUTOLINK.exec(s);
  if (mail) return { end: EMAIL_AUTOLINK.lastIndex, text: mail[1], url: `mailto:${mail[1]}` };
  return null;
}
