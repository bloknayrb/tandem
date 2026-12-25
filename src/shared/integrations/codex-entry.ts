import { isDeepStrictEqual } from "node:util";

import { parse } from "smol-toml";

import {
  CODEX_READ_TOOLS,
  CODEX_REPLY_TOOLS,
  codexApprovalLines,
  codexEntryLines,
} from "./codex-entry-lines.js";
import type { CodexHandEdit, CodexPermissions } from "./contract.js";

/**
 * Read and edit Tandem's entry in the text of Codex's `config.toml`. Pure: no
 * file access, so the server's writer and `tandem doctor` share one meaning.
 *
 * The file is the user's, with their comments and other servers' keys in it:
 * - An edit splices the text, so everything outside Tandem's tables stays
 *   byte for byte.
 * - An edit is returned only once parsing the result shows exactly the intended
 *   change. TOML spells one table many ways; a spelling the splice does not
 *   know ends in a refusal, never in a wrong file.
 * - `smol-toml` quotes source lines in its error messages, so no parser error
 *   leaves this module.
 */

type TomlTable = Record<string, unknown>;

const SERVERS = "mcp_servers";
const NAME = "tandem";

export type CodexConfigText =
  | { state: "ok"; text: string; root: TomlTable }
  | { state: "malformed" };

/** What an edit produced. `manual`: Tandem can't make it, so the user has to. */
export type CodexEdit =
  | { outcome: "changed"; text: string; root: TomlTable }
  | { outcome: "unchanged" }
  | { outcome: "manual" };

export interface CodexEntryState extends CodexPermissions {
  /** `unusable`: neither an address nor a command, so Codex won't start. */
  transport: "http" | "command" | "unusable";
  url?: string;
  /** `enabled = false`: Codex has the entry but won't connect. */
  disabled: boolean;
}

function isTable(value: unknown): value is TomlTable {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date)
  );
}

function parseToml(text: string): TomlTable | null {
  try {
    return parse(text.replace(/^\uFEFF/, ""), { integersAsBigInt: true });
  } catch {
    return null;
  }
}

/** Decode and parse a whole `config.toml`. Bytes that are not UTF-8 are refused
 * rather than replaced, because an edit would write the replacements back. */
export function readCodexConfigText(bytes: Uint8Array): CodexConfigText {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { state: "malformed" };
  }
  const root = parseToml(text);
  return root === null ? { state: "malformed" } : { state: "ok", text, root };
}

function rawEntry(root: TomlTable): unknown {
  const servers = root[SERVERS];
  return isTable(servers) ? servers[NAME] : undefined;
}

const stringsIn = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : undefined;

/** Tandem's entry as Codex would act on it, or `undefined` when there is none. */
export function codexEntryState(root: TomlTable): CodexEntryState | undefined {
  const raw = rawEntry(root);
  if (raw === undefined) return undefined;
  const entry = isTable(raw) ? raw : {};
  const tools = isTable(entry.tools) ? entry.tools : {};
  const settingsOf = (tool: string): TomlTable => {
    const own = tools[tool];
    return isTable(own) ? own : {};
  };
  const modeOf = (tool: string): unknown =>
    settingsOf(tool).approval_mode ?? entry.default_tools_approval_mode;
  const approved = (tool: string): boolean => modeOf(tool) === "approve";
  const asksToRead = (tool: string): boolean =>
    modeOf(tool) === "prompt" || modeOf(tool) === "writes";
  const allowed = stringsIn(entry.enabled_tools);
  const blocked = stringsIn(entry.disabled_tools) ?? [];
  const isHidden = (tool: string): boolean =>
    (allowed !== undefined && !allowed.includes(tool)) ||
    blocked.includes(tool) ||
    settingsOf(tool).enabled === false;
  const url = typeof entry.url === "string" ? entry.url : undefined;
  return {
    transport: url !== undefined ? "http" : entry.command !== undefined ? "command" : "unusable",
    ...(url !== undefined ? { url } : {}),
    disabled: entry.enabled === false,
    asksBefore: [
      ...CODEX_READ_TOOLS.filter(asksToRead),
      ...CODEX_REPLY_TOOLS.filter((tool) => !approved(tool)),
    ],
    hidden: [...CODEX_READ_TOOLS, ...CODEX_REPLY_TOOLS].filter(isHidden),
    editsWithoutAsking: approved("tandem_edit") && !isHidden("tandem_edit"),
  };
}

/** The port of an address some Tandem on this computer had, so one that is
 * Tandem's to update. `undefined` for any other address. */
export function tandemUrlPort(url: string): number | undefined {
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?\/mcp\/?$/i.exec(url);
  return match ? Number(match[1] ?? 80) : undefined;
}

interface Line {
  start: number;
  /** Past the line break. */
  end: number;
  text: string;
  /** Set on a table header. Empty for an array-of-tables header. */
  header?: string[];
}

/** The key path of a `[a."b".c]` line. The parser reads it, so quoting is right. */
function headerPath(line: string): string[] | undefined {
  if (!/^\s*\[/.test(line)) return undefined;
  let table: unknown = parseToml(line);
  if (table === null) return undefined;
  const keys: string[] = [];
  while (isTable(table)) {
    const [key] = Object.keys(table);
    if (key === undefined) return keys;
    keys.push(key);
    table = table[key];
  }
  return [];
}

function linesOf(text: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline + 1;
    const line = text.slice(start, end).replace(/\r?\n$/, "");
    const header = headerPath(line.replace(/^\uFEFF/, ""));
    lines.push({ start, end, text: line, ...(header ? { header } : {}) });
    start = end;
  }
  return lines;
}

