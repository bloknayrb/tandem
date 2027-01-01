import { Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import type { PublishedOwnerFields } from "../../shared/ownership-published.js";
import { createScratchpad } from "../actions/builtin.svelte.js";
import { notifyUser } from "../actions/executor.js";
import { awaitsFirstSync } from "../editor/first-sync.js";
import { focusLiveEditor } from "../editor/swap-caret.js";
import { isBlankFragment } from "../hooks/scratchpad-recovery.js";
import type { OpenTab } from "../types.js";
import { isOwnScratchpad, sayScratchpadIsComing, scratchpadIsArriving } from "./own-scratchpads.js";

interface TabStrip {
  tabs: readonly OpenTab[];
  activeTabId: string | null;
  /** Source view holds a draft the document doesn't have yet. */
  isTabInSourceView: (tabId: string) => boolean;
  ownerFields: ReadonlyMap<string, PublishedOwnerFields>;
}

/** An empty scratchpad of the user's own, the one on screen first. */
function findBlankScratchpad(strip: TabStrip): OpenTab | undefined {
  const isBlank = (tab: OpenTab) =>
    isOwnScratchpad(tab) &&
    (strip.ownerFields.get(tab.id)?.owner?.kind ?? "default") === "default" &&
    !strip.isTabInSourceView(tab.id) &&
    !awaitsFirstSync(tab.ydoc) &&
    tab.ydoc.getMap(Y_MAP_ANNOTATIONS).size === 0 &&
    isBlankFragment(tab.ydoc.getXmlFragment("default"));
  const blank = strip.tabs.filter(isBlank);
  return blank.find((tab) => tab.id === strip.activeTabId) ?? blank[0];
}

/**
 * The + button: an empty scratchpad to type in. Goes to one that is open and
 * unused before it makes another, because they come back after a restart and
 * all have the same name. Ctrl+N always makes one.
 */
export function goToBlankScratchpad(strip: TabStrip, onTabSwitch: (id: string) => void): void {
  if (scratchpadIsArriving()) return sayScratchpadIsComing();
  const blank = findBlankScratchpad(strip);
  if (!blank) {
    void createScratchpad({ announceBusy: true });
  } else if (blank.id !== strip.activeTabId) {
    onTabSwitch(blank.id);
  } else {
    focusLiveEditor(blank.id);
    // Nothing else on screen changes, which would look like a broken button.
    notifyUser("info", "This scratchpad is still blank, so you can start typing.", {
      dedupKey: "scratchpad-blank",
      id: "scratchpad-blank",
    });
  }
}
