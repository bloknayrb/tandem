import type { ThemePreference } from "../hooks/useTandemSettings.svelte";
import { consoleAvailable } from "./console-unlock.svelte";

type ThemeOption = { readonly value: ThemePreference; readonly label: string };

const MENU_OPTIONS: readonly ThemeOption[] = [
  { value: "system", label: "Match system" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "warm", label: "Warm" },
];
const MENU_OPTIONS_WITH_CONSOLE: readonly ThemeOption[] = [
  ...MENU_OPTIONS,
  { value: "console", label: "Console" },
];

const SETTINGS_VALUES: readonly ThemePreference[] = ["light", "warm", "dark", "system"];
const SETTINGS_VALUES_WITH_CONSOLE: readonly ThemePreference[] = [...SETTINGS_VALUES, "console"];

/**
 * The brand menu's Color scheme swatches: the four standard schemes, plus
 * Console once it is unlocked (or already chosen). Reads reactive state, so
 * call it from the template, not once at script init.
 */
export function brandMenuThemeOptions(theme: ThemePreference): readonly ThemeOption[] {
  return consoleAvailable(theme) ? MENU_OPTIONS_WITH_CONSOLE : MENU_OPTIONS;
}

/** Settings › Appearance order, with Console appended once available. */
export function settingsThemeValues(theme: ThemePreference): readonly ThemePreference[] {
  return consoleAvailable(theme) ? SETTINGS_VALUES_WITH_CONSOLE : SETTINGS_VALUES;
}
