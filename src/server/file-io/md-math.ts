import type { Code as CodeNode, Html, Parents, Root, Text } from "mdast";
import type { CompileContext, Extension as MdastExtension, Token } from "mdast-util-from-markdown";
import type {
  Code,
  Effects,
  State,
  Extension as SyntaxExtension,
  TokenizeContext,
} from "micromark-util-types";
import {
  canOpenAfter,
  escapesToKeep,
  indexMathBlocks,
  isInlineMath,
  type MathBlocks,
  type MathShape,
  readFormula,
  readMathShape,
} from "../../shared/math/scan.js";

/**
 * Math in the Markdown parser. Tandem's own extension rather than
 * `micromark-extension-math`, which reads `$5 and $10` as a formula, lets an
 * unclosed `$$` swallow the rest of the file, and whose serializer half escapes
 * every `$` in prose.
 *
 * The tree it makes holds standard nodes only: inline math is `text` holding its
 * source, and a `$$` block is `code` with `lang: "math"` and `data.mathFence`.
 */

declare module "micromark-util-types" {
  interface TokenTypeMap {
    mathText: "mathText";
    mathTextData: "mathTextData";
    mathFlow: "mathFlow";
    mathFlowMarker: "mathFlowMarker";
    mathFlowValue: "mathFlowValue";
  }
}

declare module "mdast" {
  interface CodeData {
    /** The layout of a `$$` block; absent on an ordinary fence. */
    mathFence?: MathShape;
  }
  interface TextData {
    /** Offsets in `value` of dollars the file escaped (`\$` or `&#36;`). Gone once parsed. */
    escapedDollars?: number[];
  }
}

const DOLLAR = 36;
const BACKSLASH = 92;

/** What the block tokenizer and `parseWithMath` tell each other during one parse. */
interface ParseState {
  blocks: MathBlocks;
  /** Openers to read as prose, because their closing line lies outside their quote or list item. */
  disabled: Set<number>;
  /** How many openers this pass found to be one of those (and disabled). */
  failed: number;
}

const isEol = (code: Code): boolean => code !== null && code < -2;

function toChar(code: Code): string | undefined {
  if (code === null) return undefined;
  if (code < 0) return isEol(code) ? "\n" : " ";
  return String.fromCharCode(code);
}

function tokenizeInline(this: TokenizeContext, effects: Effects, ok: State, nok: State): State {
  const { previous } = this;
  let size = 0;
  let closing = 0;
  let content = "";
  return start;

  function start(code: Code): State | undefined {
    if (!canOpenAfter(toChar(previous))) return nok(code);
    effects.enter("mathText");
    effects.enter("mathTextData");
    return open(code);
  }
  function open(code: Code): State | undefined {
    if (code === DOLLAR) {
      size++;
      effects.consume(code);
      return open;
    }
    if (size > 2) return nok(code);
    return inside(code);
  }
  function inside(code: Code): State | undefined {
    if (code === null) return nok(code);
    if (code === DOLLAR) {
      closing = 0;
      return close(code);
    }
    if (isEol(code)) {
      effects.exit("mathTextData");
      effects.enter("lineEnding");
      effects.consume(code);
      effects.exit("lineEnding");
      content += "\n";
      return afterEol;
    }
    content += toChar(code);
    effects.consume(code);
    return code === BACKSLASH ? escaped : inside;
  }
  function afterEol(code: Code): State | undefined {
    if (code === null || isEol(code)) return nok(code);
    effects.enter("mathTextData");
    return inside(code);
  }
  function escaped(code: Code): State | undefined {
    if (code === null || isEol(code)) return inside(code);
    content += toChar(code);
    effects.consume(code);
    return inside;
  }
  function close(code: Code): State | undefined {
    if (code === DOLLAR) {
      closing++;
      effects.consume(code);
      return close;
    }
    if (size === 2 && closing === 1) {
      content += "$";
      return inside(code);
    }
    if (closing !== size || !isInlineMath(size, content, toChar(code))) return nok(code);
    effects.exit("mathTextData");
    effects.exit("mathText");
    return ok(code);
  }
}

/** The next line exists and is not a lazy continuation of a quote or list. */
const ownNextLine = {
  partial: true,
  tokenize(this: TokenizeContext, effects: Effects, ok: State, nok: State): State {
    const { parser } = this;
    const line = () => this.now().line;
    return (code) => {
      if (code === null) return nok(code);
      effects.enter("lineEnding");
      effects.consume(code);
      effects.exit("lineEnding");
      return (next) => (parser.lazy[line()] ? nok(next) : ok(next));
    };
  },
};

