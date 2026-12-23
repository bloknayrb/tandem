import { getContext, setContext } from "svelte";
import type { SettingsSectionId, SettingsTarget } from "./destinations";

/** How something inside the Settings dialog moves the dialog. */
export interface SettingsNav {
  goTo: (target: SettingsTarget) => void;
  /** False for a section this dialog, build or computer does not have. */
  canReach: (section: SettingsSectionId) => boolean;
}

const KEY = Symbol("settings-nav");

export function provideSettingsNav(nav: SettingsNav): void {
  setContext(KEY, nav);
}

/** `undefined` for a page or section shown outside the dialog. */
export function settingsNav(): SettingsNav | undefined {
  return getContext<SettingsNav | undefined>(KEY);
}
