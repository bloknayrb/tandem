/**
 * The HTML in a Markdown file, as the Markdown it can be said in. A `.pmd`
 * holds no HTML (SPEC 3: it makes the file invalid, and so without pages), so
 * pictures, links, headings and line breaks become their Markdown, comments
 * and `<script>`/`<style>` go, and every other tag goes with its text kept.
 *
 * A scanner in one pass, not patterns: a pattern with an end it cannot find
 * (`<!--` with no `-->`) starts over at every opener, which is quadratic on a
 * file built for it.
 */

import type { Link, Paragraph, PhrasingContent, RootContent } from "mdast";
import type { CopyReport } from "../../../../shared/pmd/copy.js";
import { matchEntity } from "../../../../shared/pmd/entities.js";
import { TYPE6_NAMES } from "../../../../shared/pmd/html.js";
import { count } from "./report.js";

export type HtmlToken =
  | { kind: "text"; value: string }
  | { kind: "open"; name: string; attrs: Map<string, string> }
  | { kind: "close"; name: string }
  | { kind: "comment" };

const NAME_START = /[A-Za-z]/;
const NAME_END = /[\s/>]/;
/** Elements whose content is not text to read. */
const HIDDEN = new Set(["script", "style", "template"]);

/** Character references read, everything else as it is. */
function decode(s: string): string {
  let out = "";
  let from = 0;
  for (let i = s.indexOf("&"); i !== -1; i = s.indexOf("&", i + 1)) {
    const entity = matchEntity(s, i);
    if (!entity) continue;
    out += s.slice(from, i) + entity.value;
    from = entity.end;
    i = from - 1;
  }
  return out + s.slice(from);
}

const isSpace = (c: string | undefined) => c !== undefined && /\s/.test(c);

/** The attribute at `i` (not a space, `/` or `>`), and where it ends; null when its quote never closes. */
function attribute(s: string, i: number): { name: string; value: string; end: number } | null {
  let at = i + 1;
  while (at < s.length && !isSpace(s[at]) && !"/>=".includes(s[at])) at++;
  const name = s.slice(i, at).toLowerCase();
  let eq = at;
  while (isSpace(s[eq])) eq++;
  if (s[eq] !== "=") return { name, value: "", end: at };
  at = eq + 1;
  while (isSpace(s[at])) at++;
  const quote = s[at];
  if (quote === '"' || quote === "'") {
    const close = s.indexOf(quote, at + 1);
    return close === -1 ? null : { name, value: decode(s.slice(at + 1, close)), end: close + 1 };
  }
  const start = at;
  while (at < s.length && !isSpace(s[at]) && s[at] !== ">") at++;
  return { name, value: decode(s.slice(start, at)), end: at };
}

/** The opening tag at `i`, and where it ends; null when it never does. */
function openTag(s: string, i: number): { token: HtmlToken; end: number } | null {
  let at = i + 1;
  while (at < s.length && !NAME_END.test(s[at])) at++;
  const name = s.slice(i + 1, at).toLowerCase();
  const attrs = new Map<string, string>();
  while (at < s.length) {
    if (s[at] === ">") return { token: { kind: "open", name, attrs }, end: at + 1 };
    if (s[at] === "/" || isSpace(s[at])) {
      at++;
      continue;
    }
    const a = attribute(s, at);
    if (!a) return null;
    if (!attrs.has(a.name)) attrs.set(a.name, a.value);
    at = a.end;
  }
  return null;
}

/**
 * The markup at `i`, a `<`; null when it is a plain `<`; `end` -1 when it runs
 * out of text. An unclosed comment hides the rest, as it does in a browser.
 */
function markupAt(s: string, i: number): { token: HtmlToken | null; end: number } | null {
  const upTo = (close: string, from: number) => {
    const at = s.indexOf(close, from);
    return at === -1 ? -1 : at + close.length;
  };
  // `<!-->` is a whole comment.
  const comment = [
    ["<!--", "-->"],
    ["<![CDATA[", "]]>"],
    ["<?", "?>"],
  ].find(([open]) => s.startsWith(open, i));
  if (comment) {
    const end = upTo(comment[1], i + 2);
    return { token: { kind: "comment" }, end: end === -1 ? s.length : end };
  }
  if (s[i + 1] === "!") return { token: null, end: upTo(">", i) };
  if (s[i + 1] === "/" && NAME_START.test(s[i + 2] ?? "")) {
    const end = upTo(">", i);
    const name = /^[^\s/>]*/.exec(s.slice(i + 2, end === -1 ? undefined : end))?.[0] ?? "";
    return { token: { kind: "close", name: name.toLowerCase() }, end };
  }
  if (!NAME_START.test(s[i + 1] ?? "")) return null;
  return openTag(s, i) ?? { token: null, end: -1 };
}

