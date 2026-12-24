import type { Mark, Node as PmNode } from "@tiptap/pm/model";
import type { EditorState } from "@tiptap/pm/state";
import { RAW_MARKDOWN_MARK } from "../../../shared/constants";
import { formatHasMath, scanMath } from "../../../shared/math/scan";

/**
 * Where a document's formulas are. The rule is the parser's and the save's
 * (`shared/math/scan.ts`), so what is drawn is what a save writes as math.
 */
export interface MathItem {
  /** The formula with its `$`, or a math block's whole text. */
  from: number;
  to: number;
  /** The LaTeX, delimiters taken off. */
  source: string;
  display: boolean;
  /** Set for a `$$` or ```` ```math ```` block: the block node's position. */
  block?: number;
  marks: readonly Mark[];
}

export function isMathBlock(node: PmNode): boolean {
  return node.type.name === "codeBlock" && node.attrs.language === "math";
}

/** GitHub also writes an inline formula as `` $`x`$ ``. */
function stripBackticks(source: string): string {
  return /^`[^`]+`$/.test(source) ? source.slice(1, -1) : source;
}

const NONE: readonly MathItem[] = [];
const blockCache = new WeakMap<PmNode, readonly MathItem[]>();

/** The formulas in one textblock's text, positions counted from its content's start. */
function inlineItems(block: PmNode): readonly MathItem[] {
  const cached = blockCache.get(block);
  if (cached) return cached;
  const found: MathItem[] = [];
  block.forEach((child, offset) => {
    const text = child.text;
    if (!text?.includes("$")) return;
    // Code, and Markdown kept as written, hold no math.
    if (child.marks.some((m) => m.type.name === "code" || m.type.name === RAW_MARKDOWN_MARK))
      return;
    for (const s of scanMath(text)) {
      found.push({
        from: offset + s.from,
        to: offset + s.to,
        source: stripBackticks(text.slice(s.from + s.size, s.to - s.size)),
        display: s.size === 2,
        marks: child.marks,
      });
    }
  });
  const items = found.length > 0 ? found : NONE;
  blockCache.set(block, items);
  return items;
}

const docCache = new WeakMap<PmNode, readonly MathItem[]>();

/** Every formula of `doc`, in order. */
export function mathItems(doc: PmNode): readonly MathItem[] {
  const cached = docCache.get(doc);
  if (cached) return cached;
  const items: MathItem[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    const start = pos + 1;
    if (isMathBlock(node)) {
      const to = start + node.content.size;
      items.push({
        from: start,
        to,
        source: node.textContent,
        display: true,
        block: pos,
        marks: [],
      });
    } else if (!node.type.spec.code && !node.attrs.markdownHtml && !node.attrs.markdownRaw) {
      for (const it of inlineItems(node)) {
        items.push({ ...it, from: start + it.from, to: start + it.to });
      }
    }
    return false;
  });
  docCache.set(doc, items);
  return items;
}

/** Are formulas drawn here? `math-view.ts` draws from `pmd-view.ts`'s reveal, so that has to track one. */
export function showsMath(format: string | undefined, state: EditorState): boolean {
  return formatHasMath(format) && mathItems(state.doc).length > 0;
}
