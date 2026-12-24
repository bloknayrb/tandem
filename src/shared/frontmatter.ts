/**
 * What counts as front matter, as text: a Markdown file's leading `---` (YAML)
 * or `+++` (TOML) block, fences included, the way the document holds it (one
 * raw paragraph; `markdownFrontmatter`).
 *
 * The rule is `micromark-extension-frontmatter`'s, and
 * `tests/server/file-io/frontmatter-source.test.ts` holds the two to each other:
 * the first line is a fence, the first later line that is the same fence closes
 * the block, and a fence is its three characters plus spaces and tabs only.
 */

const FENCE = /^(---|\+\+\+)[ \t]*$/;
const LINE_END = /\r\n|\r|\n/;

/** The marker a line is a fence of, or null. */
function fenceOf(line: string | undefined): string | null {
  return FENCE.exec(line ?? "")?.[1] ?? null;
}

/** Whether `text` is one whole front matter block: nothing before it, nothing after. */
export function isFrontmatterSource(text: string): boolean {
  const lines = text.split(LINE_END);
  const marker = fenceOf(lines[0]);
  if (!marker || lines.length < 2) return false;
  return lines.findIndex((line, i) => i > 0 && fenceOf(line) === marker) === lines.length - 1;
}

/** Whether a file starting with `text` would be read as starting with front matter. */
export function startsWithFrontmatter(text: string): boolean {
  return frontmatterEnd(text) !== null;
}

/** Where the front matter `text` starts with ends (after its closing fence), or null. */
export function frontmatterEnd(text: string): number | null {
  const open = /^(---|\+\+\+)[ \t]*(?:\r\n|\r|\n)/.exec(text);
  if (!open) return null;
  const close = open[1] === "---" ? /^---[ \t]*(?![^\r\n])/gm : /^\+\+\+[ \t]*(?![^\r\n])/gm;
  close.lastIndex = open[0].length;
  // `m` also starts a line at U+2028 and U+2029, which Markdown doesn't.
  for (let m = close.exec(text); m; m = close.exec(text)) {
    if (/[\r\n]/.test(text[m.index - 1])) return m.index + m[0].length;
  }
  return null;
}

/**
 * Whether the front matter `text` starts with is properties, and not two rules with
 * prose between, which has the same shape: the first line that isn't a comment has to
 * be a `key: value` (`key = value` or a `[table]` in TOML). Nothing at all between the
 * fences is an empty set of properties.
 *
 * Blank lines may come first only when the closing fence has a line right above it.
 * Prose keeps a blank line there, because text right above `---` is a heading.
 *
 * Only comments, or only blank lines, are not properties: a `# Title` between two
 * rules looks the same, and calling that front matter would hide the title. This is
 * only asked of pasted and AI text; a file's own first block is always read as
 * front matter.
 */
