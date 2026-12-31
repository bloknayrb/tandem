import type { Platform } from "../editor/context-menu/detect";
import type { ContextMenuRequest } from "../editor/context-menu/types";
import type { AnnotationContextMenuRequest } from "../panels/annotation-context-menu";
import type { TabContextMenuRequest } from "../tabs/tab-context-menu";
import { loadInvoke } from "../tauri/invoke";
import {
  type MenuEntry,
  openThemedMenu,
  type ThemedMenuRequest,
  usesThemedMenu,
} from "./themed-menu.svelte";

interface MenuRequests {
  editor: ContextMenuRequest;
  tab: TabContextMenuRequest;
  annotation: AnnotationContextMenuRequest;
}

type Invoke = Awaited<ReturnType<typeof loadInvoke>>;
type MenuCommands = {
  [S in keyof MenuRequests]: {
    entries: (invoke: Invoke, req: MenuRequests[S]) => Promise<MenuEntry[]>;
    native: (invoke: Invoke, req: MenuRequests[S]) => Promise<void>;
  };
};

// Each command is spelled out in its own call because
// `tauri-command-registration-claims.test.ts` finds them by scanning for that.
const COMMANDS: MenuCommands = {
  editor: {
    entries: (invoke, req) => invoke("context_menu_items", { req }),
    native: (invoke, req) => invoke("show_context_menu", { req }),
  },
  tab: {
    entries: (invoke, req) => invoke("tab_context_menu_items", { req }),
    native: (invoke, req) => invoke("show_tab_context_menu", { req }),
  },
  annotation: {
    entries: (invoke, req) => invoke("annotation_context_menu_items", { req }),
    native: (invoke, req) => invoke("show_annotation_context_menu", { req }),
  },
};

/**
 * Open a right-click menu: Tandem's own where it draws that one, else, or when
 * its entries cannot be had, the native one. A native pick arrives later as a
 * `context-menu-action` event, so `run` serves the themed menu only.
 */
export async function showContextMenu<S extends keyof MenuRequests>(
  surface: S,
  req: MenuRequests[S],
  { platform, ...menu }: Omit<ThemedMenuRequest, "load"> & { platform?: Platform },
): Promise<void> {
  const { entries, native } = COMMANDS[surface];
  if (usesThemedMenu(surface, platform)) {
    const load = async () => entries(await loadInvoke(), req);
    if (await openThemedMenu({ ...menu, load })) return;
  }
  menu.onNative?.();
  try {
    await native(await loadInvoke(), req);
  } catch {
    // Tauri unavailable or command error. The webview's own menu was already
    // suppressed; there is nothing more to do for this right-click.
  }
}
