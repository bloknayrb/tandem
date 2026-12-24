<script lang="ts">
import type { HTMLButtonAttributes } from "svelte/elements";
import type { HelpAction } from "../../settings/help-actions.svelte";

/** A button that runs one of the dialog's file actions. */
interface Props extends HTMLButtonAttributes {
  action: HelpAction;
  /** False while what the action needs is still being read. */
  ready: boolean;
  label: string;
  busyLabel: string;
}

let { action, ready, label, busyLabel, ...rest }: Props = $props();
</script>

<button
  {...rest}
  type="button"
  class="settings-action"
  onclick={() => void action.run()}
  disabled={action.loading || !ready}
>
  {action.loading ? busyLabel : label}
</button>
