import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { AddMarkStep, ReplaceAroundStep, ReplaceStep } from "@tiptap/pm/transform";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { isRaw } from "./markdown-html";
import { crossesSeam } from "./raw-join-guard";

/**
 * Keep marks Portable Markdown 0.1 has no syntax for out of a `.pmd` document.
 *
 * PMD's body is a strict Markdown dialect with no underline, superscript,
 * subscript or highlight mark (struck text and checklist boxes it has). The save writes such a mark as
 * its plain text and says so, so nothing is lost silently; this extension
 * stops the editor offering them in the first place:
 *
 *   1. **Shortcuts** (Underline `Mod-u`, Superscript `Mod-.`, Highlight
 *      `Mod-Shift-h`) are consumed, so the key neither toggles the mark nor
 *      falls through to the browser. Subscript has none.
 *   2. **Typed syntax** (`==x==`) is inserted as typed: `handleTextInput` here runs before the marks'
 *      input rules, because this extension's priority is higher.
 *   3. **Anything else** (a paste rule, a menu, a mark carried on pasted
 *      content) is caught after the fact: a local transaction that adds one of
 *      the marks is followed by one that removes them from the document. A
 *      remote change (the server's, through Yjs) does not set this off; the
 *      save writes such a mark as plain text and reports it.
 *   4. **Source shown as text** (a raw block: a table, a directive) saves
 *      as its plain text, so a mark there would lose its delimiters: in one,
 *      text is typed as typed (no input rule takes it, a mark's or a
 *      block's) and any formatting mark or link a local change adds is taken
 *      off again.
 *
 * A paste (HTML, or Markdown text read by `markdownToSlice`) is the third
 * case: `appendTransaction` runs inside the same dispatch, before the view
 * draws, so the formatting is never shown and then lost.
 *
 * `getFormat` is a live getter for the same reason as `PlaintextBreaksExtension`'s:
 * a mounted editor can outlive a change of its document's format. Not in
 * `buildSchemaExtensions()`, which takes no reactive arguments; the schema
 * (and its mark order) is the same for every format.
 */
export interface PmdMarksOptions {
  /** The ACTIVE document's format, re-read on every use. Never a captured value. */
  getFormat: () => string | undefined;
}

/** Marks a `.pmd` body cannot hold. */
export const PMD_UNSUPPORTED_MARKS: ReadonlySet<string> = new Set([
  "underline",
  "superscript",
  "subscript",
  "highlight",
]);

/** The marks' own shortcuts, spelled as their extensions spell them. */
const MARK_SHORTCUTS = ["Mod-u", "Mod-U", "Mod-.", "Mod-Shift-h"];

/** The typed form the Highlight input rule acts on. */
const TYPED_SYNTAX = [/(?:^|\s)(==(?!\s+==)((?:[^=]+))==(?!\s+==))$/];

/** On a paste into source shown as text, which has no `paste` meta: that would wake Link's paste rule. */
export const pastedSource = "pmdPastedSource";

const pmdMarksKey = new PluginKey("pmdMarks");

/** Marks a raw block's text would lose: it saves as plain text. */
const RAW_LOST_MARKS = ["bold", "italic", "strike", "code", "link", ...PMD_UNSUPPORTED_MARKS];

/**
 * The ranges, in the last transaction's document, that local transactions
 * changed or marked (a mark step maps nothing, so its own range counts).
 */
export function touchedRanges(trs: readonly Transaction[]): [number, number][] {
  const out: [number, number][] = [];
  trs.forEach((tr, t) => {
    if (tr.getMeta(ySyncPluginKey)) return;
    const later = (pos: number, assoc: number, i: number) => {
      let p = tr.mapping.slice(i + 1).map(pos, assoc);
      for (const next of trs.slice(t + 1)) p = next.mapping.map(p, assoc);
      return p;
    };
    tr.steps.forEach((step, i) => {
      if (step instanceof AddMarkStep) out.push([later(step.from, -1, i), later(step.to, 1, i)]);
      else
        step
          .getMap()
          .forEach((_a, _b, from, to) => out.push([later(from, -1, i), later(to, 1, i)]));
    });
  });
  return out;
}

