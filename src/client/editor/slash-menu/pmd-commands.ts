import type { Editor as TiptapEditor } from "@tiptap/core";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import {
  canBox,
  canBreakPage,
  canInsertField,
  fieldTr,
  insertBox,
  offOnPages,
  pageBreakTr,
} from "../pmd-insert";
import type { SlashCommandItem } from "./commands";

const isPmd = (format: string | undefined) => format === "pmd";

/** Applies an insert where it can go; the rows are offered only there. */
const apply = (make: (state: EditorState) => Transaction | null) => (editor: TiptapEditor) => {
  const tr = make(editor.state);
  if (tr) editor.view.dispatch(tr);
};

/** A row's `whyNot`, for one that needs `can`. */
const needs = (can: (state: EditorState) => boolean, why: string) => (state: EditorState) =>
  offOnPages(state) ?? (can(state) ? null : why);

const breakNeeds = needs(canBreakPage, "Put the cursor in text first");
const boxNeeds = needs(canBox, "Select the whole of the box that is there");
const fieldNeeds = needs(canInsertField, "Put the cursor in text first");

/** What only a `.pmd` holds: the slash menu's rows, and the Insert menu's. */
export const PMD_COMMANDS: SlashCommandItem[] = [
  {
    id: "pmd-page-break",
    label: "Page break",
    keywords: ["new page", "sheet"],
    hint: "page",
    icon: {
      kind: "svg",
      els: [
        {
          tag: "path",
          attrs: { d: "M3.5 2v3.5h9V2M3.5 14v-3.5h9V14M1.5 8h2M5.5 8h2M9.5 8h2M13 8h1.5" },
        },
      ],
    },
    inFormat: isPmd,
    whyNot: breakNeeds,
    run: apply(pageBreakTr),
  },
  {
    id: "pmd-box",
    label: "Box",
    keywords: ["note", "callout", "frame"],
    hint: "box",
    icon: {
      kind: "svg",
      els: [{ tag: "path", attrs: { d: "M2.5 3.5h11v9h-11zM5 6.5h6M5 9.5h4" } }],
    },
    inFormat: isPmd,
    whyNot: boxNeeds,
    run: (editor) => insertBox(editor.view, "note"),
  },
  {
    id: "pmd-figure",
    label: "Figure",
    keywords: ["picture", "image", "caption"],
    hint: "fig",
    icon: {
      kind: "svg",
      els: [
        { tag: "path", attrs: { d: "M2.5 2.5h11v8h-11zM4 9l2.5-3 2 2 1.5-1.5L12 9M4.5 13.5h7" } },
      ],
    },
    inFormat: isPmd,
    whyNot: boxNeeds,
    run: (editor) => insertBox(editor.view, "figure"),
  },
  {
    id: "pmd-field",
    label: "Text field",
    keywords: ["form", "input", "answer"],
    hint: "field",
    icon: { kind: "svg", els: [{ tag: "path", attrs: { d: "M1.5 5h13v6h-13zM4 7v2" } }] },
    inFormat: isPmd,
    whyNot: fieldNeeds,
    run: apply((state) => fieldTr(state, "field")),
  },
  {
    id: "pmd-check",
    label: "Check box",
    keywords: ["form", "tick", "checkbox"],
    hint: "tick",
    icon: {
      kind: "svg",
      els: [{ tag: "path", attrs: { d: "M3.5 3.5h9v9h-9zM5.5 8l2 2 3.5-4" } }],
    },
    inFormat: isPmd,
    whyNot: fieldNeeds,
    run: apply((state) => fieldTr(state, "check")),
  },
  {
    id: "pmd-choice",
    label: "Choice",
    keywords: ["form", "radio", "option", "pick", "select"],
    hint: "pick",
    icon: {
      kind: "svg",
      els: [
        { tag: "circle", attrs: { cx: "8", cy: "8", r: "5.5" } },
        {
          tag: "circle",
          attrs: { cx: "8", cy: "8", r: "2", fill: "currentColor", stroke: "none" },
        },
      ],
    },
    inFormat: isPmd,
    whyNot: fieldNeeds,
    run: apply((state) => fieldTr(state, "choice")),
  },
];
