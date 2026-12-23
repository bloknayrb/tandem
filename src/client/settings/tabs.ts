import { BYO_MODELS_ENABLED } from "../../shared/constants";
import AccessibilitySettings from "../components/AccessibilitySettings.svelte";
import AppearanceSettings from "../components/AppearanceSettings.svelte";
import EditorSettings from "../components/EditorSettings.svelte";
import NetworkSettings from "../components/NetworkSettings.svelte";
import SettingsAboutTab from "../components/settings-tabs/SettingsAboutTab.svelte";
import SettingsClaudeCodeTab from "../components/settings-tabs/SettingsClaudeCodeTab.svelte";
import SettingsCollaborationTab from "../components/settings-tabs/SettingsCollaborationTab.svelte";
import SettingsGeneralTab from "../components/settings-tabs/SettingsGeneralTab.svelte";
import SettingsLicenseTab from "../components/settings-tabs/SettingsLicenseTab.svelte";
import SettingsModelsTab from "../components/settings-tabs/SettingsModelsTab.svelte";
import SettingsNotificationsTab from "../components/settings-tabs/SettingsNotificationsTab.svelte";
import SettingsShortcutsTab from "../components/settings-tabs/SettingsShortcutsTab.svelte";
import { SETTINGS_TAB_IDS, type SettingsTab } from "./ids";

/**
 * The stock pages, in sidebar order. Only the dialog imports this file: it
 * reaches every page component, so anything a page imports must not.
 */
export const DEFAULT_SETTINGS_TABS: SettingsTab[] = [
  {
    id: "general",
    label: "General",
    icon: "M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4",
    component: SettingsGeneralTab,
    group: "Preferences",
  },
  {
    id: "appearance",
    label: "Appearance",
    icon: "M12 3v2M12 19v2M5 12H3M21 12h-2M6.3 6.3 4.9 4.9M19.1 19.1l-1.4-1.4M6.3 17.7l-1.4 1.4M19.1 4.9l-1.4 1.4M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z",
    component: AppearanceSettings,
    group: "Preferences",
  },
  {
    id: "editor",
    label: "Editor",
    icon: "M4 4h11M4 9h16M4 14h11M4 19h16",
    component: EditorSettings,
    group: "Preferences",
  },
  {
    id: "collaboration",
    label: "Panels & annotations",
    icon: "M17 21v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2M10 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM21 21v-2a4 4 0 0 0-3-3.87M16 3.13A4 4 0 0 1 16 11",
    component: SettingsCollaborationTab,
    group: "Preferences",
  },
  {
    id: "accessibility",
    label: "Accessibility",
    icon: "M12 3a2 2 0 1 1 0 4 2 2 0 0 1 0-4ZM4 9h16M9 9v5l-2 7M15 9v5l2 7M9 14h6",
    component: AccessibilitySettings,
    group: "Preferences",
  },
  {
    id: "notifications",
    label: "Notifications",
    icon: "M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0",
    component: SettingsNotificationsTab,
    group: "Preferences",
  },
  {
    id: "shortcuts",
    label: "Shortcuts",
    icon: "M3 7h2v2H3V7Zm0 4h2v2H3v-2Zm0 4h2v2H3v-2Zm4-8h2v2H7V7Zm0 4h2v2H7v-2Zm0 4h10v2H7v-2Zm4-8h10v2H11V7Zm0 4h6v2h-6v-2Zm8 0h2v2h-2v-2Z",
    component: SettingsShortcutsTab,
    group: "Preferences",
  },
  {
    id: "claude-code",
    label: "AI Assistant",
    icon: "M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z",
    component: SettingsClaudeCodeTab,
    group: "AI",
  },
  {
    id: "models",
    // CPU/chip glyph — distinct from the AI Assistant sparkle to differentiate
    // "providers Tandem calls out to" from "MCP clients connecting in".
    label: "Models & chat",
    icon: "M4 4h16v16H4V4Zm5-3v3M15 1v3M9 20v3M15 20v3M1 9h3M1 15h3M20 9h3M20 15h3M8 8h8v8H8V8Z",
    component: SettingsModelsTab,
    group: "AI",
  },
  {
    id: "network",
    label: "Server",
    icon: "M3 12h18M3 12a9 9 0 0 1 18 0M3 12a9 9 0 0 0 18 0M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18",
    component: NetworkSettings,
    group: "System & help",
  },
  {
    id: "license",
    label: "License",
    icon: "M6 10h12v10H6V10Zm2 0V7a4 4 0 0 1 8 0v3",
    component: SettingsLicenseTab,
    group: "System & help",
  },
  {
    id: "about",
    label: "Help & about",
    icon: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 4v6m0 4h.01",
    component: SettingsAboutTab,
    group: "System & help",
  },
  // The Models & chat page (local models, #1123) shows only while BYO_MODELS_ENABLED
  // is on, which it is from v0.32.0. Filtered out rather than omitted from the
  // literal so the entry stays co-located with its siblings.
].filter((tab) => tab.id !== SETTINGS_TAB_IDS.models || BYO_MODELS_ENABLED);
