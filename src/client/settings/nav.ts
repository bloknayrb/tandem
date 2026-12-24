import { getContext, setContext } from "svelte";
import type { SettingsSectionId, SettingsTarget } from "./destinations";

/** How something inside the Settings dialog moves the dialog. */
export interface SettingsNav {
  goTo: (target: SettingsTarget) => void;
  /** False for a section this dialog, build or computer does not have. */
  canReach: (section: SettingsSectionId) => boolean;
  /**
   * The section the user was just sent to. It is drawn even when an ordinary
   * visit would leave it out, so the jump has somewhere to land.
   */
  readonly requested: SettingsSectionId | null;
  /** Do something that takes the user off this page, once its guard allows it. */
  leave: (go: () => void) => void;
  /** Ask this first when the page is about to change. Returns its removal. */
  guardLeaving: (guard: LeaveGuard) => () => void;
}

/** True when it has asked the user, and will call `go` itself or drop it. */
export type LeaveGuard = (go: () => void) => boolean;

const KEY = Symbol("settings-nav");

export function provideSettingsNav(nav: SettingsNav): void {
  setContext(KEY, nav);
}

/** `undefined` for a page or section shown outside the dialog. */
export function settingsNav(): SettingsNav | undefined {
  return getContext<SettingsNav | undefined>(KEY);
}

/** The dialog's end of `guardLeaving`: at most one page is mounted, so one guard. */
export function createLeaveGuard() {
  let current: LeaveGuard | null = null;
  return {
    /** Whether the page asked the user first. If not, the caller goes ahead. */
    asks: (go: () => void): boolean => current?.(go) ?? false,
    guardLeaving: (guard: LeaveGuard) => {
      current = guard;
      return () => {
        if (current === guard) current = null;
      };
    },
  };
}
