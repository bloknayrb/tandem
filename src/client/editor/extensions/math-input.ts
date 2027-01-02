import { Extension, isNodeActive, textblockTypeInputRule } from "@tiptap/core";
import type { ResolvedPos } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type Transaction } from "@tiptap/pm/state";
import { AddMarkStep } from "@tiptap/pm/transform";
import { canOpenAfter, formatHasMath, NEW_MATH_BLOCK, scanMath } from "../../../shared/math/scan";
import { isMathBlock, type MathItem, mathItems } from "./math-items";

/**
 * Typing formulas in a Markdown document.
 *
 *  - The Markdown shortcuts (`*x*` to italic, `->` to an arrow) and automatic
 *    links stand aside inside an open formula: they would change its text.
 *  - `$$` and Enter opens a math block, and the same on its last line leaves it.
 */
export interface MathInputOptions {
  getFormat: () => string | undefined;
}

/**
 * Is the end of `text` inside a formula being typed? Only when what follows the
 * open `$` looks like math: `$5 *bold*` is a price and a word in bold.
 */
export function inOpenMath(text: string): boolean {
  const last = /\$\$?([^$]*)$/.exec(text);
  if (!last || last.index < (scanMath(text).at(-1)?.to ?? 0)) return false;
  if (!canOpenAfter(text[last.index - 1])) return false;
  // `**$PATH**`: a name, and the end of what was opened before its dollar.
  const closer = /^[A-Za-z]{2}\w*?(\*\*|__|~~|[*_])$/.exec(last[1])?.[1];
  if (closer && text.slice(0, last.index).includes(closer)) return false;
  return looksLikeMath(last[1]);
}

/** Two words of prose in a row: `max_retries to`. `dx dy` is none, being all short. */
const PROSE = /(?:^|\s)(?=[A-Za-z]{3}|\S+\s+[A-Za-z]{3})[A-Za-z]{2}\w*[,.;:]?\s+[A-Za-z]{2}/;

function looksLikeMath(content: string): boolean {
  if (content === "" || /^\s/.test(content)) return false;
  // Code ends no formula (only GitHub's $`x`$ holds any), and `${HOME}` is a name.
  if (/^[^`]+`|^\{[A-Za-z]{2}\w*\}/.test(content)) return false;
  const words = content.replace(/\\[A-Za-z]+|\{[^}]*\}?/g, " \\ ");
  if (PROSE.test(words)) return false;
  // `$5, total = 10`: an amount, then a word that no command or group holds.
  if (/^\d/.test(content) && /[A-Za-z]{3}/.test(words)) return false;
  // A command, a script, a group or an equation. `_` counts only after a character: `x_1`.
  if (/\\|[\^{=]|\w_/.test(content)) return true;
  return !/\s/.test(content) && !/^\d/.test(content);
}

/** The text between the start of `$pos`'s block and `$pos`. */
function textBefore($pos: ResolvedPos): string {
  return $pos.parent.textBetween(0, $pos.parentOffset, undefined, "\ufffc");
}

const typingMath = ($pos: ResolvedPos) => inOpenMath(textBefore($pos));

/** Is `tr` the link extension making a web address of `p.me` in `$a = p.me$`? */
function linksInMath(tr: Transaction): boolean {
  // A link the user makes says so, or covers what they selected.
  if (tr.getMeta("preventAutolink") || !tr.selection.empty) return false;
  return tr.steps.some((step) => {
    if (!(step instanceof AddMarkStep) || step.mark.type.name !== "link") return false;
    const inside = (it: MathItem) => step.from < it.to && step.to > it.from;
    return typingMath(tr.doc.resolve(step.from)) || mathItems(tr.before).some(inside);
  });
}

export const MathInputExtension = Extension.create<MathInputOptions>({
  name: "mathInput",

  addOptions() {
    return { getFormat: () => undefined };
  },

  /**
   * A math block is stored as a code block, so the plain toggle would turn a formula
   * into a paragraph of LaTeX, which reads as prose. It becomes an ordinary code block.
   * Replaces CodeBlock's command, being registered after it.
   */
  addCommands() {
    return {
      toggleCodeBlock:
        (attributes) =>
        ({ commands, state }) =>
          formatHasMath(this.options.getFormat()) &&
          isNodeActive(state, "codeBlock", { language: "math" })
            ? commands.updateAttributes("codeBlock", { language: null, mathFence: null })
            : commands.toggleNode("codeBlock", "paragraph", attributes),
    };
  },

  addInputRules() {
    return [
      textblockTypeInputRule({
        find: (text) =>
          text === "$$\n" && formatHasMath(this.options.getFormat()) ? { index: 0, text } : null,
        type: this.editor.schema.nodes.codeBlock,
        getAttributes: NEW_MATH_BLOCK,
      }),
    ];
  },

  addKeyboardShortcuts() {
    return {
      Enter: () => {
        const { $from, empty } = this.editor.state.selection;
        const block = $from.parent;
        if (!empty || !isMathBlock(block) || !block.attrs.mathFence) return false;
        if (!formatHasMath(this.options.getFormat())) return false;
        if ($from.parentOffset !== block.content.size) return false;
        const closer = /(?:^|\n)\$\$$/.exec(block.textContent)?.[0];
        if (!closer) return false;
        return this.editor
          .chain()
          .deleteRange({ from: $from.pos - closer.length, to: $from.pos })
          .exitCode()
          .run();
      },
    };
  },

  addProseMirrorPlugins() {
    const active = () => formatHasMath(this.options.getFormat());
    return [
      new Plugin({
        key: new PluginKey("mathInput"),
        // Tiptap types the text first and converts it in a transaction of its own, from
        // the keyboard and from an IME alike: only the conversion is refused.
        filterTransaction: (tr, state) => {
          if (!active()) return true;
          if (tr.getMeta("inputRule")) return !typingMath(state.selection.$from);
          return !linksInMath(tr);
        },
        props: {
          // A formula over several lines hides its line breaks, and at the end of one
          // Chrome types a space as a no-break space (`.drawn-hide-lines`).
          handleTextInput: (view, from, to, text) => {
            if (text !== "\u00a0" || !active()) return false;
            const typed = textBefore(view.state.doc.resolve(from));
            const last = scanMath(typed).at(-1);
            if (last?.to !== typed.length) return false;
            if (!typed.slice(last.from).includes("\n")) return false;
            const tr = view.state.tr.insertText(" ", from, to);
            const caret = TextSelection.create(tr.doc, from + 1); // selection-ok: collapsed caret after typed text
            view.dispatch(tr.setSelection(caret).scrollIntoView()); // selection-ok: a collapsed caret, after typed text
            return true;
          },
        },
      }),
    ];
  },
});
