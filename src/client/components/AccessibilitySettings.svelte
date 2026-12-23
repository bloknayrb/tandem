<script lang="ts">
import { disabledControlStyle } from "../utils/colors";
import type { SettingsTabContext } from "./SettingsModal.svelte";
import SettingsSection from "./settings-tabs/SettingsSection.svelte";

type Props = SettingsTabContext;

let { settings, onUpdate, readOnly }: Props = $props();
</script>

<SettingsSection id="contrast">
  <label
    data-testid="high-contrast-toggle"
    style="display: flex; align-items: center; gap: var(--tandem-space-2); cursor: pointer; font-size: 12px; color: var(--tandem-fg); min-height: 24px;"
  >
    <input
      type="checkbox"
      checked={settings.highContrast}
      disabled={readOnly}
      onchange={(e) => onUpdate({ highContrast: (e.target as HTMLInputElement).checked })}
      style="accent-color: var(--tandem-accent); {disabledControlStyle(readOnly)}"
    />
    <span>High contrast</span>
  </label>
  <div style="font-size: 10px; color: var(--tandem-fg-subtle); margin-top: var(--tandem-space-1);">
    Increases border and text contrast for improved readability.
  </div>
</SettingsSection>

<SettingsSection id="annotation-patterns">
  <label
    data-testid="annotation-patterns-toggle"
    style="display: flex; align-items: center; gap: var(--tandem-space-2); cursor: pointer; font-size: 12px; color: var(--tandem-fg); min-height: 24px;"
  >
    <input
      type="checkbox"
      checked={settings.annotationPatterns}
      disabled={readOnly}
      onchange={(e) => onUpdate({ annotationPatterns: (e.target as HTMLInputElement).checked })}
      style="accent-color: var(--tandem-accent); {disabledControlStyle(readOnly)}"
    />
    <span>Use pattern fills for annotations</span>
  </label>
  <div style="font-size: 10px; color: var(--tandem-fg-subtle); margin-top: var(--tandem-space-1);">
    Adds visual patterns to annotation decorations (color-blind friendly).
  </div>
</SettingsSection>
