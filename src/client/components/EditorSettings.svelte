<script lang="ts">
import { defaultTakenBy, effectiveChord, formatChord } from "../actions/keybindings";
import { buildOverrides } from "../actions/shortcut-conflicts";
import { createRadioGroup } from "../hooks/useRadioGroup.svelte";
import {
  EDITOR_MEASURE_LABEL,
  type EditorFont,
  type EditorMeasure,
} from "../hooks/useTandemSettings";
import {
  namedTextSize,
  TEXT_SIZE_LABEL,
  TEXT_SIZES,
  type TextSize,
  type TextSizeChange,
  textPx,
  textSizeStep,
} from "../settings/text-size";
import { disabledControlStyle } from "../utils/colors";
import CollapsibleSection from "./CollapsibleSection.svelte";
import type { SettingsTabContext } from "./SettingsModal.svelte";
import "./settings-card.css";
import SettingsLinks from "./settings-tabs/SettingsLinks.svelte";
import SettingsSection from "./settings-tabs/SettingsSection.svelte";
import SettingsToggle from "./settings-tabs/SettingsToggle.svelte";

type Props = SettingsTabContext;

let { settings, onUpdate, readOnly }: Props = $props();

// #811: per-format editor font. Keyed by the normalized `format` string
// (matches `detectFormat`: `.markdown`→md, `.htm`→html).
const FONT_FORMAT_ROWS = [
  { format: "md", label: "Markdown (.md)" },
  { format: "html", label: "HTML (.html)" },
  { format: "txt", label: "Plain text (.txt)" },
] as const;
const FONT_OPTIONS = [
  ["sans", "Sans"],
  ["serif", "Serif"],
  ["mono", "Mono"],
] as const;

// Effective per-format value shown as the active radio: user override wins,
// else falls through to the global Editor Font setting. Matches the
// post-#887 `resolveFont` contract — no seeded per-format defaults.
function effectiveFontFor(format: string): EditorFont {
  return settings.fontByExtension?.[format] ?? settings.editorFont;
}

function setFontFor(format: string, font: EditorFont): void {
  onUpdate({ fontByExtension: { ...settings.fontByExtension, [format]: font } });
}

function resetFontsToDefaults(): void {
  onUpdate({ fontByExtension: {} });
}

const hasFontOverrides = $derived(Object.keys(settings.fontByExtension ?? {}).length > 0);
// Only the rows on show: a stored choice for a hidden type must not be announced.
const showsFontOverrides = $derived(
  FONT_FORMAT_ROWS.some((row) => settings.fontByExtension?.[row.format] !== undefined),
);

// #1964: the `role="radio"` buttons carry `aria-disabled` rather than native
// `disabled` (disabling the focused node blurs it — same rationale as
// FileOpenDialog.svelte:55-62), so the refusal cannot come from the DOM. The
// `() => readOnly` predicate below — NOT a ternary evaluated once — is what
// holds it, for both the hook's arrow-key path and its `activate()` click path.
const editorFontRg = createRadioGroup<EditorFont>(
  () => settings.editorFont,
  ["sans", "serif", "mono"] as const,
  (f) => onUpdate({ editorFont: f }),
  () => readOnly,
);
// Per-format font radio groups (#811). Each group is its own RG instance so
// arrow-key navigation is scoped to one row at a time. `createRadioGroup`
// querySelectorAll's `[role="radio"]` within the container — the radio
// buttons below already carry that attribute (was missing before #887).
const fontByExtensionRgs: Record<string, ReturnType<typeof createRadioGroup<EditorFont>>> = {};
for (const row of FONT_FORMAT_ROWS) {
  fontByExtensionRgs[row.format] = createRadioGroup<EditorFont>(
    () => effectiveFontFor(row.format),
    ["sans", "serif", "mono"] as const,
    (f) => setFontFor(row.format, f),
    () => readOnly,
  );
}

const px = $derived(textPx(settings));
const TEXT_STEPS: ReadonlyArray<{ change: TextSizeChange; label: string }> = [
  { change: "smaller", label: "Smaller" },
  { change: "larger", label: "Larger" },
];

function stepText(change: TextSizeChange): void {
  const next = readOnly ? null : textSizeStep(px, change);
  if (next) onUpdate(next);
}