/**
 * A `$$` block. It decides on its first two characters, from the index of the
 * whole text, and never backs out: micromark settles quotes and lists line by
 * line while a block is open, and those decisions cannot be undone. A block
 * whose container ends before its closing line is put in `disabled`, and
 * `parseWithMath` reads the text again without it.
 */
function tokenizeBlock(
  this: TokenizeContext,
  state: ParseState,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const offset = () => this.now().offset;
  const interrupting = () => this.interrupt;
  const opener = this.now().offset;
  let closer = -1;
  return start;

  function start(code: Code): State | undefined {
    const found = state.disabled.has(opener) ? null : state.blocks.closerOf(opener);
    if (found === null) return nok(code);
    closer = found;
    effects.enter("mathFlow");
    return marker(code, afterOpener);
  }
  function marker(code: Code, next: State): State | undefined {
    effects.enter("mathFlowMarker");
    let left = 2;
    return eat(code);
    function eat(c: Code): State | undefined {
      if (left === 0 || c !== DOLLAR) {
        effects.exit("mathFlowMarker");
        return next(c);
      }
      left--;
      effects.consume(c);
      return eat;
    }
  }
  function afterOpener(code: Code): State | undefined {
    return interrupting() ? ok(code) : between(code);
  }
  function between(code: Code): State | undefined {
    if (offset() === closer && code === DOLLAR) return marker(code, trailing);
    if (code === null) return unclosed(code);
    if (isEol(code)) return effects.check(ownNextLine, eol, unclosed)(code);
    effects.enter("mathFlowValue");
    return value(code);
  }
  function eol(code: Code): State | undefined {
    effects.enter("lineEnding");
    effects.consume(code);
    effects.exit("lineEnding");
    return between;
  }
  function value(code: Code): State | undefined {
    if (code === null || isEol(code) || offset() === closer) {
      effects.exit("mathFlowValue");
      return between(code);
    }
    effects.consume(code);
    return value;
  }
  /** Only spaces can follow the closing `$$`: the index checked the line. */
  function trailing(code: Code): State | undefined {
    if (code === null || isEol(code)) {
      effects.exit("mathFlow");
      return ok(code);
    }
    effects.enter("whitespace");
    return space(code);
  }
  function space(code: Code): State | undefined {
    if (code === null || isEol(code)) {
      effects.exit("whitespace");
      return trailing(code);
    }
    effects.consume(code);
    return space;
  }
  function unclosed(code: Code): State | undefined {
    state.disabled.add(opener);
    state.failed++;
    effects.exit("mathFlow");
    return ok(code);
  }
}

function mathSyntax(state: ParseState): SyntaxExtension {
  return {
    flow: {
      [DOLLAR]: {
        name: "mathFlow",
        concrete: true,
        tokenize(effects, ok, nok) {
          return tokenizeBlock.call(this, state, effects, ok, nok);
        },
      },
    },
    text: { [DOLLAR]: { name: "mathText", tokenize: tokenizeInline } },
  };
}

function enterText(this: CompileContext, token: Token): void {
  this.config.enter.data.call(this, token);
}

function exitText(this: CompileContext, token: Token): void {
  this.config.exit.data.call(this, token);
}

/**
 * An inline formula while the tree is built. Not `text` yet: once the tree
 * stands, GFM looks through every text node for bare addresses and would make a
 * link of the one in `$\href{https://a.example}{x}$`. `settleText` joins it to the text around it.
 */
interface MathSource {
  type: "mathSource";
  value: string;
  position?: Text["position"];
}

function enterInlineMath(this: CompileContext, token: Token): void {
  this.enter({ type: "mathSource", value: "" } satisfies MathSource as unknown as Text, token);
  this.buffer();
}

function exitInlineMath(this: CompileContext, token: Token): void {
  const source = readFormula(this.resume());
  const node = this.stack[this.stack.length - 1] as unknown as MathSource;
  // A table cell's `\|` is a plain bar: GFM unescapes it before anything else reads the cell.
  const inTable = (this.data as { inTable?: boolean }).inTable;
  node.value = inTable ? source.replace(/\\\|/g, "|") : source;
  this.exit(token);
}

/** Remember which dollars the file escaped, so they do not come back as a formula. */
function noteEscapedDollar(context: CompileContext): void {
  const tail = context.stack[context.stack.length - 1] as Text;
  if (tail.type !== "text") return;
  tail.data ??= {};
  tail.data.escapedDollars ??= [];
  tail.data.escapedDollars.push(tail.value.length);
}

