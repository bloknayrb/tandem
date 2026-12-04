import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

/**
 * The transient tint a reveal shows in place of a selection — see
 * `reveal-range.ts` for why reveals must not select.
 *
 * At most one flash exists; a new one replaces it. The plugin view owns the
 * single timer that clears it, so rapid next/prev stepping leaves no backlog of
 * timers, and destroy() releases it. Decoration-only: it writes no Y.Doc state
 * and takes no ydoc.
 *
 * Accepted limit: a remote Yjs update replaces the whole PM doc (y-tiptap), and
 * mapping through that drops the decoration, so a Claude edit landing mid-flash
 * ends it early.
 */

export const revealFlashPluginKey = new PluginKey<DecorationSet>("tandemRevealFlash");

export const REVEAL_FLASH_MS = 1500;
export const REVEAL_FLASH_CLASS = "tandem-reveal-flash";

type FlashMeta = { type: "add"; from: number; to: number } | { type: "clear"; id: number };

let nextFlashId = 0;

/** Add a flash over `[from, to)` to `tr`, in the same transaction as the reveal. */
export function setRevealFlash(tr: Transaction, from: number, to: number): Transaction {
  return from < to ? tr.setMeta(revealFlashPluginKey, { type: "add", from, to }) : tr;
}

function flashId(set: DecorationSet): number | undefined {
  return (set.find()[0]?.spec as { flashId?: number } | undefined)?.flashId;
}

export const RevealFlashExtension = Extension.create({
  name: "tandemRevealFlash",

  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: revealFlashPluginKey,
        state: {
          init: () => DecorationSet.empty,
          apply(tr, set) {
            const meta = tr.getMeta(revealFlashPluginKey) as FlashMeta | undefined;
            if (meta?.type === "add") {
              return DecorationSet.create(tr.doc, [
                Decoration.inline(
                  meta.from,
                  meta.to,
                  { class: REVEAL_FLASH_CLASS },
                  { flashId: ++nextFlashId },
                ),
              ]);
            }
            if (meta?.type === "clear" && flashId(set) === meta.id) return DecorationSet.empty;
            return set.map(tr.mapping, tr.doc);
          },
        },
        props: {
          decorations(state) {
            return revealFlashPluginKey.getState(state);
          },
        },
        view() {
          let timer: ReturnType<typeof setTimeout> | undefined;
          let armedFor: number | undefined;
          return {
            update(view) {
              const id = flashId(revealFlashPluginKey.getState(view.state)!);
              if (id === armedFor) return;
              clearTimeout(timer);
              armedFor = id;
              if (id === undefined) return;
              timer = setTimeout(() => {
                view.dispatch(view.state.tr.setMeta(revealFlashPluginKey, { type: "clear", id }));
              }, REVEAL_FLASH_MS);
            },
            destroy() {
              clearTimeout(timer);
            },
          };
        },
      }),
    ];
  },
});
