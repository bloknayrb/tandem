import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import {
  TYPING_DEBOUNCE,
  Y_MAP_ACTIVITY,
  Y_MAP_AWARENESS,
  Y_MAP_CLAUDE,
  Y_MAP_SELECTION,
  Y_MAP_USER_AWARENESS,
} from "../../../shared/constants";
import { withBrowser } from "../../../shared/origins";
import { toFlatOffset, toPmPos } from "../../../shared/positions/types";
import { selectionFingerprint } from "../../../shared/selection-fingerprint";
import type { ClaudeAwareness } from "../../../shared/types";
import {
  flatOffsetToPmPos,
  pmDocFlatText,
  pmPosToFlatOffset,
  pmSelectionToFlat,
} from "../../positions";
import { redrawPlugin } from "../read-selection-now";
import { afterYjsTransaction } from "./after-yjs-transaction";

/** Exported so a test can read the decoration set back; see #1669. */
export const awarenessPluginKey = new PluginKey("tandemAwareness");

/**
 * Build decorations for Claude's awareness state:
 * - Paragraph gutter highlight when focusParagraph is set
 * - Character-level cursor widget when focusOffset is set
 *
 * Falls back to paragraph-only gutter if cursor decoration fails.
 */
export function buildAwarenessDecorations(
  doc: PmNode,
  awareness: ClaudeAwareness | null,
): DecorationSet {
  if (!awareness) return DecorationSet.empty;

  const decorations: Decoration[] = [];
  const { focusParagraph, focusOffset, active } = awareness;

  // Paragraph gutter decoration
  if (focusParagraph !== null && focusParagraph >= 0) {
    let blockIndex = 0;
    doc.forEach((node, offset) => {
      if (blockIndex === focusParagraph) {
        decorations.push(
          // Class only, no `style`. The tint, rail and their 300ms cross-fade
          // now live on `.tandem-claude-focus` in `editor.css` — every value
          // here was static, and an inline `transition` is unreachable by the
          // reduced-motion guards that file already carries for this element's
          // `::before` (#1530).
          Decoration.node(offset, offset + node.nodeSize, {
            class: "tandem-claude-focus",
          }),
        );
      }
      blockIndex++;
    });
  }

  // Character-level cursor decoration
  if (focusOffset !== null && focusOffset >= 0) {
    try {
      const pmPos = flatOffsetToPmPos(doc, toFlatOffset(focusOffset));

      const idleClass = active === false ? " tandem-claude-cursor-idle" : "";
      decorations.push(
        Decoration.widget(pmPos, () => {
          const cursor = document.createElement("span");
          cursor.className = `tandem-claude-cursor${idleClass}`;
          cursor.setAttribute("aria-hidden", "true");

          const label = document.createElement("span");
          label.className = "tandem-claude-cursor-label";
          label.textContent = "AI";
          cursor.appendChild(label);

          return cursor;
        }),
      );
    } catch (err) {
      // Fallback: skip cursor decoration, paragraph gutter still renders
      console.warn("[awareness] cursor decoration failed, falling back to gutter-only:", err);
    }
  }

  if (decorations.length === 0) return DecorationSet.empty;
  return DecorationSet.create(doc, decorations);
}

/**
 * Tiptap extension that:
 * 1. Renders Claude's presence (focus paragraph highlight, gutter indicator, character cursor)
 * 2. Writes user's selection and activity to Y.Map('userAwareness') for the server to read
 */
