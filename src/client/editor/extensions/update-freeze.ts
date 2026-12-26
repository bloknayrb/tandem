import { Extension } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { isEditingFrozen } from "../../updates/update-lock.svelte";

/**
 * Refuses local changes while an update installs (#2868). The dialog stops the
 * user's own input; this stops what was already on its way, such as a paste
 * waiting for the clipboard, a menu command or the rest of a Replace all.
 * Changes from the shared document still show.
 */
export const UpdateFreezeExtension = Extension.create({
  name: "updateFreeze",
  addProseMirrorPlugins: () => [
    new Plugin({
      filterTransaction: (tr) =>
        !isEditingFrozen() || !tr.docChanged || tr.getMeta(ySyncPluginKey) !== undefined,
    }),
  ],
});
