/**
 * A fenced code block between mdast and the Y.Doc. A `$$` math block is one too:
 * `language: "math"` plus the `mathFence` layout to write it back in.
 */

import type { Code } from "mdast";
import * as Y from "yjs";
import { asMathShape, scanMath } from "../../shared/math/scan.js";
import { withoutLineComments } from "./math-save.js";

/** The `codeBlock` element for a fence, with its attributes and no text yet. */
export function codeToYxml(node: Code): Y.XmlElement {
  const el = new Y.XmlElement("codeBlock");
  // Carry the meta as well as `lang` (#1799): `node.meta` holds the
  // Docusaurus/MkDocs/Shiki tail (`title="x.ts" {1,3}`) and was dropped
  // silently. It rides in its OWN attribute, not appended to `language`,
  // because Tiptap's CodeBlock renders `language` into the code element's
  // `class` and parses it back off `classList` — a value with a space in
  // it splits into several classes there and reads back as the first
  // token, so a combined info string is silently truncated to `js` by any
  // clipboard HTML round trip (copy a fence, paste it). `meta` survives
  // y-prosemirror's schema filter because `CodeBlockFenceMeta`
  // (`src/client/editor/extensions/code-block-meta.ts`) declares it —
  // anything outside the client schema is deleted on sync.
  //
  // Each stored only when there is something to store — same reasoning as
  // a list's `spread` (`blockToYxml` in `mdast-ydoc.ts`): an unconditional
  // `setAttribute` would put `language=""` on every bare fence with
  // byte-identical output, which is why it would go unnoticed.
  const lang = (node.lang ?? "").trim();
  const meta = (node.meta ?? "").trim();
  if (lang) el.setAttribute("language", lang);
  if (meta) el.setAttribute("meta", meta);
  if (node.data?.mathFence) el.setAttribute("mathFence", node.data.mathFence);
  return el;
}

/** The fence for a `codeBlock` element whose text is `value`. */
export function codeToMdast(el: Y.XmlElement, value: string): Code {
  // `language` is the fence language, `meta` the Docusaurus/Shiki tail
  // (#1799) — two attributes, because Tiptap round-trips `language`
  // through a CSS class (see `codeToYxml`). mdast wants `null` rather
  // than `""` for either when absent.
  //
  // Both are normalised here rather than trusted: they reach the Y.Doc
  // from a browser paste (`data-meta` survives the DOM by design, so
  // forged HTML can carry anything) as well as from the loader, and
  // `remark-stringify` writes them onto the fence line verbatim — a
  // newline in either would break out of the fence and rewrite the user's
  // file. A language is one token by definition and meta is one line, so
  // that is what is allowed through.
  const lang = ((el.getAttribute("language") as string | undefined) ?? "").trim().split(/\s/)[0];
  const meta = ((el.getAttribute("meta") as string | undefined) ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  // Only while the block is still math: the language can be changed in the editor.
  const mathFence = lang === "math" ? asMathShape(el.getAttribute("mathFence")) : undefined;
  return {
    type: "code",
    lang: lang || null,
    meta: meta || null,
    value,
    ...(mathFence ? { data: { mathFence } } : {}),
  };
}

/**
 * The text a table cell keeps of a block it holds: a cell has no blocks in Markdown.
 * A formula takes its `$$` along, or its LaTeX would be escaped as prose. One that
 * cannot stand between two `$$` (it holds a `$$` itself) is left as the prose it reads as.
 */
export function cellBlockText(el: Y.XmlElement, value: string): string {
  const isMath = el.nodeName === "codeBlock" && el.getAttribute("language") === "math";
  if (!isMath || value.trim() === "") return value;
  const line = withoutLineComments(value.trim())
    .trim()
    .replace(/\s*\n\s*/g, " ");
  const formula = `$$${line}$$`;
  const [span] = scanMath(formula);
  return span?.from === 0 && span.to === formula.length ? formula : value;
}
