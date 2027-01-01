<script lang="ts">
import { answererName, type ComposerLine } from "../ownership/owner-view";

/** The Console theme's frame over the chat, naming who answers; no other theme
    shows it. The line above the message box says the same to a screen reader. */
let { line }: { line: ComposerLine | null } = $props();
const name = $derived(answererName(line));
</script>

<div class="console-chat-head" aria-hidden="true" hidden>
  <p title={name}>Chat{#if name}: <span>{name}</span>{/if}</p>
  <i></i><i></i><i></i><i></i>
  <i></i><i></i><i></i><i></i>
</div>
