/**
 * The Pages view's "Edit on page" wiring (plan step 4), out of
 * `PmdPages.svelte` (lists-and-quotes plan, L0): whether the mode is offered
 * and why not, the note the view shows when it can't start or ends, and the
 * mode's start and end. Offered only where the server offers this engine and
 * the window's scale is one the fidelity check passed. The text stays in the
 * editor; the mode draws it on its pages there. Any refusal goes back to Text
 * and says why.
 *
 * Call `pageEditView` once, while the component is being set up: its effects
 * belong to that component. Pass `inputs` as getters over the component's own
 * props and state: each effect reads only the inputs it names, so the mode is
 * not restarted by a new pages answer.
 */
import type { Editor as TiptapEditor } from "@tiptap/core";
import { untrack } from "svelte";
import type * as Y from "yjs";
import { Y_MAP_DOCUMENT_META, Y_MAP_EXTERNAL_CONFLICT } from "../../shared/constants.js";
import { windowEngine } from "../utils/pmd-faces.js";
import type { PmdPages, PmdPagesRefusal } from "../utils/pmd-pages.js";
import type { PmdViewMode } from "../utils/pmd-pages-mode.svelte.js";
import { setPmdPagesMode } from "../utils/pmd-pages-mode.svelte.js";
import { pagesProblem } from "../utils/pmd-pages-problem.js";
import type { PmdPagesSession } from "../utils/pmd-pages-session.svelte.js";
import { tooDeep } from "./pmd-page-edit/leaves.js";
import { cssZoom, editWhyNot, startPageEdit, takesWhileEditing } from "./pmd-page-edit/mode.js";
import { editEndNote, editWhyNote } from "./pmd-page-edit/why-note.js";

/** How long after the last edit the depth check (`tooDeep`) is read again. */
const DEEP_SETTLE_MS = 500;

/** How long a passing note (a deletion refused on a page still loading) stays. */
const PASSING_NOTE_MS = 3000;

export interface PageEditInputs {
  documentId: string;
  ydoc: Y.Doc;
  editor: TiptapEditor | null;
  mode: PmdViewMode;
  session: PmdPagesSession | null;
  pages: PmdPages | null;
  refusal: PmdPagesRefusal | null;
}