export const AwarenessExtension = Extension.create<{
  ydoc: Y.Doc | null;
  /**
   * #2167: whether Claude's focus marker may be drawn — the editor passes the
   * attribution rule (`attributed-activity.ts`), so only the document's holder
   * shows. Read live on every rebuild; the editor dispatches the plugin's meta
   * when the answer can change.
   */
  shows: (claude: ClaudeAwareness) => boolean;
}>({
  name: "tandemAwareness",

  addOptions() {
    return { ydoc: null, shows: () => true };
  },

  addProseMirrorPlugins() {
    const ydoc = this.options.ydoc;
    if (!ydoc) return [];
    const shows = this.options.shows;

    const awarenessMap = ydoc.getMap(Y_MAP_AWARENESS);
    const userAwareness = ydoc.getMap(Y_MAP_USER_AWARENESS);

    return [
      // Plugin 1: Claude presence rendering
      new Plugin({
        key: awarenessPluginKey,

        state: {
          init(_, state) {
            const claude = awarenessMap.get(Y_MAP_CLAUDE) as ClaudeAwareness | undefined;
            return buildAwarenessDecorations(state.doc, claude && shows(claude) ? claude : null);
          },
          apply(tr, decorationSet, _oldState, newState) {
            if (tr.getMeta(awarenessPluginKey)) {
              const claude = awarenessMap.get(Y_MAP_CLAUDE) as ClaudeAwareness | undefined;
              return buildAwarenessDecorations(
                newState.doc,
                claude && shows(claude) ? claude : null,
              );
            }
            // #1669, the third plugin with this defect and the one where it is
            // most self-defeating: this decoration exists to show where Claude
            // is WHILE Claude writes, and a remote sync replaces the doc, so
            // every write Claude makes erased the marker pointing at it. The
            // mechanism is in docs/gotchas.md, "A remote sync REPLACES the doc".
            //
            // No perf gate is needed the way `annotation.ts` needs one: the
            // awareness map holds a single entry, and `buildAwarenessDecorations`
            // returns the empty set immediately when it is absent — which is the
            // common case, since it is only populated while Claude is active.
            if (tr.getMeta(ySyncPluginKey)) {
              const claude = awarenessMap.get(Y_MAP_CLAUDE) as ClaudeAwareness | undefined;
              return buildAwarenessDecorations(
                newState.doc,
                claude && shows(claude) ? claude : null,
              );
            }
            if (tr.docChanged) {
              return decorationSet.map(tr.mapping, tr.doc);
            }
            return decorationSet;
          },
        },

        props: {
          decorations(state) {
            return awarenessPluginKey.getState(state);
          },
        },

        view(editorView) {
          const changed = afterYjsTransaction(ydoc, () => {
            redrawPlugin(editorView, awarenessPluginKey, true);
          });
          awarenessMap.observe(changed.request);

          return {
            destroy() {
              changed.cancel();
              awarenessMap.unobserve(changed.request);
            },
          };
        },
      }),

      // Plugin 2: User awareness broadcast (selection + typing activity)
      new Plugin({
        key: new PluginKey("tandemUserAwareness"),

        view() {
          let typingTimeout: ReturnType<typeof setTimeout> | null = null;
          let activityWriteTimeout: ReturnType<typeof setTimeout> | null = null;
          let selectionDebounceTimeout: ReturnType<typeof setTimeout> | null = null;
          let remoteCursorTimeout: ReturnType<typeof setTimeout> | null = null;
          let pendingActivity = false;
          // #1991: the time the USER last made the non-empty selection, carried
          // across the remote remaps that shift it.
          let lastSelectionStamp: number | null = null;
          // #1776: `cursor` is published to MCP clients, which hold no ProseMirror
          // document — so it must leave here in the SAME flat coordinate system as
          // `Y_MAP_SELECTION` below and as annotation ranges. A raw
          // `state.selection.from` is a PM position and disagrees with the sibling
          // key in the same payload. The caret is captured with the doc it came
          // from and converted at write time: `pmPosToFlatOffset` walks the doc, so
          // converting per keystroke would undo the debounce this state exists for.
          let lastCursor: { doc: PmNode; pos: number } | null = null;
          return {
            update(view, prevState) {
              const { state } = view;

              // #1918: a plugin VIEW has no transaction, so remoteness is read
              // off the ySync plugin state rather than `tr.getMeta` the way
              // plugin 1 does at the top of this file. y-tiptap recomputes both
              // flags on every transaction, so neither is sticky.
              // `isUndoRedoOperation` is set only when the Y transaction origin
              // is THIS tab's `Y.UndoManager` — a user action that must keep
              // counting as activity. Another tab's undo arrives as an ordinary
              // provider update and is remote.
              const ySync = ySyncPluginKey.getState(state) as
                | { isChangeOrigin?: boolean; isUndoRedoOperation?: boolean }
                | undefined;
              const isRemoteChange =
                ySync?.isChangeOrigin === true && ySync.isUndoRedoOperation !== true;
              // The selection stamp asks a narrower question than activity
              // does: "did the USER just make this selection?". This tab's own
              // undo IS the user editing — so it counts as activity — but it
              // still only shifts a selection the user made earlier, via
              // `restoreRelativeSelection`, exactly like a remote edit. So the
              // stamp treats every Y-driven transaction as a shift; carving
              // undo out here would re-stamp a lingering selection, which is
              // #1991's own defect on the undo path.
              const selectionShiftedByDocChange = ySync?.isChangeOrigin === true;

              // Broadcast selection changes (convert PM positions to flat text offsets)
              // Only when selection actually moved, not on every transaction
              if (!state.selection.eq(prevState.selection)) {
                const flat = pmSelectionToFlat(state.doc, {
                  from: toPmPos(state.selection.from),
                  to: toPmPos(state.selection.to),
                });

                if (state.selection.from === state.selection.to) {
                  // Cursor click (deselect) — write immediately and cancel any pending selection
                  if (selectionDebounceTimeout) {
                    clearTimeout(selectionDebounceTimeout);
                    selectionDebounceTimeout = null;
                  }
                  withBrowser(ydoc, () =>
                    userAwareness.set(Y_MAP_SELECTION, {
                      ...flat,
                      timestamp: Date.now(),
                    }),
                  );
                } else {
                  // Real text selection — debounce to reduce Y.Map churn during drag
                  const selectedText = state.doc.textBetween(
                    state.selection.from,
                    state.selection.to,
                    "\n",
                  );
                  const truncated =
                    selectedText.length > 200 ? selectedText.slice(0, 197) + "..." : selectedText;

                  // #1991: a remote change rebuilds the document and
                  // `restoreRelativeSelection` moves a lingering selection, so
                  // `eq` fails and this arm runs for a selection the user did
                  // not make. The shifted offsets and the re-read text are real
                  // and are still written; only the time is carried over.
                  // Gated on doc-driven-ness alone — an edit INSIDE the span
                  // is no more a user selection than one above it.
                  //
                  // Assigned here rather than in the debounce callback: a later
                  // update() clears the pending timer, so a stamp set only at
                  // fire time would let a fresh local selection be published
                  // carrying the previous one's time — this defect inverted.
                  const stampedAt = selectionShiftedByDocChange
                    ? (lastSelectionStamp ?? Date.now())
                    : Date.now();
                  lastSelectionStamp = stampedAt;

                  if (selectionDebounceTimeout) clearTimeout(selectionDebounceTimeout);
                  selectionDebounceTimeout = setTimeout(() => {
                    selectionDebounceTimeout = null;
                    // #1997: a fingerprint of the span in the SERVER's flat
                    // projection, so the inbox can tell when the text at these
                    // offsets is no longer what the user selected (an edit to a
                    // document no editor is showing re-records nothing).
                    // `pmDocFlatText`, never `selectedText` above: `textBetween`
                    // omits heading prefixes (#1631). Computed here rather than
                    // per update() so a drag does not walk the doc every frame;
                    // `state` and `flat` are the same captured snapshot.
                    const textFingerprint = selectionFingerprint(
                      pmDocFlatText(state.doc).slice(flat.from, flat.to),
                    );
                    withBrowser(ydoc, () =>
                      userAwareness.set(Y_MAP_SELECTION, {
                        ...flat,
                        selectedText: truncated,
                        timestamp: stampedAt,
                        textFingerprint,
                      }),
                    );
                  }, 150);
                }
              }

              // Broadcast typing activity — debounce the Y.Map write to avoid
              // network sync on every keystroke. Batch rapid edits into one write.
              if (state.doc !== prevState.doc) {
                // Refreshed on EVERY doc change, remote included (#1918): a
                // remote edit landing inside a window the user's own keystroke
                // armed must still move this, or the pending write publishes a
                // flat offset computed against the pre-remote document.
                // Refreshing a local variable is neither a write nor a timer.
                lastCursor = { doc: state.doc, pos: state.selection.from };
              }

              // #1918: only a LOCAL doc change is the user's activity — a
              // remote one must not publish `isTyping: true` for them.
              if (state.doc !== prevState.doc && !isRemoteChange) {
                pendingActivity = true;

                // Debounce the "typing" write (200ms to batch rapid keystrokes)
                if (!activityWriteTimeout) {
                  activityWriteTimeout = setTimeout(() => {
                    activityWriteTimeout = null;
                    if (pendingActivity && lastCursor) {
                      // Flat, per the note on `lastCursor`; converted outside the
                      // Y.Doc transaction (Critical Rule 2).
                      const cursor = pmPosToFlatOffset(lastCursor.doc, toPmPos(lastCursor.pos));
                      withBrowser(ydoc, () =>
                        userAwareness.set(Y_MAP_ACTIVITY, {
                          isTyping: true,
                          cursor,
                          lastEdit: Date.now(),
                        }),
                      );
                    }
                  }, 200);
                }

                // Clear typing flag after longer debounce
                if (typingTimeout) clearTimeout(typingTimeout);
                typingTimeout = setTimeout(() => {
                  pendingActivity = false;
                  // Reads the live state, not `lastCursor` — this fires
                  // TYPING_DEBOUNCE after the last change. Converted BEFORE the
                  // transaction callback so both halves read one `view.state`, and
                  // so the doc walk stays outside the Y.Doc transaction (Rule 2).
                  const { doc, selection } = view.state;
                  const cursor = pmPosToFlatOffset(doc, toPmPos(selection.from));
                  withBrowser(ydoc, () =>
                    userAwareness.set(Y_MAP_ACTIVITY, {
                      isTyping: false,
                      cursor,
                      lastEdit: Date.now(),
                    }),
                  );
                }, TYPING_DEBOUNCE);
              }

              // A remote edit publishes no activity (#1918) — but it DOES move
              // the caret, and it moves the coordinate system the last
              // published `cursor` was expressed in, so leaving that number
              // alone points Claude at different text after its own
              // `tandem_edit`. Refresh the offset in place: the record's
              // `isTyping` and `lastEdit` are carried over verbatim, so no
              // remote edit can mint activity or make the user look active.
              // An ABSENT record stays absent — minting one here is exactly
              // what #1918 forbids.
              if (state.doc !== prevState.doc && isRemoteChange && !remoteCursorTimeout) {
                remoteCursorTimeout = setTimeout(() => {
                  remoteCursorTimeout = null;
                  const prev = userAwareness.get(Y_MAP_ACTIVITY) as
                    | { isTyping: boolean; cursor: number; lastEdit: number }
                    | undefined;
                  if (!prev) return;
                  // Live state, like the typing-clear write, and converted
                  // outside the transaction (Critical Rule 2).
                  const { doc, selection } = view.state;
                  const cursor = pmPosToFlatOffset(doc, toPmPos(selection.from));
                  if (cursor === prev.cursor) return;
                  withBrowser(ydoc, () => userAwareness.set(Y_MAP_ACTIVITY, { ...prev, cursor }));
                }, 200);
              }
            },
            destroy() {
              if (typingTimeout) clearTimeout(typingTimeout);
              if (activityWriteTimeout) clearTimeout(activityWriteTimeout);
              if (selectionDebounceTimeout) clearTimeout(selectionDebounceTimeout);
              if (remoteCursorTimeout) clearTimeout(remoteCursorTimeout);
            },
          };
        },
      }),
    ];
  },
});
