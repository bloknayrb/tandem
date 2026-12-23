import type { SettingsTabId } from "./ids";

/**
 * Every place inside Settings that a button, link or result can point at.
 *
 * Fixed text only: no value, path, key or endpoint belongs here. A section's id
 * is stable; its page and label are what a reorganization changes.
 * `tests/client/settings-destinations.test.ts` mounts each page and fails on a
 * row with no heading, or a heading with no row.
 */
export interface SettingsSectionInfo {
  page: SettingsTabId;
  label: string;
}

export const SETTINGS_SECTIONS = {
  theme: { page: "appearance", label: "Theme" },
  "default-tab": { page: "appearance", label: "Default Tab" },
  "text-size": { page: "appearance", label: "Text Size" },
  "accent-color": { page: "appearance", label: "Accent Color" },
  spacing: { page: "appearance", label: "Spacing Density" },
  "text-marks": { page: "appearance", label: "Decorations" },

  "line-width": { page: "editor", label: "Reading Measure" },
  "editor-font": { page: "editor", label: "Editor Font" },
  "font-by-file-type": { page: "editor", label: "Default font by file type" },
  "margin-cards": { page: "editor", label: "Margin Annotations" },
  "default-folder": { page: "editor", label: "Default Save Folder" },

  "document-sync": { page: "network", label: "Connection Status" },
  "connection-details": { page: "network", label: "Transport" },
  startup: { page: "network", label: "Startup" },
  "server-advanced": { page: "network", label: "Advanced" },

  contrast: { page: "accessibility", label: "Contrast" },
  "annotation-patterns": { page: "accessibility", label: "Annotation Patterns" },

  "display-name": { page: "collaboration", label: "Display Name" },

  replies: { page: "notifications", label: "When Claude replies" },
  "reply-sound": { page: "notifications", label: "Sound" },

  "selection-delay": { page: "claude-code", label: "Selection Sensitivity" },
  "claude-folder": { page: "claude-code", label: "Claude working directory" },
  "managed-agent": { page: "claude-code", label: "Managed CLI agent" },
  "tandem-claude": { page: "claude-code", label: "Tandem's Claude" },
  "real-time-updates": { page: "claude-code", label: "Real-time updates" },

  "chat-answerer": { page: "models", label: "Who answers your chat" },
  "local-suggestions": { page: "models", label: "Local models and your document" },

  "customize-shortcuts": { page: "shortcuts", label: "Customizable" },

  "license-status": { page: "license", label: "License status" },
  "activate-license": { page: "license", label: "Activate a license" },
  "remove-license": { page: "license", label: "Remove license" },

  "app-details": { page: "about", label: "About" },
} as const satisfies Record<string, SettingsSectionInfo>;

export type SettingsSectionId = keyof typeof SETTINGS_SECTIONS;

/** Where to go in Settings. Without `section`, just the page. */
export interface SettingsTarget {
  page: string;
  section?: SettingsSectionId | null;
}

/** A target for one section; its page comes from the table above. */
export function settingsSection(section: SettingsSectionId): SettingsTarget {
  return { page: SETTINGS_SECTIONS[section].page, section };
}

/** DOM id of a section's heading, for `aria-labelledby`. */
export function sectionHeadingId(section: SettingsSectionId): string {
  return `settings-section-${section}`;
}
