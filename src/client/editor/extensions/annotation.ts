import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import {
  DECORATION_VISIBILITY_KEY,
  HIGHLIGHT_COLOR_VARS,
  normalizeHighlightColor,
  Y_MAP_ANNOTATIONS,
} from "../../../shared/constants";
import type { PmRangeResult } from "../../../shared/positions/index";
import { atMapKey, sanitizeAnnotation } from "../../../shared/sanitize";
import { snapshotContradicts } from "../../../shared/snapshot";
import type { Annotation } from "../../../shared/types";
import {
  annotationToPmRange,
  flatTextForPmRange,
  pmAnchorLookup,
  pmDocFlatText,
  wholeCharacters,
} from "../../positions";
import { agentColor } from "../../utils/agent-color";
import { agentBylineLabel, CLAUDE_AGENT_LABEL } from "../../utils/agentLabel";
import { redrawPlugin } from "../read-selection-now";

export const annotationPluginKey = new PluginKey("tandemAnnotations");

/** Effective per-annotation-type decoration visibility (master mute folded in). */
export interface DecorationVisibility {
  comment: boolean;
  highlight: boolean;
  note: boolean;
}

/** Dispatched by App.svelte when any per-type decoration flag flips (#596 → 1.13). */
export interface AnnotationToggleMeta {
  type: "toggle-decorations";
  visible: DecorationVisibility;
}

/**
 * Dispatched by `Editor.svelte` when the focused annotation changes (#1963).
 *
 * The active-annotation tint used to be a `classList.add` onto the decoration
 * span, which cannot hold: `.tandem-annotation-active` is not part of the
 * decoration, so ProseMirror's own DOMObserver sees an attribute it did not
 * write, marks the node dirty and re-renders the span from the DecorationSet —
 * measured at ~1ms after the write, which is why the class was gone again
 * before the next frame and why gating a re-apply on transaction metadata
 * could not fix it (nothing dispatches a transaction for a DOM repair). Making
 * the class part of the decoration is what makes it survive: every redraw
 * rebuilds it from here.
 */
export interface AnnotationActiveMeta {
  type: "set-active";
  id: string | null;
}

/** Everything `annotationPluginKey` carries. `true` is the bare rebuild signal. */
export type AnnotationMeta = AnnotationToggleMeta | AnnotationActiveMeta | true;

const ALL_VISIBLE: DecorationVisibility = { comment: true, highlight: true, note: true };

/**
 * Parse the mirrored visibility blob; malformed/absent → all visible.
 *
 * Read at plugin construction. Correct cold-load behavior (no flash of marks
 * for a user who has decorations muted/off) depends on the settings hook's
 * `mirrorDecorationKeys` having seeded this key first — `createTandemSettings()`
 * runs in App.svelte's top-level script, strictly before the editor (and thus
 * this plugin) is constructed. See `useTandemSettings.svelte.ts`.
 */
export function parseStoredVisibility(): DecorationVisibility {
  try {
    const stored = localStorage.getItem(DECORATION_VISIBILITY_KEY);
    if (!stored) return { ...ALL_VISIBLE };
    const parsed = JSON.parse(stored) as Partial<DecorationVisibility>;
    return {
      comment: parsed.comment !== false,
      highlight: parsed.highlight !== false,
      note: parsed.note !== false,
    };
  } catch (err) {
    console.warn("[annotation] localStorage unavailable", err);
    return { ...ALL_VISIBLE };
  }
}

/**
 * Label for Claude-side work in the agent-comment aria-label (#438). The same
 * rule as `createAgentLabel`, for code outside the Svelte tree (ADR-039
 * amendment 2026-11-17 (agent labels)): always "Claude", whatever the Models
 * store holds.
 * A record a local model wrote names itself instead (`agentBylineLabel`).
 */
function readAgentFamilyLabel(): string {
  return CLAUDE_AGENT_LABEL;
}

/**
 * Map a RAW annotation type to its rendered decoration bucket, mirroring
 * `sanitizeAnnotation`'s type normalization (highlight→highlight, note/flag→note,
 * everything else — comment/suggestion/question/unknown — →comment). Used by the
 * cheap visible-annotations walk, which reads raw Y.Map values (no sanitize, to
 * avoid O(n) allocation on every observer fire). Exported so a test can pin it
 * against `sanitizeAnnotation` — if sanitize's bucketing ever changes, this must
 * change in lockstep or the visibility gate silently disagrees with the build.
 */
