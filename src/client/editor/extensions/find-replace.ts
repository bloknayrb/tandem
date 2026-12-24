import { Extension } from "@tiptap/core";
import { type EditorState, Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { replaceable } from "./frontmatter-guard";
import { hasRoomFor, refusedForSize } from "./size-guard";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    tandemFindReplace: {
      find: (opts: FindReplaceOptions) => ReturnType;
      findNext: () => ReturnType;
      findPrev: () => ReturnType;
      findClose: () => ReturnType;
    };
  }
}

export const findReplaceKey = new PluginKey<FindReplaceState>("tandemFindReplace");

export interface FindReplaceOptions {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regexMode: boolean;
}

export interface MatchRange {
  from: number;
  to: number;
}

export interface FindReplaceState {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regexMode: boolean;
  matches: MatchRange[];
  activeIndex: number;
  decoSet: DecorationSet;
}

type FindReplaceMeta =
  | { type: "find"; opts: FindReplaceOptions }
  | { type: "close" }
  | { type: "next" }
  | { type: "prev" };

const EMPTY_STATE: FindReplaceState = {
  query: "",
  caseSensitive: false,
  wholeWord: false,
  regexMode: false,
  matches: [],
  activeIndex: -1,
  decoSet: DecorationSet.empty,
};

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildRegex(
  opts: Pick<FindReplaceOptions, "query" | "caseSensitive" | "wholeWord" | "regexMode">,
): RegExp | null {
  if (!opts.query) return null;
  try {
    const pattern = opts.regexMode ? opts.query : escapeRegex(opts.query);
    const flags = opts.caseSensitive ? "g" : "gi";
    const wrapped = opts.wholeWord ? `\\b${pattern}\\b` : pattern;
    return new RegExp(wrapped, flags);
  } catch {
    return null;
  }
}

function walkMatches(doc: EditorState["doc"], opts: FindReplaceOptions): MatchRange[] {
  const re = buildRegex(opts);
  if (!re) return [];

  const result: MatchRange[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return;
    // NOT `node.textContent` (#1774). `textContent` is `textBetween(0, size, "")`,
    // which charges a `hardBreak` **0** characters while ProseMirror charges its
    // `nodeSize` of **1** — so the index-into-text and the PM offset below drifted
    // by one per PRECEDING break in the block, compounding. Giving every inline
    // LEAF exactly one character makes char index equal PM offset by construction
    // rather than by counting breaks. `leafText` is passed explicitly rather than
    // left to a node's `spec.leafText`, so a future leaf declaring a
    // multi-character one cannot silently re-break the alignment.
    //
    // The argument covers inline LEAVES only: `Fragment.textBetween` gives an
    // inline NON-leaf `nodeText = ""` and recurses, while its `nodeSize` is
    // `2 + content.size` — a 2-per-node drift no `leafText` can reach. Safe today
    // because `hardBreak` is the schema's only inline node.
    //
    // DELIBERATE TWIN: `src/client/positions.ts#textblockFlatText` walks the same
    // shape and gives every non-`hardBreak` inline leaf ZERO characters, on
    // purpose — that walk aligns to the server's flat text, this one to PM
    // positions. Any future inline node, leaf or not, has to be considered in
    // BOTH walks.
    const text = node.textBetween(0, node.content.size, undefined, "\n");
    for (const m of text.matchAll(re)) {
      const idx = m.index ?? 0;
      result.push({ from: pos + 1 + idx, to: pos + 1 + idx + m[0].length });
    }
  });
  return result;
}

function buildDecoSet(
  doc: EditorState["doc"],
  matches: MatchRange[],
  activeIndex: number,
): DecorationSet {
  if (matches.length === 0) return DecorationSet.empty;
  const decos: Decoration[] = [];
  for (let i = 0; i < matches.length; i++) {
    const { from, to } = matches[i];
    try {
      decos.push(
        Decoration.inline(from, to, {
          class: i === activeIndex ? "tandem-find-active" : "tandem-find-match",
        }),
      );
    } catch {
      // Range invalidated by concurrent edit — skip
    }
  }
  return DecorationSet.create(doc, decos);
}

