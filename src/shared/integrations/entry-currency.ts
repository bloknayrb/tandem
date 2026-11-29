/**
 * Is an existing `tandem` / `tandem-channel` MCP entry one THIS build would
 * write differently (#1610)?
 *
 * An entry an older Tandem wrote keeps working, or keeps half-working, after an
 * upgrade: the boot sweep repairs dead paths and migrates one exact shape, and
 * nothing else rewrites a config on its own. This answers, for `tandem doctor`
 * (and so `tandem_diagnostics` and Copy Diagnostics), whether an entry is
 * - `current`: what this build would write, or a shape it would not replace
 *   (it prefers it, or what it would write instead is worse);
 * - `stale`: a shape Tandem wrote that this build would write differently,
 *   naming WHICH part (`transport`, `npx-version`);
 * - `not-ours`: anything else — a hand-edit, a moved port, a foreign entry.
 *   Those are the existing doctor rows' business and are never re-applied.
 *
 * **The result carries enums only.** The entry it reads holds a bearer token
 * and the user's paths, and the answer reaches public issues through Copy
 * Diagnostics: every result is built fresh from literals here, never spread from
 * the classifier (whose shapes carry the token and the command), and no value
 * from the entry — not even the pinned npx version — appears in it. For the
 * same reason this module never logs.
 *
 * **Total.** It runs on whatever JSON a config file holds; any input it cannot
 * read as Tandem's answers `not-ours`, and a throw (a hostile getter, a Proxy)
 * does too.
 *
 * Dependency-free and string-only like its sibling leaves: no filesystem, no
 * build-time define. What "this build would write" is passed in as an
 * {@link EntryExpectation}, which `entry-expectation.ts#currentEntryExpectation`
 * builds from the writer's own predicates. `tests/server/integrations/entry-currency-writer-pin.test.ts`
 * is the tracked criterion that the two agree: every shape `buildMcpEntries`
 * emits must read `current` here, so a new writer shape fails it until this
 * module learns the shape.
 */

import { isOlderSemver } from "../semver-order.js";
import {
  classifyClaudeCodeTandemEntry,
  hasOnlyTandemEnvKeys,
  isAbsolutePath,
  isPlainObject,
  STDIO_ENTRY_ENV_KEYS,
} from "./claude-code-entry.js";
import { isValidNodeBinary } from "./node-binary-name.js";
import { npxStdioSpecVersion, UNKNOWN_CLI_VERSION } from "./npx-entry-spec.js";

export type EntryClient = "claude-code" | "claude-desktop";

/** Which part of a Tandem-written entry this build would write differently. */
export type StaleEntryField = "transport" | "npx-version";

export type EntryCurrency =
  | { kind: "current" }
  | { kind: "stale"; fields: StaleEntryField[] }
  | { kind: "not-ours" };

/** What this build writes — see `server/integrations/entry-expectation.ts`. */
export interface EntryExpectation {
  /** The MCP base URL Tandem writes (`http://127.0.0.1:<default port>`), without `/mcp`. */
  mcpBase: string;
  /** Would this process write Claude Code's bridge entry (`claudeCodeBridgeVerdict() === "bridge"`)? */
  claudeCodeBridgeWritable: boolean;
  /** Which stdio shape the writer emits for Claude Desktop (`stdio-entry-facts.ts#stdioTierFor`). */
  desktopStdio: "node-bridge" | "npx";
  /** The version the writer pins in an npx spec. */
  npxSpecVersion: string;
}

const current = (): EntryCurrency => ({ kind: "current" });
const notOurs = (): EntryCurrency => ({ kind: "not-ours" });
const stale = (field: StaleEntryField): EntryCurrency => ({ kind: "stale", fields: [field] });

/** Is the `tandem` entry `entry`, in `client`'s config, what this build writes? */
export function tandemEntryCurrency(
  client: EntryClient,
  entry: unknown,
  exp: EntryExpectation,
): EntryCurrency {
  try {
    return evaluateTandemEntry(client, entry, exp);
  } catch {
    return notOurs();
  }
}

