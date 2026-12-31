import { currentActionDeps } from "../actions/executor";
import { loadInvoke } from "../tauri/invoke";
import { hasRealPath, type TabContextMenuActionId, type TabRef } from "./tab-context-menu";

export type TabFileActionId = Extract<
  TabContextMenuActionId,
  "ctx:tab:pmdCopy" | "ctx:tab:copyFileName" | "ctx:tab:copyPath" | "ctx:tab:reveal"
>;

/**
 * The tab menu's items about the file itself. Best-effort: a refused clipboard
 * or a failed reveal does nothing. The path is re-checked rather than trusting
 * the menu's enabled state (a forged action event).
 */
export async function runTabFileAction(id: TabFileActionId, tab: TabRef): Promise<void> {
  try {
    if (id === "ctx:tab:pmdCopy") {
      // The window's opener checks what this document allows.
      currentActionDeps()?.openPmdCopy(tab.id);
    } else if (id === "ctx:tab:copyFileName") {
      await navigator.clipboard.writeText(tab.fileName ?? "");
    } else if (!hasRealPath(tab.filePath)) {
      return;
    } else if (id === "ctx:tab:copyPath") {
      await navigator.clipboard.writeText(tab.filePath);
    } else {
      const invoke = await loadInvoke();
      await invoke("show_in_file_manager", { path: tab.filePath });
    }
  } catch {
    /* best-effort */
  }
}