function findActiveIndex(matches: MatchRange[], cursor: number): number {
  if (matches.length === 0) return -1;
  for (let i = 0; i < matches.length; i++) {
    if (matches[i].from <= cursor && cursor <= matches[i].to) return i;
  }
  for (let i = 0; i < matches.length; i++) {
    if (matches[i].from > cursor) return i;
  }
  return 0;
}

function applyFindMeta(
  meta: FindReplaceMeta,
  prev: FindReplaceState,
  newState: EditorState,
): FindReplaceState {
  if (meta.type === "close") {
    return EMPTY_STATE;
  }

  if (meta.type === "find") {
    const opts = meta.opts;
    const matches = walkMatches(newState.doc, opts);
    const cursor = newState.selection.from;
    const activeIndex = findActiveIndex(matches, cursor);
    return {
      ...opts,
      matches,
      activeIndex,
      decoSet: buildDecoSet(newState.doc, matches, activeIndex),
    };
  }

  if (meta.type === "next") {
    const next = prev.matches.length === 0 ? -1 : (prev.activeIndex + 1) % prev.matches.length;
    return { ...prev, activeIndex: next, decoSet: buildDecoSet(newState.doc, prev.matches, next) };
  }

  if (meta.type === "prev") {
    const p =
      prev.matches.length === 0
        ? -1
        : (prev.activeIndex - 1 + prev.matches.length) % prev.matches.length;
    return { ...prev, activeIndex: p, decoSet: buildDecoSet(newState.doc, prev.matches, p) };
  }

  const _exhaustive: never = meta;
  return _exhaustive;
}

export const FindReplaceExtension = Extension.create({
  name: "tandemFindReplace",

  addProseMirrorPlugins() {
    return [
      new Plugin<FindReplaceState>({
        key: findReplaceKey,
        state: {
          init: () => EMPTY_STATE,
          apply(tr, prev, _old, newState) {
            const rawMeta = tr.getMeta(findReplaceKey) as FindReplaceMeta | undefined;
            if (rawMeta) return applyFindMeta(rawMeta, prev, newState);

            if (!prev.query) return prev;

            if (tr.docChanged) {
              const matches = walkMatches(newState.doc, prev);
              const cursor = newState.selection.from;
              const activeIndex = findActiveIndex(matches, cursor);
              return {
                ...prev,
                matches,
                activeIndex,
                decoSet: buildDecoSet(newState.doc, matches, activeIndex),
              };
            }

            // Selection-only change: update active index
            const cursor = newState.selection.from;
            const activeIndex = findActiveIndex(prev.matches, cursor);
            if (activeIndex === prev.activeIndex) return prev;
            return {
              ...prev,
              activeIndex,
              decoSet: buildDecoSet(newState.doc, prev.matches, activeIndex),
            };
          },
        },
        props: {
          decorations(state) {
            return findReplaceKey.getState(state)?.decoSet ?? DecorationSet.empty;
          },
        },
      }),
    ];
  },

  addCommands() {
    return {
      find:
        (opts: FindReplaceOptions) =>
        ({ dispatch, tr }) => {
          if (dispatch) dispatch(tr.setMeta(findReplaceKey, { type: "find", opts }));
          return true;
        },
      findNext:
        () =>
        ({ dispatch, tr }) => {
          if (dispatch) dispatch(tr.setMeta(findReplaceKey, { type: "next" }));
          return true;
        },
      findPrev:
        () =>
        ({ dispatch, tr }) => {
          if (dispatch) dispatch(tr.setMeta(findReplaceKey, { type: "prev" }));
          return true;
        },
      findClose:
        () =>
        ({ dispatch, tr }) => {
          if (dispatch) dispatch(tr.setMeta(findReplaceKey, { type: "close" }));
          return true;
        },
    };
  },

  addKeyboardShortcuts() {
    return {
      Escape: ({ editor }) => {
        const state = findReplaceKey.getState(editor.state);
        if (!state?.query) return false;
        editor.commands.findClose();
        return true;
      },
    };
  },
});

// ---------------------------------------------------------------------------
// Replace helpers — called from FindReplaceBar, not from the plugin
// ---------------------------------------------------------------------------

export function getFindState(editorState: EditorState): FindReplaceState | undefined {
  return findReplaceKey.getState(editorState);
}

