<script lang="ts">
import type { SettingsTabContext } from "./SettingsModal.svelte";
import SettingsLinks from "./settings-tabs/SettingsLinks.svelte";
import SettingsSection from "./settings-tabs/SettingsSection.svelte";
import SettingsToggle from "./settings-tabs/SettingsToggle.svelte";

type Props = SettingsTabContext;

let { settings, onUpdate, readOnly }: Props = $props();
</script>

<SettingsSection id="contrast">
  <SettingsToggle
    data-testid="high-contrast-toggle"
    label="High contrast"
    checked={settings.highContrast}
    disabled={readOnly}
    onToggle={(highContrast) => onUpdate({ highContrast })}
  >
    {#snippet hint()}Makes borders and text stand out more.{/snippet}
  </SettingsToggle>
</SettingsSection>

<SettingsSection id="motion">
  <SettingsToggle
    data-testid="reduce-motion-toggle"
    label="Reduce motion"
    checked={settings.reduceMotion}
    disabled={readOnly}
    onToggle={(reduceMotion) => onUpdate({ reduceMotion })}
  >
    {#snippet hint()}Turns off smooth scrolling and the flash on an annotation.{/snippet}
  </SettingsToggle>
</SettingsSection>

<SettingsSection id="annotation-patterns">
  <SettingsToggle
    data-testid="annotation-patterns-toggle"
    label="Use pattern fills for annotations"
    checked={settings.annotationPatterns}
    disabled={readOnly}
    onToggle={(annotationPatterns) => onUpdate({ annotationPatterns })}
  >
    {#snippet hint()}Tells kinds of annotation apart by pattern as well as color.{/snippet}
  </SettingsToggle>
  <SettingsLinks lead="In Panels & annotations:" to={["text-marks"]} />
</SettingsSection>

<SettingsLinks
  lead="Elsewhere:"
  to={[
    { section: "document-text", label: "Text size and font" },
    "scrolling",
    { section: "customize-shortcuts", label: "Keyboard shortcuts" },
  ]}
/>
