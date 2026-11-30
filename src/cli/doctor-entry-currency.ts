/**
 * `tandem doctor`'s entry-currency rows (#1610): a `tandem` or `tandem-channel`
 * MCP entry in a shape this build would write differently. The verdict is
 * `shared/integrations/entry-currency.ts`'s; this module only words the rows.
 *
 * Current and not-ours entries stay silent: the rows beside these already
 * describe them. A row's `data` and text carry enums only, never a value from
 * the entry (it holds the token and the user's paths, and the row reaches the
 * Copy Diagnostics clipboard).
 */

import { DEFAULT_MCP_PORT } from "../shared/constants.js";
import { classifyClaudeCodeTandemEntry } from "../shared/integrations/claude-code-entry.js";
import { MAX_CLIENT_CONFIG_BYTES } from "../shared/integrations/contract.js";
import {
  channelEntryCurrency,
  type EntryClient,
  type EntryCurrency,
  type EntryExpectation,
  tandemEntryCurrency,
} from "../shared/integrations/entry-currency.js";

/** What this build would write, or null when that is unknown. */
export type EntryExpectationSource = () => Promise<EntryExpectation | null>;

/** The part of `doctor.ts`'s `Recorder` these rows use. */
interface CurrencyRecorder {
  pass(msg: string): void;
  warn(msg: string, fix?: string, fields?: Record<string, unknown>): void;
}

export interface CurrencyContext {
  r: CurrencyRecorder;
  /**
   * The setup step for this install, as a clause. A thunk, called only for a
   * stale entry: it asks whether the `tandem` CLI is on PATH, a walk that
   * `makeCliAvailability` defers so a healthy machine never pays for it.
   */
  setupStep: () => string;
  entryExpectation: EntryExpectationSource;
}

/** The base URL Tandem writes: always the default port. */
const WRITTEN_MCP_BASE = `http://127.0.0.1:${DEFAULT_MCP_PORT}`;

/**
 * Said wherever the entry is one Tandem wrote: Claude Code reads it at terminal
 * start. Here rather than in `doctor.ts` because the npx row below carries it.
 */
export const RESTART_TERMINALS_NOTE =
  "Claude Code reads this entry when a terminal starts, so a terminal opened before it last " +
  "changed keeps the old one until you restart it.";

const RESTART_OPEN_TERMINALS = "Then restart any Claude Code terminal that was open.";
const CLAUDE_CODE_LABEL = "~/.claude.json";
const DESKTOP_LABEL = "the Claude Desktop config";

/**
 * The rows' context. `seam` is `RunDoctorOptions.entryExpectation`; without it
 * the expectation is imported lazily, and it never probes (see
 * `entry-expectation.ts`).
 */
export function context(
  r: CurrencyRecorder,
  setupStep: () => string,
  seam?: EntryExpectationSource,
): CurrencyContext {
  const entryExpectation =
    seam ??
    (async () => {
      try {
        const mod = await import("../server/integrations/entry-expectation.js");
        return mod.currentEntryExpectation();
      } catch {
        return null;
      }
    });
  return { r, setupStep, entryExpectation };
}

/**
 * The remedy. It makes no claim that the entry still works: the npx shapes run
 * a bare command the client must find on its PATH (the command row says so),
 * and Claude Desktop is not written a direct-HTTP entry. `sweepMaySwitch` is
 * the one case the boot sweep converges (a Desktop npx entry whose own Node and
 * bridge this build can write), and only "may": its durability gates can still
 * decline.
 */
function staleEntryRemedy(setupStep: string, sweepMaySwitch: boolean): string {
  return (
    `To replace it with the current entry: ${setupStep}. ` +
    (sweepMaySwitch
      ? "The next Tandem start may also switch it on its own."
      : "Tandem does not rewrite it on its own.")
  );
}

/**
 * The remedy for an entry in a config over `MAX_CLIENT_CONFIG_BYTES`: every
 * Tandem writer (setup, the wizard, the startup switch and repairs) refuses
 * that file unread (#1801), so prescribing one would send the user to a
 * command that changes nothing (PR #2615 review).
 */
export function oversizeRemedy(label: string): string {
  return (
    `Tandem's setup and its startup switch and repairs leave ${label} untouched while it is ` +
    `over ${MAX_CLIENT_CONFIG_BYTES / (1024 * 1024)} MiB, so none of them will replace this ` +
    "entry. Edit it by hand, or once the file is smaller, re-run doctor."
  );
}

/**
 * `reportEntryCommand`'s overrides for an oversize config, spread into its
 * remedy: empty otherwise, so the default setup remedies stand.
 */