function evaluateTandemEntry(
  client: EntryClient,
  entry: unknown,
  exp: EntryExpectation,
): EntryCurrency {
  const shape = classifyClaudeCodeTandemEntry(entry, exp.mcpBase).kind;
  // The preferred tier is never stale: a doctor whose verdict is "unprobed",
  // or a checkout with no bridge bundle, would otherwise ask the user to
  // replace a working bridge with the shape it fell back to.
  if (shape === "bridge") return current();
  if (shape === "other") return notOurs();
  if (shape === "tandem-http") {
    // Claude Desktop is always written stdio; Claude Code only when the bridge
    // is writable here.
    return client === "claude-desktop" || exp.claudeCodeBridgeWritable
      ? stale("transport")
      : current();
  }
  return npxEntryCurrency(client, entry as Record<string, unknown>, exp);
}

/** The `npx-bridge` arm of {@link evaluateTandemEntry}. */
function npxEntryCurrency(
  client: EntryClient,
  entry: Record<string, unknown>,
  exp: EntryExpectation,
): EntryCurrency {
  // Only Tandem's env keys (the boot sweep's GATE 2), else it is someone's edit.
  const env = entry.env;
  if (!hasOnlyTandemEnvKeys(env)) return notOurs();
  if (client === "claude-code") {
    // Tandem never wrote npx here (`apply.ts`'s GATE 1): this is a plugin
    // hand-copy or a `claude mcp add`, so a URL may be absent. It runs Tandem's
    // bridge through npx, so it is stale only where this build would write the
    // bridge; replacing it with direct HTTP would lose session attribution.
    if (!isOwnUrlOrAbsent(env, exp.mcpBase)) return notOurs();
    return exp.claudeCodeBridgeWritable ? stale("transport") : current();
  }
  // Claude Desktop: the sweep's GATE 3 exactly. Tandem's desktop writer always
  // sets its own URL, so a missing one is not an entry it wrote.
  if (
    env === undefined ||
    (env as Record<string, unknown>)[STDIO_ENTRY_ENV_KEYS.url] !== exp.mcpBase
  ) {
    return notOurs();
  }
  if (exp.desktopStdio === "node-bridge") return stale("transport");
  const pin = npxStdioSpecVersion(entry.args);
  return isBehindPin(pin, exp.npxSpecVersion) ? stale("npx-version") : current();
}

/** `env` (already screened by `hasOnlyTandemEnvKeys`) has no URL, or the one Tandem writes. */
function isOwnUrlOrAbsent(env: unknown, mcpBase: string): boolean {
  if (env === undefined) return true;
  const url = (env as Record<string, unknown>)[STDIO_ENTRY_ENV_KEYS.url];
  return url === undefined || url === mcpBase;
}

/**
 * Is an npx pin behind the version this build pins? Unpinned counts (the writer
 * pins now). Forward only: a pin NEWER than this build — a checkout older than
 * the install that wrote the entry — is not a downgrade to suggest. An unknown
 * build version states no expectation.
 */
function isBehindPin(pin: string | null, buildVersion: string): boolean {
  if (pin === null || buildVersion === UNKNOWN_CLI_VERSION) return false;
  if (!/^\d+\.\d+\.\d+/.test(buildVersion)) return false;
  return pin === "" || isOlderSemver(pin, buildVersion);
}

/** The channel shim's script, matched on its trailing segments, separator-agnostic. */
const CHANNEL_SCRIPT_RE = /[/\\]dist[/\\]channel[/\\]index\.js$/;

/**
 * Is a `tandem-channel` entry the shape this build writes: an absolute Node
 * running `dist/channel/index.js`, with only Tandem's env keys? Nothing is
 * stale for the channel today; this exists so the writer pin covers its shape
 * and a future change to it shows up.
 */
export function channelEntryCurrency(entry: unknown): EntryCurrency {
  try {
    if (!isPlainObject(entry)) return notOurs();
    const { command, args, env } = entry;
    const ours =
      typeof command === "string" &&
      isAbsolutePath(command) &&
      isValidNodeBinary(command) &&
      Array.isArray(args) &&
      args.length === 1 &&
      typeof args[0] === "string" &&
      CHANNEL_SCRIPT_RE.test(args[0]) &&
      hasOnlyTandemEnvKeys(env);
    return ours ? current() : notOurs();
  } catch {
    return notOurs();
  }
}