const textSizeRg = createRadioGroup<TextSize>(
  () => namedTextSize(px),
  TEXT_SIZES,
  (t) => onUpdate({ textSize: t }),
  () => readOnly,
);
const PRESETS: { value: EditorMeasure; label: string; hint: string }[] = [
  { value: "narrow", label: EDITOR_MEASURE_LABEL.narrow, hint: "58 characters" },
  { value: "comfortable", label: EDITOR_MEASURE_LABEL.comfortable, hint: "68 characters" },
  { value: "wide", label: EDITOR_MEASURE_LABEL.wide, hint: "82 characters" },
  {
    value: "full",
    label: EDITOR_MEASURE_LABEL.full,
    hint: "Fills the editor, or about 100 characters beside margin cards",
  },
];

const measureRg = createRadioGroup<EditorMeasure>(
  () => settings.editorMeasure,
  PRESETS.map((p) => p.value),
  (next) => onUpdate({ editorMeasure: next }),
  () => readOnly,
);

const activeHint = $derived(PRESETS.find((p) => p.value === settings.editorMeasure)?.hint ?? "");

const keys = (code: string) => formatChord({ ctrlOrMeta: true, alt: false, shift: false, code });
const overrides = $derived(buildOverrides(settings.customShortcuts));
const commentChord = $derived(formatChord(effectiveChord("comment-on-selection", overrides)));
const stepKeysOf = (id: "text-larger" | "text-smaller") =>
  defaultTakenBy(id, overrides) ? undefined : formatChord(effectiveChord(id, overrides));
const stepKeys = $derived({
  larger: stepKeysOf("text-larger"),
  smaller: stepKeysOf("text-smaller"),
});
</script>

<SettingsLinks lead="On this page:" to={["toolbars", "typing", "markdown", "scrolling"]} />

