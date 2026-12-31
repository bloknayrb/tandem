import type { Editor as TiptapEditor } from "@tiptap/core";
import type * as Y from "yjs";
import type { Annotation } from "../../shared/types.js";
import { isRightMarginAnnotation } from "../panels/marginSides.js";
import { textPx } from "../settings/text-size.js";
import { createLitLeader, type LitLeader } from "./useLitLeader.svelte.js";
import { createMarginPositions, type MarginPositions } from "./useMarginPositions.svelte.js";
import type { MarginLineReach, TandemSettings } from "./useTandemSettings.js";

/** What a margin column needs to draw its lines and to say which card is pointed at. */
export interface MarginLeaders
  extends Pick<LitLeader, "id" | "hoverCard" | "focusCard">,
    Pick<MarginPositions, "reachById" | "rowEndById"> {
  /** Whether every line runs on to its words, or only the lit one. */
  readonly lineReach: MarginLineReach;
}

/** Where the margin's cards go, and the lines from them to their text. */
export function createMarginLeaders(opts: {
  getEditor: () => TiptapEditor | null;
  getYdoc: () => Y.Doc | null;
  getAnnotations: () => readonly Annotation[];
  getLayerEl: () => HTMLElement | null;
  getEnabled: () => boolean;
  getSettings: () => TandemSettings;
  getActiveId: () => string | null;
}) {
  const annotations = $derived(opts.getAnnotations());
  const lineReach = $derived(opts.getSettings().marginLineReach);
  // None where every line runs to its words. On the left a row starts at the column's
  // edge, so there is nothing to measure.
  const rowEndIds = $derived(
    new Set(
      lineReach === "hover" ? annotations.filter(isRightMarginAnnotation).map((a) => a.id) : [],
    ),
  );
  const positions = createMarginPositions({
    ...opts,
    getAnnotations: () => annotations,
    getTextVisibility: () => {
      const settings = opts.getSettings();
      return [
        settings.showRawMarkdown,
        textPx(settings),
        settings.editorFont,
        settings.fontByExtension,
        settings.density,
      ];
    },
    getReachIds: () => (lineReach === "always" ? "all" : lit.id),
    getRowEndIds: () => rowEndIds,
  });
  const pending = $derived(
    new Set(annotations.flatMap((a) => (a.status === "pending" ? [a.id] : []))),
  );
  const lit = createLitLeader({
    // As the column places them: one whose words are gone has no place, and no card.
    hasCard: (id) => pending.has(id) && positions.byId.has(id),
    getActiveId: opts.getActiveId,
    idAt: positions.idAt,
  });
  const leaders: MarginLeaders = {
    get id() {
      return lit.id;
    },
    hoverCard: lit.hoverCard,
    focusCard: lit.focusCard,
    get reachById() {
      return positions.reachById;
    },
    get rowEndById() {
      return positions.rowEndById;
    },
    get lineReach() {
      return lineReach;
    },
  };
  return {
    /** For each margin column. */
    columnProps: {
      get positions() {
        return positions.byId;
      },
      get rowYs() {
        return positions.rowYById;
      },
      leaders,
    },
    /** For the element around the text: pointing at the words lights their line too. */
    textProps: {
      role: "presentation",
      onpointerover: lit.overText,
      onpointerdown: lit.leaveText,
      onpointerleave: lit.leaveText,
    } as const,
  };
}