/** Take formatting marks off raw blocks inside `ranges`. */
function unmarkRaw(tr: Transaction, ranges: [number, number][]): void {
  const doc = tr.doc;
  const types = RAW_LOST_MARKS.map((n) => doc.type.schema.marks[n]).filter((m) => m !== undefined);
  for (const [from, to] of ranges) {
    doc.nodesBetween(Math.max(0, from), Math.min(doc.content.size, to), (node, pos) => {
      if (!isRaw(node)) return true;
      for (const type of types) tr.removeMark(pos + 1, pos + node.nodeSize - 1, type);
      return false;
    });
  }
}

function unsupported(n: PmNode): boolean {
  return n.marks.some((m) => PMD_UNSUPPORTED_MARKS.has(m.type.name));
}

function holdsUnsupported(node: PmNode): boolean {
  let found = unsupported(node);
  node.descendants((n) => {
    if (found) return false;
    if (unsupported(n)) found = true;
    return !found;
  });
  return found;
}

/** Did a local transaction add one of the marks, by a mark step or in inserted content? */
function addsUnsupported(tr: Transaction): boolean {
  if (tr.getMeta(ySyncPluginKey)) return false;
  return tr.steps.some((step) => {
    if (step instanceof AddMarkStep) return PMD_UNSUPPORTED_MARKS.has(step.mark.type.name);
    if (step instanceof ReplaceStep || step instanceof ReplaceAroundStep) {
      let found = false;
      step.slice.content.forEach((n) => {
        if (!found && holdsUnsupported(n)) found = true;
      });
      return found;
    }
    return false;
  });
}

export const PmdMarksExtension = Extension.create<PmdMarksOptions>({
  name: "pmdMarks",
  // Above every mark's default (100), so its keymap and text input run first.
  priority: 1000,

  addOptions() {
    // Inert by default: nothing is blocked unless the document is a .pmd.
    return { getFormat: () => undefined };
  },

  addKeyboardShortcuts() {
    const consume = () => this.options.getFormat() === "pmd";
    return Object.fromEntries(MARK_SHORTCUTS.map((k) => [k, consume]));
  },

  addProseMirrorPlugins() {
    const isPmd = () => this.options.getFormat() === "pmd";
    return [
      new Plugin({
        key: pmdMarksKey,
        props: {
          handleTextInput(view, from, to, text) {
            if (!isPmd() || view.composing) return false;
            const $from = view.state.doc.resolve(from);
            // Typing over a raw seam is the raw join guard's to handle.
            if (from !== to && crossesSeam($from, view.state.doc.resolve(to))) return false;
            // Source shown as text takes no input rule at all: not a mark's, and
            // not a block's (`[x] ` would tick the item it sits in).
            const raw: boolean = isRaw($from.parent);
            if (raw) {
              view.dispatch(view.state.tr.insertText(text, from, to));
              return true;
            }
            const before =
              $from.parent.textBetween(
                Math.max(0, $from.parentOffset - 500),
                $from.parentOffset,
                undefined,
                "￼",
              ) + text;
            if (!TYPED_SYNTAX.some((re) => re.test(before))) return false;
            view.dispatch(view.state.tr.insertText(text, from, to));
            return true;
          },
          // A paste into source shown as text goes in as its text, so
          // no Markdown read or paste rule turns `~~x~~` into a mark that the
          // guard below would then take off, delimiters and all.
          handlePaste(view, event) {
            if (!isPmd()) return false;
            const { $from, $to } = view.state.selection;
            if (!isRaw($from.parent) || $from.parent !== $to.parent) return false;
            const text = event.clipboardData?.getData("text/plain")?.replace(/\r\n?/g, "\n");
            if (!text) return false;
            const tr = view.state.tr.insertText(text, $from.pos, $to.pos);
            view.dispatch(tr.setMeta(pastedSource, true).scrollIntoView());
            return true;
          },
        },
        appendTransaction(trs, _old, state) {
          if (!isPmd()) return null;
          const tr = state.tr;
          unmarkRaw(tr, touchedRanges(trs));
          if (!trs.some(addsUnsupported)) return tr.docChanged ? tr : null;
          for (const name of PMD_UNSUPPORTED_MARKS) {
            const type = state.schema.marks[name];
            if (type) tr.removeMark(0, state.doc.content.size, type);
          }
          for (const name of PMD_UNSUPPORTED_MARKS) {
            const type = state.schema.marks[name];
            if (type) tr.removeStoredMark(type);
          }
          return tr.docChanged || tr.storedMarksSet ? tr : null;
        },
      }),
    ];
  },
});