<SettingsSection id="document-text">
  <div class="document-text">
    <div>
      <div id="document-text-size" class="settings-section-label">Text size</div>
      <div
        role="radiogroup"
        aria-labelledby="document-text-size"
        tabindex="-1"
        onkeydown={textSizeRg.handleKeyDown}
        style="display: flex; gap: var(--tandem-space-2);"
      >
        {#each TEXT_SIZES as size (size)}
          <button
            data-testid={`text-size-${size}-btn`}
            role="radio"
            aria-checked={namedTextSize(px) === size}
            tabindex={textSizeRg.tabIndexFor(size)}
            aria-disabled={readOnly}
            onclick={() => textSizeRg.activate(size)}
            class="settings-card"
          >
            {TEXT_SIZE_LABEL[size]}
          </button>
        {/each}
      </div>
      <div class="text-steps" role="group" aria-label={`Text size, now ${px} px`}>
        {#each TEXT_STEPS as { change, label } (change)}
          <button
            type="button"
            class="text-step"
            data-testid={`text-size-${change}-btn`}
            aria-disabled={readOnly || textSizeStep(px, change) === null}
            title={stepKeys[change]}
            onclick={() => stepText(change)}
          >
            {label}
          </button>
        {/each}
        <span class="settings-hint" data-testid="text-size-px">{px} px</span>
      </div>
    </div>
    <div>
      <div id="document-text-font" class="settings-section-label">Editor font</div>
      <div
        role="radiogroup"
        aria-labelledby="document-text-font"
        tabindex="-1"
        onkeydown={editorFontRg.handleKeyDown}
        style="display: flex; gap: var(--tandem-space-2);"
      >
        {#each ([["sans", "Sans-serif"], ["serif", "Serif (Source Serif 4)"], ["mono", "Monospace"]] as const) as [value, label] (value)}
          <button
            data-testid={`editor-font-${value}-btn`}
            role="radio"
            aria-checked={settings.editorFont === value}
            tabindex={editorFontRg.tabIndexFor(value)}
            aria-disabled={readOnly}
            onclick={() => editorFontRg.activate(value)}
            class="settings-card"
          >
            {label}
          </button>
        {/each}
      </div>
    </div>
    <div>
      <div id="document-text-width" class="settings-section-label">Line width</div>
      <div
        role="radiogroup"
        aria-labelledby="document-text-width"
        tabindex="-1"
        onkeydown={measureRg.handleKeyDown}
        style="display: flex; gap: var(--tandem-space-1); border: 1px solid var(--tandem-border); border-radius: var(--tandem-r-2); padding: 2px;"
      >
        {#each PRESETS as preset (preset.value)}
          {@const active = settings.editorMeasure === preset.value}
          <button
            type="button"
            role="radio"
            aria-checked={active}
            tabindex={measureRg.tabIndexFor(preset.value)}
            data-testid={`editor-measure-${preset.value}`}
            aria-disabled={readOnly}
            onclick={() => measureRg.activate(preset.value)}
            style={`flex: 1; padding: 6px 4px; border: none; border-radius: var(--tandem-r-1); ${disabledControlStyle(readOnly)} font-size: 11px; font-weight: ${active ? 600 : 400}; background: ${active ? "var(--tandem-accent)" : "transparent"}; color: ${active ? "var(--tandem-accent-fg)" : "var(--tandem-fg)"};`}
          >
            {preset.label}
          </button>
        {/each}
      </div>
      <div style="font-size: 10px; color: var(--tandem-fg-subtle); margin-top: 6px;">
        {activeHint}
      </div>
    </div>
    <div class="settings-hint">
      These change how the formatted editor reads, not the file. To scale the whole window, zoom
      it ({keys("Equal")} or {keys("Minus")}; {keys("Digit0")} resets it). Markdown source has its own fixed font.
    </div>

    <!-- #811: per-format override, nested because it only refines the font above. -->
    <SettingsSection id="font-by-file-type" level={4} data-testid="font-by-extension-section">
      {#snippet aside()}
        {#if showsFontOverrides}
          <span class="settings-hint">Some file types use their own font</span>
        {/if}
      {/snippet}
      <div class="settings-hint">
        A file type with no choice of its own uses the editor font above.
      </div>
      <CollapsibleSection label="Choose a font for each file type" testid="font-by-extension-rows">
        <div style="display: flex; flex-direction: column; gap: var(--tandem-space-2);">
          {#each FONT_FORMAT_ROWS as row (row.format)}
            <div
              data-testid={`font-by-extension-row-${row.format}`}
              style="display: flex; flex-wrap: wrap; align-items: center; gap: var(--tandem-space-2);"
            >
              <span style="flex: 0 0 7rem; font-size: 11px; color: var(--tandem-fg-muted);">{row.label}</span>
              <div
                role="radiogroup"
                aria-label={`Default font for ${row.label}`}
                tabindex="-1"
                onkeydown={fontByExtensionRgs[row.format].handleKeyDown}
                style="display: flex; gap: var(--tandem-space-2); flex: 1 1 11rem;"
              >
                {#each FONT_OPTIONS as [value, label] (value)}
                  <button
                    data-testid={`font-by-extension-${row.format}-${value}`}
                    role="radio"
                    aria-checked={effectiveFontFor(row.format) === value}
                    tabindex={fontByExtensionRgs[row.format].tabIndexFor(value)}
                    aria-disabled={readOnly}
                    onclick={() => fontByExtensionRgs[row.format].activate(value)}
                    class="settings-card"
                  >
                    {label}
                  </button>
                {/each}
              </div>
            </div>
          {/each}
        </div>
        <button
          data-testid="font-by-extension-reset"
          type="button"
          disabled={readOnly || !hasFontOverrides}
          onclick={resetFontsToDefaults}
          style={`align-self: flex-start; background: none; border: none; padding: 0; font-size: var(--tandem-text-2xs); color: ${!readOnly && hasFontOverrides ? "var(--tandem-accent-fg-strong)" : "var(--tandem-fg-subtle)"}; cursor: ${!readOnly && hasFontOverrides ? "pointer" : "not-allowed"}; text-decoration: ${!readOnly && hasFontOverrides ? "underline" : "none"};`}
        >
          Reset to defaults
        </button>
      </CollapsibleSection>
    </SettingsSection>
  </div>
</SettingsSection>

<SettingsSection id="toolbars">
  <SettingsToggle
    data-testid="appearance-formatting-bar"
    label="Show formatting bar"
    checked={settings.formattingBarVisible}
    disabled={readOnly}
    onToggle={(formattingBarVisible) => onUpdate({ formattingBarVisible })}
  >
    {#snippet hint()}
      The bar that stays above the document. When hidden, {keys("KeyZ")} and {keys("KeyY")} still undo
      and redo{#if settings.selectionToolbar}, and formatting stays available in the toolbar that
        appears when you select text{/if}.
    {/snippet}
  </SettingsToggle>
  <SettingsToggle
    data-testid="settings-modal-selection-toolbar-toggle"
    label="Show toolbar when I select text"
    checked={settings.selectionToolbar}
    disabled={readOnly}
    onToggle={(selectionToolbar) => onUpdate({ selectionToolbar })}
  >
    {#snippet hint()}
      {#if settings.selectionToolbar}
        Turning this off also turns off Comment on selection ({commentChord}).
      {:else}
        Comment on selection ({commentChord}) doesn't work while this is off.
      {/if}
    {/snippet}
  </SettingsToggle>
  <SettingsLinks
    to={[{ section: "selection-delay", label: "When does AI notice a selection?" }]}
  />
</SettingsSection>

<SettingsSection id="typing">
  <SettingsToggle
    data-testid="editor-spellcheck-toggle"
    label="Spellcheck"
    checked={settings.spellcheck}
    disabled={readOnly}
    onToggle={(spellcheck) => onUpdate({ spellcheck })}
  >
    {#snippet hint()}Show spelling underlines while you type.{/snippet}
  </SettingsToggle>
  <SettingsToggle
    data-testid="editor-smart-typography"
    label="Smart typography"
    checked={settings.smartTypography}
    disabled={readOnly}
    onToggle={(smartTypography) => onUpdate({ smartTypography })}
  >
    {#snippet hint()}
      Turn straight quotes, dashes and ... into curly quotes, em dashes and an ellipsis as you
      type.
    {/snippet}
  </SettingsToggle>
</SettingsSection>

<!-- `appearance-show-raw-markdown` keeps its historical prefix: a data-testid
     is never renamed (Critical Rule 7). -->
<SettingsSection id="markdown">
  <SettingsToggle
    data-testid="appearance-show-raw-markdown"
    label="Show raw Markdown in the formatted editor"
    checked={settings.showRawMarkdown}
    disabled={readOnly}
    onToggle={(showRawMarkdown) => onUpdate({ showRawMarkdown })}
  >
    {#snippet hint()}
      Footnotes, reference-style links and inline HTML that Tandem keeps as raw source. Hidden or
      shown, they stay in the file and always save.
    {/snippet}
  </SettingsToggle>
  <!-- Hand-wrapped lines (Bryan 2026-12-23): joined by default, as Markdown viewers do. -->
  <SettingsToggle
    data-testid="editor-show-soft-breaks"
    label="Show line breaks inside paragraphs"
    checked={settings.showSoftBreaks}
    disabled={readOnly}
    onToggle={(showSoftBreaks) => onUpdate({ showSoftBreaks })}
  >
    {#snippet hint()}
      Some Markdown files break their paragraphs into short lines. When this is off, those lines
      join to fill the page. The file itself is unchanged.
    {/snippet}
  </SettingsToggle>
  <SettingsToggle
    data-testid="editor-source-line-wrap"
    label="Wrap long lines in Markdown source"
    checked={settings.sourceViewLineWrap}
    disabled={readOnly}
    onToggle={(sourceViewLineWrap) => onUpdate({ sourceViewLineWrap })}
  >
    {#snippet hint()}
      Long paragraphs wrap to the width of the source view instead of scrolling sideways. The file
      itself is unchanged.
    {/snippet}
  </SettingsToggle>
</SettingsSection>

<SettingsSection id="scrolling">
  <SettingsToggle
    data-testid="appearance-scroll-pill"
    label="Use the slim scrollbar"
    checked={settings.scrollPill}
    disabled={readOnly}
    onToggle={(scrollPill) => onUpdate({ scrollPill })}
  >
    {#snippet hint()}
      A slim thumb at the document's right edge that brightens as your cursor nears it. Drag it to
      move through a long document. When off, you get your system's standard scrollbar.
    {/snippet}
  </SettingsToggle>
</SettingsSection>

<SettingsLinks
  lead="Elsewhere:"
  to={[
    "text-marks",
    "margin-cards",
    { section: "default-folder", label: "Default folder" },
  ]}
/>

<style>
  .document-text {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-4);
  }
  .text-steps {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
    margin-top: var(--tandem-space-2);
  }
  .text-step {
    min-height: 24px;
    padding: 2px 10px;
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-2);
    background: var(--tandem-surface);
    color: var(--tandem-fg);
    font: inherit;
    font-size: 11px;
    cursor: pointer;
  }
  .text-step[aria-disabled="true"] {
    cursor: not-allowed;
    opacity: 0.5;
  }
</style>