export function oversizeCommandFixes(
  oversize: boolean,
  label: string,
): { bareCommandFix?: string; stalePathFix?: string } {
  if (!oversize) return {};
  const fix = oversizeRemedy(label);
  return { bareCommandFix: fix, stalePathFix: fix };
}

/** Warn for a stale entry; `fix` is built only then. Returns whether it warned. */
function reportStaleEntry(
  r: CurrencyRecorder,
  where: { client: EntryClient; entry: "tandem" | "tandem-channel"; label: string },
  currency: EntryCurrency,
  fix: () => string,
  message?: string,
): boolean {
  if (currency.kind !== "stale") return false;
  r.warn(
    message ??
      `${where.entry} in ${where.label} is an entry an older Tandem wrote (stale: ${currency.fields.join(", ")})`,
    fix(),
    { client: where.client, entry: where.entry, fields: [...currency.fields] },
  );
  return true;
}

/**
 * An `npx` entry for Tandem in `~/.claude.json` (review H2, #1610). Tandem never
 * wrote one there; it is usually a hand-copy of the plugin's manifest. It is a
 * warn only where this build would write its bridge instead; otherwise, and for
 * one carrying env Tandem does not write, it stays the pass it always was.
 */
export async function reportClaudeCodeNpxEntry(
  ctx: CurrencyContext,
  entry: unknown,
  oversize: boolean,
): Promise<void> {
  const exp = await ctx.entryExpectation();
  const reported =
    exp !== null &&
    reportStaleEntry(
      ctx.r,
      { client: "claude-code", entry: "tandem", label: CLAUDE_CODE_LABEL },
      tandemEntryCurrency("claude-code", entry, exp),
      () =>
        oversize
          ? oversizeRemedy(CLAUDE_CODE_LABEL)
          : `${staleEntryRemedy(ctx.setupStep(), false)} ${RESTART_OPEN_TERMINALS}`,
      "tandem in ~/.claude.json is an npx entry; this build writes its bridge for Claude Code",
    );
  if (!reported) {
    ctx.r.pass(
      "tandem registered in ~/.claude.json (through Tandem's bridge, started by npx). " +
        RESTART_TERMINALS_NOTE,
    );
  }
}

/**
 * A `tandem-channel` entry's currency. Never stale today
 * (`channelEntryCurrency`); called so a future shape change reports.
 */
export function reportChannelEntryCurrency(
  ctx: CurrencyContext,
  client: EntryClient,
  entry: unknown,
  oversize: boolean,
  restartNote = RESTART_OPEN_TERMINALS,
): void {
  const label = client === "claude-code" ? CLAUDE_CODE_LABEL : DESKTOP_LABEL;
  reportStaleEntry(
    ctx.r,
    { client, entry: "tandem-channel", label },
    channelEntryCurrency(entry),
    () =>
      oversize
        ? oversizeRemedy(label)
        : `${staleEntryRemedy(ctx.setupStep(), false)} ${restartNote}`,
  );
}

/**
 * The Claude Desktop entries' currency, from the config `config` the desktop
 * check already read. Called after that check's command row, so an entry that
 * cannot start is named first. The expectation is loaded only for the two
 * `tandem` shapes whose answer depends on it, so a config holding the current
 * bridge never imports `entry-expectation.js` (nor, through it, `apply.js`).
 */
export async function reportDesktopEntriesCurrency(
  ctx: CurrencyContext,
  config: unknown,
  restartNote: string,
  oversize: boolean,
): Promise<void> {
  const servers = (config as { mcpServers?: Record<string, unknown> }).mcpServers ?? {};
  const entry = servers.tandem;
  const shape = classifyClaudeCodeTandemEntry(entry, WRITTEN_MCP_BASE).kind;
  const exp =
    shape === "npx-bridge" || shape === "tandem-http" ? await ctx.entryExpectation() : null;
  if (exp !== null) {
    const currency = tandemEntryCurrency("claude-desktop", entry, exp);
    const sweepMaySwitch =
      shape === "npx-bridge" && currency.kind === "stale" && currency.fields.includes("transport");
    reportStaleEntry(
      ctx.r,
      { client: "claude-desktop", entry: "tandem", label: DESKTOP_LABEL },
      currency,
      () =>
        oversize
          ? oversizeRemedy(DESKTOP_LABEL)
          : `${staleEntryRemedy(ctx.setupStep(), sweepMaySwitch)} ${restartNote}`,
    );
  }
  if (servers["tandem-channel"] !== undefined) {
    const channel = servers["tandem-channel"];
    reportChannelEntryCurrency(ctx, "claude-desktop", channel, oversize, restartNote);
  }
}
