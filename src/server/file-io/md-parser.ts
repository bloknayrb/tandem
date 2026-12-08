import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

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

/** Markdown parser shared by production and tests. */
export const mdParser = unified()
  .use(remarkParse)
  .use(remarkFrontmatter, FRONTMATTER_FLAVOURS)
  .use(remarkGfm)
  .freeze();