export function pageEditView(inputs: PageEditInputs) {
  const engine = windowEngine();
  let scale = $state(1);
  $effect(() => {
    // A resolution query matches one ratio only, so it is armed again for the
    // new one each time it fires; a browser zoom also fires resize.
    let media: MediaQueryList | null = null;
    const read = () => {
      scale = cssZoom() * window.devicePixelRatio;
      media?.removeEventListener("change", read);
      media = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      media.addEventListener("change", read);
    };
    read();
    window.addEventListener("resize", read);
    return () => {
      window.removeEventListener("resize", read);
      media?.removeEventListener("change", read);
    };
  });

  // The external-conflict flag, so a document reopened in the mode under a
  // conflict is told so, not that its text can't be matched (PR 3005 review 7).
  let conflicted = $state(false);
  $effect(() => {
    const meta = inputs.ydoc.getMap(Y_MAP_DOCUMENT_META);
    const read = () => {
      conflicted = !!meta.get(Y_MAP_EXTERNAL_CONFLICT);
    };
    read();
    meta.observe(read);
    return () => meta.unobserve(read);
  });

  // While editing on the page, the last good answer stands when the session
  // drops one (a refusal mid-typing) or gives one that waiting clears (not live,
  // no hits, no pages): the mode asks for its own layout and retries its own refusals,
  // so it, not this view, decides when to give up. A document reopened in the
  // mode has no good answer to keep yet and no mode running to retry, so a
  // passing first answer ends it with its note (below), as any first refusal does.
  let keptPages = $state<PmdPages | null>(null);
  let keptFor: PmdPagesSession | null = null;
  $effect(() => {
    const { pages: p, session: s, mode } = inputs;
    const editing = mode === "edit" && s === keptFor && untrack(() => keptPages) !== null;
    if (p && (!editing || takesWhileEditing(p, engine, scale))) keptPages = p;
    else if (!p && !editing) keptPages = null;
    keptFor = s;
  });
  const known = $derived.by(() => {
    const { mode, pages } = inputs;
    return mode === "edit" ? (keptPages ?? pages) : (pages ?? keptPages);
  });
  // Rule 7's layout time is judged on entering the mode (the button, and the start
  // below the first time it runs), never while editing. $state, so leaving the mode
  // judges it again; the start effect's write changes nothing it reads.
  let timeJudgedFor = $state<string | null>(null);
  $effect(() => {
    if (inputs.mode !== "edit") timeJudgedFor = null;
  });
  // Read again when a layout arrives (it follows each edit), when the editor
  // or document changes, and after an edit settles: not on every keystroke
  // (PR 3027 review 2, finding 4).
  let settled = $state(0);
  $effect(() => {
    const editor = inputs.editor;
    if (!editor) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onUpdate = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => settled++, DEEP_SETTLE_MS);
    };
    editor.on("update", onUpdate);
    return () => {
      editor.off("update", onUpdate);
      if (timer) clearTimeout(timer);
    };
  });
  const deep = $derived.by(() => {
    void known;
    void settled;
    void inputs.documentId;
    const doc = inputs.editor?.state.doc;
    return doc ? tooDeep(doc) : false;
  });
  // Too deep only keeps the mode from being offered: a running mode refuses
  // it itself, through the end that waits out a composition (PR 3027
  // review 6, finding 5).
  const editWhy = $derived(
    editWhyNot(
      known,
      engine,
      scale,
      timeJudgedFor !== inputs.documentId,
      conflicted,
      deep && inputs.mode !== "edit",
    ),
  );
  const canEdit = $derived(editWhy === null);
  let editNote = $state("");
  $effect(() => {
    if (inputs.mode !== "edit") return;
    const { refusal, documentId } = inputs;
    if (editWhy !== null && known) {
      editNote = editWhyNote(editWhy, pagesProblem(known) !== null);
      setPmdPagesMode(documentId, "text");
    } else if (!known && refusal && refusal !== "unavailable") {
      // A document reopened in the mode whose first answer is refused: no
      // mode has run to retry it. ("unavailable" retries on its own.)
      editNote = "This page couldn't be laid out for editing, so it's back in the Text view.";
      setPmdPagesMode(documentId, "text");
    }
  });
  $effect(() => {
    // canEdit too: a document reopened in "edit" waits for its pages answer.
    // Inputs read after the mode test, so outside the mode only it is tracked.
    if (inputs.mode !== "edit" || !canEdit) return;
    const { editor, documentId: id, ydoc } = inputs;
    if (!editor || editor.isDestroyed) return;
    editNote = "";
    // The end is reported a microtask later: by then this effect may belong to
    // another document, so it answers only for its own, and only while it runs.
    timeJudgedFor = id;
    let alive = true;
    let passing: ReturnType<typeof setTimeout> | null = null;
    const stop = startPageEdit(
      editor,
      id,
      ydoc,
      (why) => {
        if (!alive) return false;
        editNote = editEndNote(why);
        setPmdPagesMode(id, "text");
        return true;
      },
      // Called a microtask after the refused transaction, never inside it.
      (text) => {
        if (!alive) return;
        editNote = text;
        if (passing) clearTimeout(passing);
        passing = setTimeout(() => {
          if (alive && editNote === text) editNote = "";
        }, PASSING_NOTE_MS);
      },
    );
    return () => {
      alive = false;
      if (passing) clearTimeout(passing);
      stop();
    };
  });

  return {
    get editWhy() {
      return editWhy;
    },
    get canEdit() {
      return canEdit;
    },
    get editNote() {
      return editNote;
    },
    /** The user's own pick of a view: an old note about the mode no longer applies. */
    pick(next: PmdViewMode): void {
      // The depth is read again after an edit settles: an edit in that wait
      // may have nested past the cap, so the button checks it itself (PR 3027
      // review 12, finding 3).
      const doc = inputs.editor?.state.doc;
      // Not while already editing: the running mode refuses it itself
      // (review 16, finding 4).
      if (next === "edit" && inputs.mode !== "edit" && doc && tooDeep(doc)) {
        settled++;
        editNote = editWhyNote("too-deep", false);
        return;
      }
      editNote = "";
      setPmdPagesMode(inputs.documentId, next);
    },
  };
}