const isTandemHeader = (line: Line): boolean =>
  line.header?.[0] === SERVERS && line.header[1] === NAME;

const lineBreakOf = (text: string): string => (/\r?\n/.exec(text)?.[0] === "\r\n" ? "\r\n" : "\n");

/** `next`, only if it parses to `before` with exactly `change` made to it. */
function proven(before: string, next: string, change: (root: TomlTable) => void): CodexEdit {
  const expected = parseToml(before);
  const actual = parseToml(next);
  if (expected === null || actual === null) return { outcome: "manual" };
  change(expected);
  return isDeepStrictEqual(actual, expected)
    ? { outcome: "changed", text: next, root: actual }
    : { outcome: "manual" };
}

function addEntry(text: string, url: string): CodexEdit {
  const eol = lineBreakOf(text);
  const block = codexEntryLines(url).replaceAll("\n", eol);
  const isEmpty = text.replace(/^\uFEFF/, "") === "";
  const gap = isEmpty ? "" : text.endsWith("\n") ? eol : eol + eol;
  return proven(text, text + gap + block, (root) => {
    const added = parseToml(codexEntryLines(url))?.[SERVERS] as TomlTable;
    const servers = root[SERVERS];
    if (isTable(servers)) servers[NAME] = added[NAME];
    else root[SERVERS] = added;
  });
}

const URL_LINE = /^(\s*(?:url|"url"|'url')\s*=\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*')/;

function updateUrl(text: string, url: string): CodexEdit {
  const lines = linesOf(text);
  const at = lines.findIndex((line) => isTandemHeader(line) && line.header?.length === 2);
  if (at === -1) return { outcome: "manual" };
  for (const line of lines.slice(at + 1)) {
    if (line.header) break;
    const match = URL_LINE.exec(line.text);
    if (!match) continue;
    const next =
      text.slice(0, line.start) +
      match[1] +
      JSON.stringify(url) +
      text.slice(line.start + match[0].length);
    return proven(text, next, (root) => {
      (rawEntry(root) as TomlTable).url = url;
    });
  }
  return { outcome: "manual" };
}

/** Add Tandem's entry, or correct the address of one that is there. Nothing
 * else in an existing entry changes: it is the user's arrangement. */
export function setCodexEntry(config: { text: string; root: TomlTable }, url: string): CodexEdit {
  const state = codexEntryState(config.root);
  if (state === undefined) return addEntry(config.text, url);
  const port = state.url === undefined ? undefined : tandemUrlPort(state.url);
  if (port === undefined) return { outcome: "manual" };
  // `localhost` for 127.0.0.1 reaches the same Tandem, so it is left as written.
  return port === tandemUrlPort(url) ? { outcome: "unchanged" } : updateUrl(config.text, url);
}

/** What is left for the user to do by hand. `blocked`: Tandem can't connect
 * Codex until they have. Advice to add lines is given only if they fit. */
export function codexHandEdit(
  config: { text: string; root: TomlTable },
  url: string,
  canWrite: boolean,
): { blocked: boolean; how: CodexHandEdit } | undefined {
  const { outcome } = setCodexEntry(config, url);
  const state = codexEntryState(config.root);
  if (state === undefined && outcome === "manual") return { blocked: true, how: "add-inline" };
  const blocked = outcome === "manual" || (outcome === "changed" && !canWrite);
  if (blocked) return { blocked, how: state === undefined ? "add" : "start-over" };
  if (state === undefined || state.asksBefore.length === 0) return undefined;
  const pasted = parseToml(`${config.text}\n${codexApprovalLines(state.asksBefore)}`);
  return { blocked, how: pasted === null ? "start-over" : "approve" };
}

const isBlankOrComment = (line: Line): boolean => /^\s*(?:#.*)?$/.test(line.text);

/** Where Tandem's tables are. A run ends at its last setting, so the comments
 * above the next table stay with it; the blank line before a run goes. */
function tandemSpans(lines: Line[]): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    if (!isTandemHeader(lines[i])) continue;
    const first = i;
    while (i + 1 < lines.length && (!lines[i + 1].header || isTandemHeader(lines[i + 1]))) i++;
    let last = i;
    while (last > first && isBlankOrComment(lines[last])) last--;
    const above = lines[first - 1];
    const start = above?.text.trim() === "" ? above.start : lines[first].start;
    spans.push({ start, end: lines[last].end });
  }
  return spans;
}

/** Take out Tandem's entry and everything under it. */
export function removeCodexEntry(config: { text: string; root: TomlTable }): CodexEdit {
  if (rawEntry(config.root) === undefined) return { outcome: "unchanged" };
  let next = config.text;
  for (const { start, end } of tandemSpans(linesOf(config.text)).reverse()) {
    next = next.slice(0, start) + next.slice(end);
  }
  const serversLeft = parseToml(next)?.[SERVERS] !== undefined;
  return proven(config.text, next, (root) => {
    const servers = root[SERVERS] as TomlTable;
    delete servers[NAME];
    // `[mcp_servers.tandem]` alone implied the parent, which goes with it.
    if (!serversLeft && Object.keys(servers).length === 0) delete root[SERVERS];
  });
}
