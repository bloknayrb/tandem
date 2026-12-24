/**
 * Settings page ids and the shapes shared by the dialog and its pages.
 *
 * No runtime imports: every page component reaches this file through the
 * dialog's re-exports, so an import here of anything that reaches a page back
 * would be a cycle.
 */
import type { Component } from "svelte";
import type { TandemSettings } from "../hooks/useTandemSettings.svelte";
import type { SettingsSectionId } from "./destinations";
import type { HelpActions } from "./help-actions.svelte";

/** Stable page ids. Callers and `settings-modal-tab-<id>` selectors rely on them. */
export const SETTINGS_TAB_IDS = {
  general: "general",
  appearance: "appearance",
  editor: "editor",
  network: "network",
  accessibility: "accessibility",
  collaboration: "collaboration",
  notifications: "notifications",
  claudeCode: "claude-code",
  models: "models",
  shortcuts: "shortcuts",
  license: "license",
  about: "about",
} as const;
export type SettingsTabId = (typeof SETTINGS_TAB_IDS)[keyof typeof SETTINGS_TAB_IDS];

/**
 * Context passed to every settings page component.
 *
 * Treat this contract as stable: new fields are optional, so a page or a test
 * that builds the context by hand keeps compiling.
 *
 * **Do not capture `$props()` into a local and then destructure**: that
 * second destructure freezes the getters at the captured snapshot. Either
 * destructure directly off `$props()` (each named local becomes its own live
 * getter) or keep the proxy as a single variable and read fields via
 * `ctx.foo` (see `feedback_svelte_getter_destructuring`).
 */
export interface SettingsTabContext {
  open: boolean;
  settings: TandemSettings;
  onUpdate: (partial: Partial<TandemSettings>) => void;
  connected: boolean;
  reconnectAttempts: number;
  /**
   * True when the settings store is forward-compat read-only
   * (`settings._readOnly`: on-disk schemaVersion is newer than this build).
   * `onUpdate` silently no-ops in that state; pages must `disabled` every
   * control that writes settings so one-way-bound checkboxes/radios don't
   * flip visually and go stale. Required (not optional) so the compiler
   * forces every context constructor to thread it.
   */
  readOnly: boolean;
  /**
   * Push a transient toast notification, for "saved" / "failed" feedback that
   * doesn't warrant a banner. Fixed strings only: never raw `err.message`
   * (path leak risk). A noop when the dialog is mounted without `notify`.
   */
  notify: (severity: "info" | "warning" | "error", message: string) => void;
  /** Changelog, documentation, license text and Replay. The dialog owns them, so one still
   * running when its page goes away can report how it ended. */
  help?: HelpActions;
  /**
   * The section the user was just sent to. A page draws that section's heading
   * even when it would leave the section out, so the jump has somewhere to land
   * and the page can say why the control is missing.
   */
  requestedSection?: SettingsSectionId | null;
}

/**
 * One page in the dialog's sidebar.
 *
 * `icon` is an SVG path `d` attribute string, rendered in a 24x24 viewBox
 * with `stroke="currentColor"`.
 */
export interface SettingsTab {
  id: string;
  label: string;
  icon: string;
  component: Component<SettingsTabContext>;
  /** The heading it is listed under. Without one it stands on its own. */
  group?: string;
}