/** `source` as text and tags. Markup that never ends leaves the rest of the text as it is. */
export function scanHtml(source: string): HtmlToken[] {
  const out: HtmlToken[] = [];
  // ASCII only, so positions are the same as in `source`.
  const lower = source.replace(/[A-Z]/g, (c) => c.toLowerCase());
  let from = 0;
  const text = (to: number) => {
    if (to > from) out.push({ kind: "text", value: decode(source.slice(from, to)) });
  };
  for (let i = source.indexOf("<"); i !== -1; i = source.indexOf("<", i)) {
    const markup = markupAt(source, i);
    if (!markup) {
      i++;
      continue;
    }
    if (markup.end === -1) break;
    text(i);
    from = i = markup.end;
    const { token } = markup;
    if (token) out.push(token);
    if (token?.kind === "open" && HIDDEN.has(token.name)) {
      const close = lower.indexOf(`</${token.name}`, i);
      from = i = close === -1 ? source.length : close;
    }
  }
  text(source.length);
  return out;
}

/** Tags that part the words on either side of them. */
const PARTS = new Set([...TYPE6_NAMES.split("|"), "pre", "button", "textarea"]);
/** Those that also end the paragraph they are in: a table's row is one, its cells words apart. */
const BLOCKS = new Set([...PARTS].filter((name) => !["td", "th", "button"].includes(name)));
/** Tags whose loss shows nowhere, so nobody is told of it. */
const SILENT = new Set(["a", "p", "span", "div", "center", "br", "hr", "img", "wbr", "picture"]);
const HEADING = /^h[1-6]$/;

/** Phrasing content put together tag by tag, a link closing over what came since it opened. */
class Line {
  nodes: PhrasingContent[] = [];
  #link: { at: number; url: string } | null = null;

  constructor(readonly report: CopyReport) {}

  tag(token: HtmlToken): void {
    if (token.kind === "text") this.nodes.push({ type: "text", value: token.value });
    if (token.kind === "comment") count(this.report, "html-comment");
    if ((token.kind === "open" || token.kind === "close") && PARTS.has(token.name)) this.#part();
    if (token.kind === "close" && token.name === "a") this.#endLink();
    if (token.kind === "open") this.#open(token.name, token.attrs);
  }

