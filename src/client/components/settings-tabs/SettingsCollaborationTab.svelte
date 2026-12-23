<script lang="ts">
import { USER_NAME_MAX_LEN } from "../../../shared/constants";
import { createUserName } from "../../hooks/useUserName.svelte";
import { sectionHeadingId } from "../../settings/destinations";
import { disabledControlStyle } from "../../utils/colors";
import type { SettingsTabContext } from "../SettingsModal.svelte";
import SettingsSection from "./SettingsSection.svelte";

// Keep `$props()` as a single proxy variable and read fields via `ctx.foo`.
// Capturing into a local and then destructuring (`let c = $props(); let { settings } = c`)
// would freeze the inner getters at mount (feedback_svelte_getter_destructuring).
let ctx: SettingsTabContext = $props();

const userNameState = createUserName();
let nameInput = $state(userNameState.userName);
let inputEl: HTMLInputElement | undefined = $state();

// Idle-sync: keep nameInput aligned with the underlying store when the user
// isn't actively editing.
$effect(() => {
  const currentUserName = userNameState.userName;
  if (nameInput !== currentUserName && document.activeElement !== inputEl) {
    nameInput = currentUserName;
  }
});
</script>

<SettingsSection id="display-name">
  <input
    bind:this={inputEl}
    aria-labelledby={sectionHeadingId("display-name")}
    data-testid="settings-modal-display-name"
    type="text"
    value={nameInput}
    oninput={(e) => {
      nameInput = (e.target as HTMLInputElement).value;
    }}
    onblur={() => userNameState.setUserName(nameInput)}
    onkeydown={(e) => {
      if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
      if (e.key === "Escape") {
        nameInput = userNameState.userName;
        (e.currentTarget as HTMLInputElement).blur();
      }
    }}
    maxlength={USER_NAME_MAX_LEN}
    style="width: 100%; padding: 8px 10px; font-size: 13px; color: var(--tandem-fg); background: var(--tandem-surface); border: 1px solid var(--tandem-border-strong); border-radius: var(--tandem-r-2); outline: none;"
  />
</SettingsSection>

<label
  data-testid="settings-modal-solo-rail-hidden-toggle"
  style="display: flex; align-items: center; gap: var(--tandem-space-2); cursor: pointer; font-size: 12px; color: var(--tandem-fg); min-height: 24px;"
>
  <input
    type="checkbox"
    checked={ctx.settings.soloRailHidden}
    disabled={ctx.readOnly}
    onchange={(e) => ctx.onUpdate({ soloRailHidden: (e.target as HTMLInputElement).checked })}
    style="accent-color: var(--tandem-accent); {disabledControlStyle(ctx.readOnly)}"
  />
  <span>Hide side panel in Solo mode</span>
</label>
<div class="settings-hint" style="margin-top: var(--tandem-space-1);">
  When enabled, the annotation panel hides automatically when you enter Solo mode and
  restores when you return to Tandem.
</div>
