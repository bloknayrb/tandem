/**
 * Settings saved by the oldest versions climb the whole migration chain.
 *
 * The existing v1 case reads back only fields a later normalisation fills in
 * anyway, so breaking the v3 step left 997 settings tests green (#2631). A value
 * that only a LATE step converts is what proves the chain was walked: here
 * `editorWidthPercent: 100`, which v11→v12 turns into the "full" reading width.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CURRENT_SCHEMA_VERSION, loadSettings } from "../../src/client/hooks/useTandemSettings.js";
import { TANDEM_SETTINGS_KEY } from "../../src/shared/constants.js";
import { installLocalStorageStub } from "../helpers/local-storage-stub.js";

let store: Map<string, string>;
beforeEach(() => {
  store = installLocalStorageStub();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([1, 2, 3, 4])("settings saved at version %i reach the current version", (version) => {
  store.set(
    TANDEM_SETTINGS_KEY,
    JSON.stringify({ schemaVersion: version, editorWidthPercent: 100, textSize: "l" }),
  );
  const settings = loadSettings();
  expect(settings.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
  expect(settings.editorMeasure).toBe("full");
  expect(settings.textSize).toBe("l");
});