export function replaceActive(
  view: { state: EditorState; dispatch: (tr: Transaction) => void },
  replaceText: string,
): boolean {
  const state = getFindState(view.state);
  if (!state || state.activeIndex < 0 || state.matches.length === 0) return false;
  const { from, to } = state.matches[state.activeIndex];
  const { tr } = view.state;
  // A hit whose replacement would break the front matter is stepped over: it would be undone.
  const replaces = replaceable(view.state.doc, [{ from, to }], replaceText).length > 0;
  if (replaces) tr.insertText(replaceText, from, to);
  const before = view.state.doc;
  view.dispatch(tr.setMeta(findReplaceKey, { type: "next" }));
  // A plugin can refuse the change (size-guard.ts, raw-join-guard.ts).
  return !replaces || view.state.doc !== before;
}

const REPLACEMENT_OVERHEAD_BYTES = 64;

/**
 * What replacing `matches` adds to the shared document. The text between two
 * matches in one block counts too: y-tiptap writes a changed block's text again
 * from its first difference to its last.
 */
function replacementBytes(
  state: EditorState,
  matches: FindReplaceState["matches"],
  text: string,
): number {
  const size = (s: string) => new TextEncoder().encode(s).byteLength;
  let bytes = matches.length * (size(text) + REPLACEMENT_OVERHEAD_BYTES);
  for (let i = 1; i < matches.length; i++) {
    const { doc } = state;
    const end = matches[i - 1].to;
    if (matches[i].from <= doc.resolve(end).end()) {
      bytes += size(doc.textBetween(end, matches[i].from));
    }
  }
  return bytes;
}

interface ReplaceAllResult {
  replaced: number;
  partial: boolean;
  /** A plugin refused the next batch; every retry would be refused too. */
  refused?: true;
  /** The document has no room for the rest. */
  tooLarge?: true;
}

/** What to tell the user when Replace all stopped early; null when it did not. */
export function whyPartial(result: ReplaceAllResult, total: number): string | null {
  if (!result.partial) return null;
  let rest = "re-run to continue";
  if (result.tooLarge) rest = "the document has no room for the rest";
  else if (result.refused)
    rest = "the next one can't be changed there, so replace the others one by one";
  return `Replaced ${result.replaced} of ${total}; ${rest}`;
}

export async function replaceAll(
  view: { state: EditorState; dispatch: (tr: Transaction) => void },
  replaceText: string,
  onProgress?: (replaced: number, total: number) => void,
): Promise<ReplaceAllResult> {
  const CHUNK = 100;
  const MAX_PASSES = 50;
  let replaced = 0;
  let partial = false;

  const found = getFindState(view.state)?.matches ?? [];
  const matches = replaceable(view.state.doc, found, replaceText).slice(0, CHUNK * MAX_PASSES);
  if (!hasRoomFor(view.state, replacementBytes(view.state, matches, replaceText))) {
    return { replaced, partial: true, tooLarge: true };
  }

  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const state = getFindState(view.state);
    if (!state?.query) break;
    const { doc } = view.state;
    const matches = replaceable(doc, state.matches, replaceText);
    if (matches.length === 0) break;

    const chunk = matches.slice(0, CHUNK);

    try {
      // Replace in reverse order so earlier positions aren't shifted by later ones
      let tr = view.state.tr;
      for (let i = chunk.length - 1; i >= 0; i--) {
        const { from, to } = chunk[i];
        tr = tr.insertText(replaceText, from, to);
      }
      const before = view.state.doc;
      view.dispatch(tr);
      if (view.state.doc === before) {
        // Refused by a plugin, as in `replaceActive`: every retry would be too.
        const why = refusedForSize(view.state, tr) ? { tooLarge: true as const } : {};
        return { replaced, partial: true, refused: true, ...why };
      }
      replaced += chunk.length;
      onProgress?.(replaced, replaced + (matches.length - chunk.length));
    } catch (err) {
      partial = true;
      console.warn("[find-replace] replaceAll chunk failed at pass", pass, err);
      break;
    }

    if (chunk.length < CHUNK) break;
    // Yield between chunks so the plugin can re-walk with fresh positions
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  return { replaced, partial };
}
