/**
 * The contents of one start's two run files (#2440), both deferred until Claude
 * Code's installed-plugin lookup and the settings reads are done. The supervisor creates and checks
 * the files while the lookup is still running (about a second on Windows, longer
 * than the checks). The MCP file waits too although its content is known: it
 * holds the owner handle, which so is on disk no longer than before.
 */
import { DeferredRunFileValue, runFileText } from "./run-file-value.js";
import {
  buildRunSettings,
  collectTandemPluginKeys,
  type PluginListLookup,
  TANDEM_PLUGIN_KEY_MAX_LENGTH,
} from "./run-files.js";

export interface RunFileContents {
  mcp: DeferredRunFileValue;
  settings: DeferredRunFileValue;
  /** The whole texts the pre-spawn read-back compares with. Only after both
   *  files are written. */
  texts: () => { mcpConfigText: string; settingsText: string };
}

export function runFileContents(opts: {
  /** Never rejects. */
  installedLookup: Promise<PluginListLookup>;
  mcpValue: unknown;
  env: NodeJS.ProcessEnv;
  cwd: string;
  settingsHome: string | undefined;
}): RunFileContents {
  let settingsValue: unknown;
  // One computation both files wait for, started by whichever is ready first.
  // Lazy: with both checks refused nothing starts it, so nothing can reject
  // unobserved.
  let pending: Promise<void> | undefined;
  const settle = (): Promise<void> => {
    pending ??= (async () => {
      const installed = await opts.installedLookup;
      logPluginLookup(installed);
      const keys = await collectTandemPluginKeys({
        env: opts.env,
        cwd: opts.cwd,
        ...(opts.settingsHome !== undefined ? { home: opts.settingsHome } : {}),
        ...(installed.ok ? { installed: installed.keys } : {}),
      });
      settingsValue = buildRunSettings(keys);
    })();
    return pending;
  };
  return {
    mcp: new DeferredRunFileValue(async () => {
      await settle();
      return opts.mcpValue;
    }),
    settings: new DeferredRunFileValue(async () => {
      await settle();
      return settingsValue;
    }),
    texts: () => {
      if (settingsValue === undefined) throw new Error("the run settings were never written");
      return {
        mcpConfigText: runFileText(opts.mcpValue),
        settingsText: runFileText(settingsValue),
      };
    },
  };
}

/** One line when the lookup gave no answer, or left a Tandem id out. */
function logPluginLookup(installed: PluginListLookup): void {
  if (!installed.ok) {
    console.error(
      `[Launcher] Could not list Claude Code's installed plugins (${installed.reason}) — disabling only the Tandem plugin keys its settings files name`,
    );
  } else if (installed.dropped > 0) {
    // A count, never a key: the ids are Claude Code's, unscreened.
    console.error(
      `[Launcher] Claude Code listed ${installed.dropped} Tandem plugin id(s) over ${TANDEM_PLUGIN_KEY_MAX_LENGTH} characters — not disabling them`,
    );
  }
}
