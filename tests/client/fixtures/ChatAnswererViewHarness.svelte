<script lang="ts">
import {
  type ChatAnswererView,
  type ChatAnswererViewDeps,
  createChatAnswererView,
} from "../../../src/client/hooks/useChatAnswererView.svelte";

// The view registers an `onDestroy`, so it needs a component's init to run in.
let { deps, onView }: { deps: ChatAnswererViewDeps; onView: (view: ChatAnswererView) => void } =
  $props();
// svelte-ignore state_referenced_locally
onView(createChatAnswererView(deps));
</script>
