<script lang="ts">
import { createRadioGroup } from "../hooks/useRadioGroup.svelte";
import type { Density, ThemePreference } from "../hooks/useTandemSettings.svelte";
import { sectionHeadingId } from "../settings/destinations";
import { settingsThemeValues } from "../shell/theme-options";
import { disabledControlStyle } from "../utils/colors";
import type { SettingsTabContext } from "./SettingsModal.svelte";
import { settingsCardStyle } from "./settings-card";
import SettingsLinks from "./settings-tabs/SettingsLinks.svelte";
import SettingsSection from "./settings-tabs/SettingsSection.svelte";
import SettingsToggle from "./settings-tabs/SettingsToggle.svelte";

type Props = SettingsTabContext;

let { settings, onUpdate, readOnly }: Props = $props();

const THEME_LABEL: Record<ThemePreference, string> = {
  light: "Light",
  warm: "Warm",
  dark: "Dark",
  system: "Match system",
  console: "Console",
};

// #1964: the `role="radio"` buttons carry `aria-disabled` rather than native
// `disabled` (disabling the focused node blurs it — same rationale as
// FileOpenDialog.svelte:55-62), so the refusal cannot come from the DOM. The
// `() => readOnly` predicate below — NOT a ternary evaluated once — is what
// holds it, for both the hook's arrow-key path and its `activate()` click path.
const themeRg = createRadioGroup<ThemePreference>(
  () => settings.theme,
  () => settingsThemeValues(settings.theme),
  (t) => onUpdate({ theme: t }),
  () => readOnly,
);
const densityRg = createRadioGroup<Density>(
  () => settings.density,
  ["compact", "cozy", "spacious"] as const,
  (d) => onUpdate({ density: d }),
  () => readOnly,
);
</script>

<!-- Theme -->
<SettingsSection id="theme">
  <div
    role="radiogroup"
    aria-labelledby={sectionHeadingId("theme")}
    tabindex="-1"
    onkeydown={themeRg.handleKeyDown}
    style="display: flex; gap: var(--tandem-space-2);"
  >
    {#each settingsThemeValues(settings.theme) as t (t)}
      <button
        data-testid={`theme-${t}-btn`}
        role="radio"
        aria-checked={settings.theme === t}
        tabindex={themeRg.tabIndexFor(t)}
        aria-disabled={readOnly}
        onclick={() => themeRg.activate(t)}
        class="settings-card"
        style={settingsCardStyle(settings.theme === t, readOnly)}
      >
        {THEME_LABEL[t]}
      </button>
    {/each}
  </div>
  <!-- #993: when System resolves to a LIGHT OS appearance, let the user pick the
       paper-tone Warm theme instead of neutral Light. Dark is unaffected. Only
       meaningful while Theme === "system". -->
  {#if settings.theme === "system"}
    <label
      data-testid="appearance-system-light-warm"
      style="display: flex; align-items: center; gap: var(--tandem-space-2); cursor: pointer; font-size: var(--tandem-text-sm); color: var(--tandem-fg); min-height: var(--tandem-space-5); margin-top: var(--tandem-space-2);"
    >
      <input
        type="checkbox"
        checked={settings.systemLightVariant === "warm"}
        disabled={readOnly}
        aria-describedby="appearance-system-light-warm-hint"
        onchange={(e) =>
          onUpdate({
            systemLightVariant: (e.target as HTMLInputElement).checked ? "warm" : "light",
          })}
        style="accent-color: var(--tandem-accent); {disabledControlStyle(readOnly)}"
      />
      <span>Use Warm when system is light</span>
    </label>
    <div
      id="appearance-system-light-warm-hint"
      style="font-size: var(--tandem-text-2xs); color: var(--tandem-fg-subtle); margin-top: var(--tandem-space-1);"
    >
      When your OS reports a light appearance, use the paper-tone Warm theme instead of
      neutral Light. A dark OS appearance still resolves to Dark.
    </div>
  {/if}
  <SettingsLinks lead="Also in Settings:" to={["console-sounds"]} />
</SettingsSection>

<!-- Accent Color -->
<SettingsSection id="accent-color">
  <div style="display: flex; align-items: center; gap: 8px;">
    <span
      aria-hidden="true"
      style="display: inline-block; width: 16px; height: 16px; background: var(--tandem-accent); border-radius: var(--tandem-r-1); flex-shrink: 0; border: 1px solid var(--tandem-border-strong);"
    ></span>
    <input
      data-testid="accent-hue-slider"
      type="range"
      min="0"
      max="360"
      step="1"
      aria-labelledby={sectionHeadingId("accent-color")}
      value={settings.accentHue}
      disabled={readOnly || settings.theme === "console"}
      oninput={(e) => onUpdate({ accentHue: Number((e.target as HTMLInputElement).value) })}
      style="flex: 1; accent-color: var(--tandem-accent); {disabledControlStyle(readOnly || settings.theme === 'console', 'auto')}"
    />
  </div>
  {#if settings.theme === "console"}
    <div
      data-testid="accent-hue-console-note"
      style="font-size: var(--tandem-text-2xs); color: var(--tandem-fg-subtle); margin-top: var(--tandem-space-1);"
    >
      Console keeps its own orange. Pick another theme to change the accent.
    </div>
  {/if}
  <SettingsLinks
    lead="Also in Settings:"
    to={[{ section: "contrast", label: "Contrast and motion" }]}
  />
</SettingsSection>

<!-- Density -->
<SettingsSection id="spacing">
  <div class="settings-hint" style="margin-bottom: var(--tandem-space-2);">
    How much room Tandem's own buttons, lists and panels take.
  </div>
  <div
    role="radiogroup"
    aria-labelledby={sectionHeadingId("spacing")}
    tabindex="-1"
    onkeydown={densityRg.handleKeyDown}
    style="display: flex; gap: var(--tandem-space-2);"
  >
    {#each ([["compact", "Compact"], ["cozy", "Cozy"], ["spacious", "Spacious"]] as const) as [value, label] (value)}
      <button
        data-testid={`density-${value}-btn`}
        role="radio"
        aria-checked={settings.density === value}
        tabindex={densityRg.tabIndexFor(value)}
        aria-disabled={readOnly}
        onclick={() => densityRg.activate(value)}
        class="settings-card"
        style={settingsCardStyle(settings.density === value, readOnly)}
      >
        {label}
      </button>
    {/each}
  </div>
  <SettingsLinks
    lead="In Editor:"
    to={[{ section: "document-text", label: "Document text and font" }, "toolbars", "scrolling"]}
  />
</SettingsSection>

<SettingsSection id="document-tabs">
  <SettingsToggle
    data-testid="appearance-uniform-tab-width"
    label="Make document tabs the same width"
    checked={settings.uniformTabWidth}
    disabled={readOnly}
    onToggle={(uniformTabWidth) => onUpdate({ uniformTabWidth })}
  >
    {#snippet hint()}
      When off, each tab sizes to its own file name: short names take less room, and long ones
      grow until they hit a cap.
    {/snippet}
  </SettingsToggle>
  <SettingsLinks lead="In Panels & annotations:" to={["side-panels"]} />
</SettingsSection>