function exitEscape(this: CompileContext, token: Token): void {
  if (this.sliceSerialize(token) === "$") noteEscapedDollar(this);
  exitText.call(this, token);
}

/** `&#36;`, `&#x24;` and `&dollar;` escape a dollar as `\$` does. The value itself follows on exit. */
function enterReference(this: CompileContext, token: Token): void {
  enterText.call(this, token);
  if (/^&(?:#0*36|#[xX]0*24|dollar);$/.test(this.sliceSerialize(token))) noteEscapedDollar(this);
}

const mathFromMarkdown: MdastExtension = {
  enter: {
    mathText: enterInlineMath,
    mathTextData: enterText,
    mathFlow(token) {
      this.enter({ type: "code", lang: "math", meta: null, value: "" } as CodeNode, token);
      this.buffer();
    },
    mathFlowValue: enterText,
    characterReference: enterReference,
  },
  exit: {
    mathText: exitInlineMath,
    mathTextData: exitText,
    characterEscapeValue: exitEscape,
    mathFlowValue: exitText,
    mathFlow(token) {
      const { text, shape } = readMathShape(this.resume());
      const node = this.stack[this.stack.length - 1] as CodeNode;
      node.value = text;
      node.data = { mathFence: shape };
      this.exit(token);
    },
  },
};

/**
 * Split a text the scanner would now read as a formula, though the file escaped
 * one of its dollars, so that dollar stays escaped: `\$x\$` is held as a raw
 * `\$` followed by `x$`. Without this the next save would write a real formula.
 */
function keepEscapes({ value, data }: Text): (Text | Html)[] {
  const out: (Text | Html)[] = [];
  let start = 0;
  for (const cut of escapesToKeep(value, new Set(data?.escapedDollars))) {
    if (cut > start) out.push({ type: "text", value: value.slice(start, cut) });
    out.push({ type: "html", value: "\\$" });
    start = cut + 1;
  }
  if (start < value.length) out.push({ type: "text", value: value.slice(start) });
  return out;
}

/** Turn each formula back into text, one node with the text it stands in. */
function joinFormulas(children: (Parents | Text | MathSource)[]): (Parents | Text)[] {
  const out: (Parents | Text)[] = [];
  let afterFormula = false;
  for (const child of children) {
    const formula = child.type === "mathSource";
    const node: Parents | Text = formula ? { ...child, type: "text" } : child;
    const tail = out[out.length - 1];
    if (node.type === "text" && tail?.type === "text" && (formula || afterFormula)) {
      const escaped = node.data?.escapedDollars?.map((at) => at + tail.value.length);
      if (escaped) {
        tail.data = { escapedDollars: [...(tail.data?.escapedDollars ?? []), ...escaped] };
      }
      tail.value += node.value;
      if (tail.position && node.position) tail.position.end = node.position.end;
    } else out.push(node);
    afterFormula = formula;
  }
  return out;
}

/** Iterative: the depth cap is only applied after the parse. */
function settleText(root: Root): void {
  const stack: Parents[] = [root];
  for (let parent = stack.pop(); parent; parent = stack.pop()) {
    const children = joinFormulas(parent.children as (Parents | Text | MathSource)[]);
    parent.children = children.flatMap((child): (Parents | Text | Html)[] => {
      if (child.type === "text") return child.data?.escapedDollars ? keepEscapes(child) : [child];
      if ("children" in child) stack.push(child);
      return [child];
    }) as typeof parent.children;
  }
}

/**
 * How often one text is read before its `$$` blocks are given up as prose. The
 * openers that fail are all dropped at once, so a second reading settles every
 * ordinary file; a third is needed only where dropping one makes another.
 */
const MAX_PASSES = 4;

/** Read `text` with math on: `parse` gets the extensions to add to its own. */
export function parseWithMath(
  text: string,
  parse: (syntax: SyntaxExtension, tree: MdastExtension) => Root,
): Root {
  const state: ParseState = { blocks: indexMathBlocks(text), disabled: new Set(), failed: 0 };
  for (let pass = 1; ; pass++) {
    state.failed = 0;
    const tree = parse(mathSyntax(state), mathFromMarkdown);
    if (state.failed === 0) {
      settleText(tree);
      return tree;
    }
    if (pass >= MAX_PASSES) state.blocks = { closerOf: () => null };
  }
}
