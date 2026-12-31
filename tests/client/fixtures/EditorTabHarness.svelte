<script lang="ts">
import type { Editor as TiptapEditor } from "@tiptap/core";
import Editor from "../../../src/client/editor/Editor.svelte";
import type { OpenTab } from "../../../src/client/types";

/** `Editor` as App.svelte gives it a tab: every prop is read through the tab object. */
let { tab, onEditorReady }: { tab: OpenTab; onEditorReady: (ed: TiptapEditor | null) => void } =
  $props();
const activeTab = $derived(tab);
</script>

<Editor
  ydoc={activeTab.ydoc}
  provider={activeTab.provider}
  readOnly={activeTab.readOnly}
  currentFilePath={activeTab.filePath}
  format={activeTab.format}
  {onEditorReady}
/>
