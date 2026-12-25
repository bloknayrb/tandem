import type * as Y from "yjs";
import { Y_MAP_REVIEW_DIRECT_EDITS, Y_MAP_USER_AWARENESS } from "../../shared/constants";
import { withBrowser } from "../../shared/origins";

/**
 * "Review the AI's direct edits" (Settings, Panels & annotations).
 *
 * The control room holds the one copy, because the server has to read it to
 * know what to record; it saves it too. So there is no localStorage twin to
 * disagree with, and the control stays off limits until the room has arrived.
 */
let stored = $state<unknown>(undefined);
let room = $state.raw<Y.Map<unknown> | null>(null);

export const reviewDirectEdits = {
  /** Whether the setting can be shown and changed yet. */
  get ready(): boolean {
    return room !== null;
  },
  /** Only a stored `true` counts, as on the server. */
  get on(): boolean {
    return stored === true;
  },
  set(on: boolean): void {
    const map = room;
    if (map?.doc) withBrowser(map.doc, () => map.set(Y_MAP_REVIEW_DIRECT_EDITS, on));
  },
};

/** Follow the control room. Call once, while a component is being set up. */
export function followReviewDirectEdits(
  getCtrlDoc: () => Y.Doc | null,
  getCtrlSynced: () => boolean,
): void {
  $effect(() => {
    const synced = getCtrlSynced();
    const map = getCtrlDoc()?.getMap(Y_MAP_USER_AWARENESS);
    if (!map || !synced) return;
    const read = () => {
      stored = map.get(Y_MAP_REVIEW_DIRECT_EDITS);
    };
    const onChange = (event: Y.YMapEvent<unknown>) => {
      if (event.keysChanged.has(Y_MAP_REVIEW_DIRECT_EDITS)) read();
    };
    map.observe(onChange);
    room = map;
    read();
    return () => {
      map.unobserve(onChange);
      room = null;
      // `stored` stays: a server restart must not blink the review bar away.
    };
  });
}