  #part(): void {
    const last = this.nodes.at(-1);
    if (!last || last.type === "break" || (last.type === "text" && /\s$/.test(last.value))) return;
    this.nodes.push({ type: "text", value: " " });
  }

  #open(name: string, attrs: Map<string, string>): void {
    const src = attrs.get("src")?.trim();
    const alt = attrs.get("alt") ?? "";
    const href = attrs.get("href")?.trim();
    if (name === "br") this.nodes.push({ type: "break" });
    else if (name === "img") {
      const title = attrs.get("title");
      this.nodes.push(
        src
          ? { type: "image", url: src, alt, title }
          : { type: "text", value: alt || (title ?? "") },
      );
    } else if (name === "a" && href && !this.#link) {
      this.#link = { at: this.nodes.length, url: href };
    } else if (!SILENT.has(name)) count(this.report, HIDDEN.has(name) ? "html-hidden" : "html");
  }

  #endLink(): void {
    if (!this.#link) return;
    const children = this.nodes.splice(this.#link.at) as Link["children"];
    this.nodes.push({ type: "link", url: this.#link.url, children });
    this.#link = null;
  }

  /** What was put together, started over. A link still open goes on in the next. */
  take(): PhrasingContent[] {
    const open = this.#link;
    this.#endLink();
    const { nodes } = this;
    this.nodes = [];
    this.#link = open && { ...open, at: 0 };
    return nodes;
  }

  /** What is left at the end. A link never closed is only its text. */
  finish(): PhrasingContent[] {
    if (this.#link) count(this.report, "html");
    this.#link = null;
    return this.take();
  }
}

/** Inline HTML among its siblings: each tag is a node of its own there, its content the nodes between. */
export function inlineHtml(siblings: PhrasingContent[], report: CopyReport): PhrasingContent[] {
  if (!siblings.some((n) => n.type === "html")) return siblings;
  const line = new Line(report);
  const last = new Map(siblings.map((n, k) => [closes(n), k]));
  for (let i = 0; i < siblings.length; i++) {
    const node = siblings[i];
    if (node.type !== "html") {
      line.nodes.push(node);
      continue;
    }
    // How the Markdown reader keeps a dollar sign written so as not to start a formula.
    if (node.value === "\\$") {
      line.nodes.push({ type: "text", value: "$" });
      continue;
    }
    for (const token of scanHtml(node.value)) {
      const hides = token.kind === "open" && HIDDEN.has(token.name);
      // With no closing tag among these, only the tag goes: hiding the rest would lose text.
      if (hides && (last.get(token.name) ?? -1) <= i) {
        count(report, "html");
        continue;
      }
      line.tag(token);
      if (!hides) continue;
      do i++;
      while (closes(siblings[i]) !== token.name);
    }
  }
  return line.finish();
}

/** The name of the element `node`, one tag, closes. */
const closes = (node: PhrasingContent): string | undefined =>
  node.type === "html" ? /^<\/([a-z]+)/i.exec(node.value)?.[1].toLowerCase() : undefined;

/** Runs of whitespace as one space, and none at the ends or around a line break, as HTML shows it. */
function collapse(nodes: PhrasingContent[]): PhrasingContent[] {
  let gap = true;
  const each = (n: PhrasingContent): PhrasingContent[] => {
    if (n.type === "link") {
      const children = n.children.flatMap(each);
      return shows(children) ? [{ ...n, children: children as Link["children"] }] : children;
    }
    if (n.type !== "text") {
      gap = n.type === "break";
      return [n];
    }
    const value = n.value.replace(/[ \t\n\f\r]+/g, " ").replace(/^ /, gap ? "" : " ");
    if (value === "") return [];
    gap = value.endsWith(" ");
    return [{ type: "text", value }];
  };
  return nodes.flatMap(each);
}

const shows = (nodes: PhrasingContent[]): boolean =>
  nodes.some((n) => {
    if (n.type === "link") return shows(n.children);
    return n.type === "text" ? n.value.trim() !== "" : n.type !== "break";
  });

/** What a `<pre>` holds, as code: its lines are its own. Null when it is more than text. */
function codeOf(nodes: PhrasingContent[]): string | null {
  if (nodes.some((n) => n.type !== "text" && n.type !== "break")) return null;
  const text = nodes.map((n) => (n.type === "text" ? n.value : "\n")).join("");
  return text.trim() === "" ? null : text.replace(/^\n|\n$/g, "");
}

/** A block of HTML as paragraphs, headings and rules. */
export function blockHtml(source: string, report: CopyReport): RootContent[] {
  const out: RootContent[] = [];
  const line = new Line(report);
  let depth: 0 | 1 | 2 | 3 | 4 | 5 | 6 = 0;
  let pre = false;
  const flush = (nodes = line.take()) => {
    const code = pre ? codeOf(nodes) : null;
    if (code !== null) {
      out.push({ type: "code", value: code });
      return;
    }
    const children = collapse(nodes);
    if (!shows(children)) return;
    out.push(
      depth
        ? { type: "heading", depth, children }
        : ({ type: "paragraph", children } satisfies Paragraph),
    );
  };
  for (const token of scanHtml(source)) {
    if ((token.kind === "open" || token.kind === "close") && BLOCKS.has(token.name)) {
      if (pre && token.name !== "pre") {
        line.tag(token);
        continue;
      }
      flush();
      pre = token.name === "pre" && token.kind === "open";
      if (HEADING.test(token.name)) {
        depth = token.kind === "open" ? (Number(token.name[1]) as typeof depth) : 0;
        continue;
      }
      if (token.kind === "open" && token.name === "hr") out.push({ type: "thematicBreak" });
    }
    line.tag(token);
  }
  flush(line.finish());
  return out;
}
