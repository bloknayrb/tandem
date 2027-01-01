import type { Root } from "mdast";
import type { Extension as MdastExtension } from "mdast-util-from-markdown";
import type { Extension as SyntaxExtension } from "micromark-util-types";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { type Processor, unified } from "unified";
import { DOLLAR_REFERENCE } from "../../shared/math/scan.js";
import { parseWithMath } from "./md-math.js";
import { noteSeparators, squareTables } from "./md-tree.js";

// Split out of `markdown.ts` (which re-exports both) so the parse worker
// (`md-parse-worker.ts`, #2610) bundles the parser and nothing else.

/**
 * Frontmatter flavours to recognize. Both halves of the pipeline must be given
 * the SAME list — a flavour the parser knows and the stringifier does not comes
 * back out as an unhandled node.
 *
 * Without this, CommonMark rules apply to a frontmatter block and destroy it:
 * the opening `---` is a thematic break and the closing `---` is a setext
 * underline for the line above, so `---\ntitle: X\n---` saves back as
 * `---\n\ntitle: X\n---------` and is no longer frontmatter at all. For an
 * Obsidian vault that silently voids every note's tags, aliases and dates
 * (#1457).
 */
export const FRONTMATTER_FLAVOURS: ["yaml", "toml"] = ["yaml", "toml"];

/**
 * A fresh processor. Not a copy of the frozen one below: a copy keeps the
 * syntax GFM registered and registers it a second time, so every construct
 * would be tried twice.
 */
const newProcessor = () =>
  unified().use(remarkParse).use(remarkFrontmatter, FRONTMATTER_FLAVOURS).use(remarkGfm);

const processor = newProcessor().freeze();

/** Hands remark-parse the two halves of `md-math.ts`. */
function remarkMath(this: Processor, syntax: SyntaxExtension, tree: MdastExtension): void {
  const data = this.data();
  data.micromarkExtensions = [...(data.micromarkExtensions ?? []), syntax];
  // First, so that its transform runs before GFM's.
  data.fromMarkdownExtensions = [tree, ...(data.fromMarkdownExtensions ?? [])];
}

const holdsDollar = (text: string): boolean => text.includes("$") || DOLLAR_REFERENCE.test(text);

/**
 * Markdown parser shared by production and tests. Only `parse` is offered,
 * because math needs a look at the whole text first (`parseWithMath`).
 */
export const mdParser = {
  /**
   * `math: false` reads formulas as prose, as the versions before document model 6
   * did; `evenTables: false` leaves short table rows short, as those before 7 did.
   */
  parse(text: string, { math = true, evenTables = true } = {}): Root {
    const root =
      !math || !holdsDollar(text)
        ? (processor.parse(text) as Root)
        : parseWithMath(
            text,
            (syntax, tree) => newProcessor().use(remarkMath, syntax, tree).parse(text) as Root,
          );
    if (evenTables) squareTables(root);
    noteSeparators(root, text);
    return root;
  },
};