export function startsWithProperties(text: string): boolean {
  const end = frontmatterEnd(text);
  if (end === null) return false;
  const lines = text.slice(0, end).split(LINE_END).slice(1, -1);
  if (lines.length === 0) return true;
  const skipBlank = lines[lines.length - 1].trim() !== "";
  const first = lines.find((line) => !line.startsWith("#") && !(skipBlank && !line.trim()));
  if (first === undefined) return false;
  return text[0] === "-"
    ? /^[^\s:-].*?:(?:\s|$)/.test(first)
    : /^(?:(?:"[^"]*"|'[^']*'|[^\s="'])+[ \t]*=|\[)/.test(first);
}

/** An edited block split into the front matter and the text that landed outside it. */
export interface FrontmatterRepair {
  /** Valid front matter. */
  source: string;
  /** Length of what sits before the opening fence in the edited text. */
  before: number;
  /** Length of what sits after the closing fence in the edited text. */
  after: number;
}

/** How much of the start and of the end of `old` is still there in `text`. */
function kept(text: string, old: string): { start: number; end: number } {
  let start = 0;
  while (start < old.length && text[start] === old[start]) start++;
  let end = 0;
  const most = Math.min(old.length, text.length) - start;
  while (end < most && text.at(-1 - end) === old.at(-1 - end)) end++;
  return { start, end };
}

/**
 * Whether an edit replaced the whole front matter `old` with other text: it left
 * neither fence whole. A `-` typed over the block looks like a bit of a fence.
 */
export function replacedFrontmatter(text: string, old: string): boolean {
  const { start, end } = kept(text, old);
  return start < 3 && end < 3;
}

/**
 * What to make of `text`, which was the front matter `old` before an edit and
 * no longer is front matter.
 *
 * - Text typed at either end of the block is told apart from the block.
 * - Text typed against a fence's inner side becomes a line of the block.
 * - A fence that was deleted, in whole or in part, or typed over is put back.
 * - Anything else (a fence rewritten, a second fence typed inside) gives `old`.
 */
export function repairFrontmatter(text: string, old: string): FrontmatterRepair {
  const open = old.slice(0, old.indexOf("\n"));
  const close = old.slice(old.lastIndexOf("\n") + 1);
  const strays = splitStrays(text, open, close);
  if (strays) return strays;
  const mended = mendFences(ownLines(text, old, open, close), !editInFence(text, old), open, close);
  return { source: isFrontmatterSource(mended) ? mended : old, before: 0, after: 0 };
}

/** The text outside the fences, when what is between them is whole. */
function splitStrays(text: string, open: string, close: string): FrontmatterRepair | null {
  let start = 0;
  if (!fenceOf(text.split("\n", 1)[0])) start = Math.max(0, text.indexOf(`${open}\n`));
  let end = text.length;
  if (!fenceOf(text.slice(text.lastIndexOf("\n") + 1))) {
    const at = text.lastIndexOf(`\n${close}`);
    if (at >= start) end = at + 1 + close.length;
  }
  const source = text.slice(start, end);
  return isFrontmatterSource(source) ? { source, before: start, after: text.length - end } : null;
}

/**
 * The lines of `text`, where text typed right against a fence on its inner side,
 * or over part of the fence, has a line of its own.
 */
function ownLines(text: string, old: string, open: string, close: string): string[] {
  // One line is left when an edit took from inside one fence to inside the other.
  const single = /^[-+]{0,3}(.*?)[-+]{0,3}$/.exec(text)?.[1];
  if (single) return [open, single, close];
  const lines = text.split("\n");
  const joined = (line: string) => !fenceOf(line) && !old.includes(line);
  const top = lines[0];
  const lead = /^[-+]{1,3}/.exec(top)?.[0];
  if (lead && joined(top) && !top.endsWith(open[0]))
    lines.splice(0, 1, open, top.slice(lead.length));
  const last = lines.length - 1;
  const tail = lines[last];
  const trail = /[-+]{1,3}$/.exec(tail)?.[0];
  if (trail && joined(tail) && !tail.startsWith(open[0])) {
    lines.splice(last, 1, tail.slice(0, -trail.length), close);
  }
  return lines;
}

/** Whether what turned `old` into `text` lies within one of its fences. */
function editInFence(text: string, old: string): boolean {
  const { start, end } = kept(text, old);
  return old.length - end <= old.indexOf("\n") || start > old.lastIndexOf("\n");
}

/** `lines` with each missing or partly deleted fence back; a damaged one only when `any`. */
function mendFences(lines: string[], any: boolean, open: string, close: string): string {
  const marker = open.slice(0, 3);
  const partOfFence = (line: string) => marker.startsWith(line.trim());
  const out = [...lines];
  const missing = (line: string) => fenceOf(line) !== marker && (any || partOfFence(line));
  if (missing(out[0])) out.splice(0, partOfFence(out[0]) ? 1 : 0, open);
  const last = out[out.length - 1];
  if (out.length === 1) out.push(close);
  else if (missing(last)) {
    if (partOfFence(last)) out.pop();
    out.push(close);
  }
  return out.join("\n");
}