export function renderedDecorationType(rawType: unknown): keyof DecorationVisibility {
  if (rawType === "highlight") return "highlight";
  if (rawType === "note" || rawType === "flag") return "note";
  return "comment";
}

/**
 * Can a mark be drawn at a resolved range? Not at an empty or impossible one, nor
 * where a stored offset has other text on it than the record's own: that is only
 * where its words once were, and the card still shows them. A live anchor follows
 * its text through edits, so its text is not compared. A margin line follows the
 * same rule, so there is one exactly where there is a mark to lead to.
 */
export function drawableRanges(doc: PmNode): (ann: Annotation, at: PmRangeResult) => boolean {
  let flat: string | undefined;
  return (ann, { from, to, method }) => {
    if (from >= to || from < 0 || to > doc.content.size) return false;
    if (method === "rel" || ann.textSnapshot === undefined) return true;
    // `snapshotContradicts` says the same, with a console warning: here one per keystroke.
    if (typeof ann.textSnapshot !== "string") return false;
    flat ??= pmDocFlatText(doc);
    return !snapshotContradicts(ann, flatTextForPmRange(doc, from, to, flat));
  };
}

/**
 * Build a DecorationSet from all pending annotations in the Y.Map.
 */
function buildDecorations(
  doc: PmNode,
  annotationsMap: Y.Map<unknown>,
  ydoc: Y.Doc | null,
  visible: DecorationVisibility,
  agentLabel: string,
  activeId: string | null,
): DecorationSet {
  const decorations: Decoration[] = [];
  // One lookup for the whole build: `doc` and `ydoc` do not change inside it.
  const lookup = ydoc ? pmAnchorLookup(ydoc, doc) : undefined;
  const isDrawable = drawableRanges(doc);
  const whole = wholeCharacters(doc);

  annotationsMap.forEach((value, key) => {
    if (key === "") return;
    // The decoration's id is the MAP KEY, the id every click action posts.
    const ann = atMapKey(
      key,
      sanitizeAnnotation(value as Annotation, (event) => {
        // Browser DevTools breadcrumb — only forensic trail client-side.
        console.warn("[sanitize]", event);
      }),
    );
    if (ann.status !== "pending") return;
    // Per-type display filter (1.13). Display-only — notes filtered here are
    // still present in the Y.Map and never read by Claude server-side (ADR-027).
    if (!visible[ann.type]) return;
    if (!ann.range && !ann.relRange) return;

    const resolved = annotationToPmRange(ann, doc, ydoc, lookup);
    if (!resolved) return;

    if (ann.relRange && resolved.method === "flat") {
      console.warn(
        "[annotation] relRange-equipped annotation %s fell back to flat offsets",
        ann.id,
      );
    }

    const { from, to } = whole(resolved);

    if (!isDrawable(ann, resolved)) return;

    let attrs: Record<string, string> = {};

    switch (ann.type) {
      case "highlight": {
        const color = normalizeHighlightColor(ann.color);
        const bg = HIGHLIGHT_COLOR_VARS[color];
        attrs = {
          class: `tandem-highlight tandem-highlight--${color}`,
          style: `background: ${bg}; border-radius: var(--tandem-r-1); padding: 1px 0;`,
          "data-annotation-id": ann.id,
          "data-annotation-type": ann.type,
          "data-annotation-author": ann.author,
          "aria-label": `Highlight annotation (${color})`,
        };
        break;
      }
      case "comment":
        if (ann.suggestedText !== undefined) {
          // Comment with replacement → wavy purple underline (suggestion visual)
          attrs = {
            class: "tandem-suggestion",
            style:
              "background: var(--tandem-suggestion-bg); text-decoration: underline wavy var(--tandem-suggestion); text-underline-offset: 3px;",
            "data-annotation-id": ann.id,
            "data-annotation-type": ann.type,
            "data-annotation-author": ann.author,
            "aria-label": "Replacement annotation",
          };
        } else if (ann.author === "claude") {
          // Claude comment → solid underline (distinguishable from user's dashed)
          attrs = {
            class: "tandem-comment tandem-comment--claude",
            // #1123 M4: per-agent underline color. `agentColor` returns the
            // exact `var(--tandem-author-claude)` token when no agentIdentity is
            // present, so Claude's own comments render as they always did.
            style: `border-bottom: 2px solid ${agentColor(ann.agentIdentity)}; padding-bottom: 1px;`,
            "data-annotation-id": ann.id,
            "data-annotation-type": ann.type,
            "data-annotation-author": ann.author,
            // #1123: a record the local model wrote names it (its stamped
            // `agentIdentity`, which survives sanitize via the allowlist; an
            // identity without a usable name reads "Local model", AL-7); every other agent
            // comment takes `readAgentFamilyLabel()`'s label.
            "aria-label": `${agentBylineLabel(ann.agentIdentity, agentLabel, ann.clientAttribution)} comment annotation`,
          };
        } else {
          // User/import comment → dashed blue underline
          attrs = {
            class: "tandem-comment",
            style: "border-bottom: 2px dashed var(--tandem-author-user); padding-bottom: 1px;",
            "data-annotation-id": ann.id,
            "data-annotation-type": ann.type,
            "data-annotation-author": ann.author,
            "aria-label": "Comment annotation",
          };
        }
        break;
      case "note":
        attrs = {
          class: "tandem-note",
          style: "border-bottom: 2px dotted var(--tandem-fg-muted); padding-bottom: 1px;",
          "data-annotation-id": ann.id,
          "data-annotation-type": ann.type,
          "data-annotation-author": ann.author,
          "aria-label": "Note annotation",
        };
        break;
      default: {
        const _exhaustive: never = ann;
        void _exhaustive;
        console.warn("[annotation] Unhandled annotation type in buildDecorations, skipping");
        return;
      }
    }

    // The focused annotation's tint and pulse (#798 A6a, #1963). Appended to
    // whatever the type branch above chose rather than replacing it, so the
    // underline/highlight that identifies the annotation stays visible under
    // the tint. The CSS rule is `[data-annotation-id].tandem-annotation-active`,
    // so it only ever paints on a span that already carries an id.
    const active = activeId !== null && ann.id === activeId;
    if (active) {
      attrs.class = `${attrs.class} tandem-annotation-active`;
    }

    try {
      decorations.push(Decoration.inline(from, to, attrs, { active }));
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
      console.debug("[annotation] RangeError for %s (from=%d, to=%d), skipping", ann.id, from, to);
    }
  });

  return DecorationSet.create(doc, decorations);
}

