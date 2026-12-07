import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

/**
 * The transient tint a reveal shows in place of a selection — see
 * `reveal-range.ts` for why reveals must not select.
 *
 * At most one flash exists; a new one replaces it. It holds for
 * REVEAL_FLASH_HOLD_MS, then the plugin swaps in the fading class (a CSS
 * transition to transparent), then clears it at REVEAL_FLASH_MS. The phase lives
 * in plugin state, not in a CSS animation, because ProseMirror redraws a
 * decorated span when its paragraph changes and a redrawn span restarts its
 * animation: the tint would jump back to full strength mid-fade. A redrawn
 * fading span just starts transparent.
 *
 * The plugin view owns the one pair of timers, so rapid next/prev stepping
 * leaves no backlog, and destroy() releases them. It arms on creation too:
 * ProseMirror rebuilds plugin views without calling update() when the plugin
 * set changes. Decoration-only: it writes no Y.Doc state and takes no ydoc.
 *
 * Accepted limit: a remote Yjs update replaces the whole PM doc (y-tiptap), and
 * mapping through that drops the decoration, so a Claude edit landing mid-flash
 * ends it early.
 */

export const revealFlashPluginKey = new PluginKey<DecorationSet>("tandemRevealFlash");

export const REVEAL_FLASH_HOLD_MS = 600;
export const REVEAL_FLASH_MS = 1500;
export const REVEAL_FLASH_CLASS = "tandem-reveal-flash";
export const REVEAL_FLASH_FADING_CLASS = "tandem-reveal-flash-fading";

type FlashMeta =
  | { type: "add"; from: number; to: number }
  | { type: "fade"; id: number }
  | { type: "clear"; id: number };

let nextFlashId = 0;

/** Add a flash over `[from, to)` to `tr`, in the same transaction as the reveal. */
export function setRevealFlash(tr: Transaction, from: number, to: number): Transaction {
  return from < to ? tr.setMeta(revealFlashPluginKey, { type: "add", from, to }) : tr;
}

function flashDeco(from: number, to: number, id: number, fading: boolean): Decoration {
  const cls = fading ? `${REVEAL_FLASH_CLASS} ${REVEAL_FLASH_FADING_CLASS}` : REVEAL_FLASH_CLASS;
  // `nodeName` gives the tint its own wrapper span. Without it ProseMirror merges
  // it onto the annotation decoration's span over the same text, where a
  // highlight's or suggestion's inline `background` hides it, and the fading
  // rule overrides the active-annotation tint until the flash clears.
  return Decoration.inline(from, to, { nodeName: "span", class: cls }, { flashId: id });
}

function flashId(set: DecorationSet): number | undefined {
  return (set.find()[0]?.spec as { flashId?: number } | undefined)?.flashId;
}

function flashTimers() {
  let hold: ReturnType<typeof setTimeout> | undefined;
  let clear: ReturnType<typeof setTimeout> | undefined;
  let armedFor: number | undefined;
  const send = (view: EditorView, meta: FlashMeta) =>
    view.dispatch(view.state.tr.setMeta(revealFlashPluginKey, meta));
  const cancel = () => {
    clearTimeout(hold);
    clearTimeout(clear);
  };
  const arm = (view: EditorView) => {
    const id = flashId(revealFlashPluginKey.getState(view.state)!);
    if (id === armedFor) return;
    cancel();
    armedFor = id;
    if (id === undefined) return;
    hold = setTimeout(() => send(view, { type: "fade", id }), REVEAL_FLASH_HOLD_MS);
    clear = setTimeout(() => send(view, { type: "clear", id }), REVEAL_FLASH_MS);
  };
  return { arm, cancel };
}

export const RevealFlashExtension = Extension.create({
  name: "tandemRevealFlash",
  // Lowest priority, so this plugin's decorations come after every other
  // extension's. ProseMirror merges a nameless inline decoration onto the most
  // recent wrapper level, so if the flash's own span (`nodeName` below) came
  // first, the annotation decoration's class and style would land on it. No
  // editor extension sets a priority today; one below 1 would reopen this,
  // which the "OWN span" test in tests/client/reveal-range.test.ts catches for
  // the annotation plugin.
  priority: 1,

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
                flashDeco(meta.from, meta.to, ++nextFlashId, false),
              ]);
            }
            const next = set.map(tr.mapping, tr.doc);
            if (!meta || flashId(next) !== meta.id) return next;
            if (meta.type === "clear") return DecorationSet.empty;
            const [d] = next.find();
            return DecorationSet.create(tr.doc, [flashDeco(d.from, d.to, meta.id, true)]);
          },
        },
        props: {
          decorations(state) {
            return revealFlashPluginKey.getState(state);
          },
        },
        view(view) {
          const timers = flashTimers();
          timers.arm(view);
          return { update: timers.arm, destroy: timers.cancel };
        },
      }),
    ];
  },
});
