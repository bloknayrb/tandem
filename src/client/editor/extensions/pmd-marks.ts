import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { AddMarkStep, ReplaceAroundStep, ReplaceStep } from "@tiptap/pm/transform";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { crossesSeam } from "./raw-join-guard";

/**
 * Keep marks Portable Markdown 0.1 has no syntax for out of a `.pmd` document.
 *
 * PMD's body is a strict Markdown dialect with no strikethrough, underline,
 * superscript, subscript or highlight mark. The save writes such a mark as
 * its plain text and says so, so nothing is lost silently; this extension
 * stops the editor offering them in the first place:
 *
 *   1. **Shortcuts** (Strike `Mod-Shift-s`, Underline `Mod-u`, Superscript
 *      `Mod-.`, Subscript `Mod-,`, Highlight `Mod-Shift-h`) are consumed, so
 *      the key neither toggles the mark nor falls through to the browser.
 *   2. **Typed syntax** (`~~x~~`, `==x==`, and `[ ] ` starting a checklist item)
 *      is inserted as typed: `handleTextInput` here runs before the marks'
 *      input rules, because this extension's priority is higher.
 *   3. **Anything else** (a paste rule, a menu, a mark carried on pasted
 *      content) is caught after the fact: a local transaction that adds one of
 *      the marks is followed by one that removes them from the document. A
 *      remote change (the server's, through Yjs) does not set this off; the
 *      save writes such a mark as plain text and reports it.
 *
 * A checklist item is a `checked` attribute on a list item, not a mark, and
 * is caught the same way and made a plain item.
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
  "strike",
  "underline",
  "superscript",
  "subscript",
  "highlight",
]);

/** The marks' own shortcuts, spelled as their extensions spell them. */
const MARK_SHORTCUTS = ["Mod-Shift-s", "Mod-u", "Mod-U", "Mod-.", "Mod-,", "Mod-Shift-h"];

/** The typed forms the Strike, Highlight and checklist input rules act on. */
const TYPED_SYNTAX = [
  /(?:^|\s)(~~(?!\s+~~)((?:[^~]+))~~(?!\s+~~))$/,
  /(?:^|\s)(==(?!\s+==)((?:[^=]+))==(?!\s+==))$/,
  /^\[([ xX])\]\s$/,
];

const pmdMarksKey = new PluginKey("pmdMarks");

/** A checklist item: `checked` set on a `listItem` (a task list PMD has no syntax for). */
function isChecklistItem(n: PmNode): boolean {
  return n.type.name === "listItem" && n.attrs.checked != null;
}

function unsupported(n: PmNode): boolean {
  return n.marks.some((m) => PMD_UNSUPPORTED_MARKS.has(m.type.name)) || isChecklistItem(n);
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
        },
        appendTransaction(trs, _old, state) {
          if (!isPmd() || !trs.some(addsUnsupported)) return null;
          const tr = state.tr;
          for (const name of PMD_UNSUPPORTED_MARKS) {
            const type = state.schema.marks[name];
            if (type) tr.removeMark(0, state.doc.content.size, type);
          }
          for (const name of PMD_UNSUPPORTED_MARKS) {
            const type = state.schema.marks[name];
            if (type) tr.removeStoredMark(type);
          }
          // A checklist item (pasted `- [ ] x`, or HTML with `data-checked`)
          // becomes a plain item.
          state.doc.descendants((n, pos) => {
            if (isChecklistItem(n)) tr.setNodeMarkup(pos, undefined, { ...n.attrs, checked: null });
          });
          return tr.docChanged || tr.storedMarksSet ? tr : null;
        },
      }),
    ];
  },
});

/**
 * The format an editor's `PmdMarksExtension` reads, for UI that holds the
 * editor but not the tab (the formatting toolbar); undefined without one.
 */
export function editorFormat(
  editor:
    | { extensionManager?: { extensions: readonly { name: string; options: unknown }[] } }
    | null
    | undefined,
): string | undefined {
  const ext = editor?.extensionManager?.extensions.find((e) => e.name === "pmdMarks");
  return (ext?.options as PmdMarksOptions | undefined)?.getFormat();
}