/**
 * Tiptap extension that renders annotations stored in Y.Map('annotations')
 * as ProseMirror inline decorations in the editor.
 */
export const AnnotationExtension = Extension.create<{ ydoc: Y.Doc | null }>({
  name: "tandemAnnotations",

  addOptions() {
    return { ydoc: null };
  },

  addProseMirrorPlugins() {
    const ydoc = this.options.ydoc;
    if (!ydoc) return [];

    const annotationsMap = ydoc.getMap(Y_MAP_ANNOTATIONS);

    // Read initial per-type visibility from localStorage so the plugin stays
    // decoupled from the Svelte store.
    let visible = parseStoredVisibility();

    // #438: agent family label for the agent-comment aria-label, read the same
    // decoupled way. Refreshed on each rebuild (init / toggle / recovery).
    let agentFamily = readAgentFamilyLabel();

    /**
     * Does the map hold at least one pending annotation of a currently-visible
     * type? Drives both the cheap short-circuit and the docChanged recovery
     * guard. Recomputed only on visibility changes (toggle meta) and map
     * changes (observer) — NOT per keystroke — so the O(n) walk stays rare.
     * Using "visible" (not merely "present") is load-bearing: a doc of only
     * hidden-type annotations must NOT keep retrying the recovery rebuild,
     * which would re-run buildDecorations on every keystroke (the #610 perf
     * fix relies on the guard latching once a non-empty rebuild lands).
     *
     * Reads RAW Y.Map values via `renderedDecorationType` (no sanitize — that
     * would allocate O(n) on every observer fire). Iterates with an early
     * `break` so it stops at the first match instead of walking the whole map.
     */
    function computeHasVisibleAnnotations(): boolean {
      for (const value of annotationsMap.values()) {
        const ann = value as { status?: string; type?: unknown } | undefined;
        if (ann && ann.status === "pending" && visible[renderedDecorationType(ann.type)]) {
          return true;
        }
      }
      return false;
    }

    let hasVisibleAnnotations = computeHasVisibleAnnotations();
    let recoveryAttempted = false;
    // The focused annotation (#1963). Held here rather than in the decoration
    // set so every rebuild below — toggle, remote-sync, recovery — re-derives
    // the tint instead of losing it.
    let activeId: string | null = null;

    return [
      new Plugin({
        key: annotationPluginKey,

        state: {
          init(_, state) {
            return hasVisibleAnnotations
              ? buildDecorations(state.doc, annotationsMap, ydoc, visible, agentFamily, activeId)
              : DecorationSet.empty;
          },
          apply(tr, decorationSet, _oldState, newState) {
            const meta = tr.getMeta(annotationPluginKey) as AnnotationMeta | undefined;
            if (meta && typeof meta === "object" && meta.type === "set-active") {
              // Idempotent on an unchanged id, and that is behaviour rather
              // than thrift: a rebuild re-creates the span, which RESTARTS the
              // pulse keyframe, so re-clicking the already-focused card would
              // flash it again. #798 A6a is explicit that the pulse is a
              // "this is the spot" cue on becoming active, not a click ack.
              // (The effect in `Editor.svelte` also only fires on a change, so
              // this is the second of two guards, not the only one — but the
              // plugin is where the DOM consequence lives.)
              if (meta.id === activeId) return decorationSet;
              // Otherwise rebuild rather than map: the tint lives in the
              // decoration's own attrs, so re-deriving the set is the only way
              // to move it. A click-rate event, not a keystroke one, so the
              // #610 walk budget is unaffected.
              activeId = meta.id;
            }
            if (meta && typeof meta === "object" && meta.type === "toggle-decorations") {
              // A type toggle changes visibility without changing the map, so
              // recompute the visible-annotations quantity here too, and re-arm
              // recovery (a toggle that newly reveals a type whose annotations
              // failed to resolve should be allowed one rebuild attempt).
              visible = meta.visible;
              hasVisibleAnnotations = computeHasVisibleAnnotations();
              recoveryAttempted = false;
            }
            if (meta) {
              // Refresh the agent label on rebuild so a model change is reflected.
              agentFamily = readAgentFamilyLabel();
              return hasVisibleAnnotations
                ? buildDecorations(
                    newState.doc,
                    annotationsMap,
                    ydoc,
                    visible,
                    agentFamily,
                    activeId,
                  )
                : DecorationSet.empty;
            }
            if (!hasVisibleAnnotations) return DecorationSet.empty;
            // #1669 — a remote sync replaces the doc and every inline decoration
            // maps to nothing. Why that is, why the identity-keyed recovery gate
            // below cannot catch it, and which transactions carry this meta:
            // docs/gotchas.md, "A remote sync REPLACES the doc". Kept in one
            // place because `authorship.ts` needs the same facts and two copies
            // have already drifted once.
            //
            // What is specific to THIS plugin:
            //
            // The #610 perf gate is the `hasVisibleAnnotations` return directly
            // above, not a conjunct here — a document with nothing to draw pays
            // no walk on a remote transaction. It bounds the zero case only, NOT
            // the annotation count, so what the rebuild costs is a measurement
            // rather than an argument. Measured on a 200-paragraph document,
            // ms per remote transaction, master's `.map()` versus this rebuild:
            // 0 annotations 0.75 -> 0.82, 50 annotations 1.03 -> 1.20, 150
            // annotations 1.85 -> 4.55. Under a frame at the top of that range,
            // and remote transactions arrive at a peer's typing rate, so it is
            // affordable — but the reason is the measurement, NOT the earlier
            // draft's claim that `_typeChanged` "is already re-serializing the
            // whole fragment on the same transaction". That claim is FALSE:
            // `createNodeIfNotExists` returns the CACHED ProseMirror node for
            // every top-level child whose Y type was not in
            // `transaction.changed`, so the baseline is the changed subtree plus
            // the whole-document ReplaceStep, and the rebuild is genuinely
            // additional work. `tests/client/decoration-rebuild-cost.bench.test.ts`
            // re-derives the table; run it before assuming the numbers still hold.
            //
            // Deferring the rebuild through the plugin's own rAF coalescer was
            // considered and rejected: it would leave the marks unpainted for a
            // frame on EVERY remote keystroke, trading a 2.7ms cost for a visible
            // flicker.
            //
            // Nothing expensive belongs inside the branch either: a
            // `readAgentFamilyLabel()` call was here and was removed, because it
            // reaches `loadSettings()` — a synchronous `localStorage` read, a
            // `JSON.parse` and the whole migration chain — per remote keystroke,
            // to recover a label that only changes when the user picks a
            // different model. The cached `agentFamily` is refreshed by the meta
            // branch, the toggle branch and the Y.Map observer, which are the
            // moments it can actually change.
            //
            // `tandem_edit` never touches the annotations map, so the Y.Map
            // observer does not re-arm recovery either — which is why, before
            // this branch, the user had to type twice to get their own
            // highlights back.
            //
            // One honest limit on what the rebuild buys: for an annotation with
            // no live `relRange`, `annotationToPmRange` falls back to the stored
            // FLAT offsets, so a write earlier in the document leaves the mark on
            // the wrong text until the server refreshes the range. That is still
            // strictly better than dropping it, which is what mapping did.
            if (tr.getMeta(ySyncPluginKey)) {
              const rebuilt = buildDecorations(
                newState.doc,
                annotationsMap,
                ydoc,
                visible,
                agentFamily,
                activeId,
              );
              // Latch on SUCCESS only, matching the recovery branch below.
              // Two things clear the flag, not one: the Y.Map observer and the
              // `toggle-decorations` meta branch above (a toggle that newly
              // reveals a type gets one rebuild attempt). Clearing it HERE
              // instead would unlatch after a PARTIAL rebuild — non-empty
              // because one annotation resolved while others stay permanently
              // unresolvable — and reopen the #610 per-keystroke storm.
              //
              // Setting it here is close to inert, and that is worth knowing
              // rather than trusting: the recovery gate below also requires
              // `decorationSet === DecorationSet.empty`, and a set this branch
              // just built cannot map back to that singleton in one step. The
              // line is here for the counterfactual, not because a path to
              // reading it has been demonstrated.
              if (rebuilt !== DecorationSet.empty) recoveryAttempted = true;
              return rebuilt;
            }
            if (tr.docChanged) {
              // Y.Map observer can fire before y-prosemirror populates the doc,
              // leaving decorationSet empty despite visible annotations in the
              // map. Gate retries so degraded state (all visible annotations
              // fail range validation) doesn't rebuild O(n) on every keystroke.
              if (
                !recoveryAttempted &&
                decorationSet === DecorationSet.empty &&
                hasVisibleAnnotations
              ) {
                const rebuilt = buildDecorations(
                  newState.doc,
                  annotationsMap,
                  ydoc,
                  visible,
                  agentFamily,
                  activeId,
                );
                if (rebuilt !== DecorationSet.empty) recoveryAttempted = true;
                return rebuilt;
              }
              return decorationSet.map(tr.mapping, tr.doc);
            }
            return decorationSet;
          },
        },

        props: {
          decorations(state) {
            return annotationPluginKey.getState(state);
          },
        },

        view(editorView) {
          // Coalesce bursts of Y.Map observer fires into a single rebuild —
          // initial sync (force-reload, session restore) can fire
          // the observer hundreds of times per tick, each rebuilding O(n).
          let rafId: number | null = null;
          let rebuiltSinceMount = false;
          function scheduleRebuild() {
            if (rafId !== null) return;
            rafId = requestAnimationFrame(() => {
              rafId = null;
              rebuiltSinceMount = true;
              redrawPlugin(editorView, annotationPluginKey, true);
            });
          }

          const observer = () => {
            hasVisibleAnnotations = computeHasVisibleAnnotations();
            recoveryAttempted = false;
            scheduleRebuild();
          };
          annotationsMap.observe(observer);

          // y-prosemirror can populate the editor doc after the Y.Map observer
          // attached and fired against an empty PM doc; rebuild once if the
          // observer never fired during the settling window.
          const syncRebuild = setTimeout(() => {
            if (!rebuiltSinceMount && rafId === null && annotationsMap.size > 0) observer();
          }, 500);

          return {
            destroy() {
              clearTimeout(syncRebuild);
              if (rafId !== null) cancelAnimationFrame(rafId);
              annotationsMap.unobserve(observer);
            },
          };
        },
      }),
    ];
  },
});
