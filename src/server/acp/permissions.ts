import { randomUUID } from "node:crypto";

import type {
  AcpPermissionDiffView,
  AcpPermissionOptionKind,
  AcpPermissionOptionView,
  AcpPermissionRequestView,
} from "../../shared/acp/contract.js";
import type { AcpRequestPermissionParams, AcpSessionUpdateParams } from "./protocol.js";

/**
 * In-memory ACP permission broker (ADR-060 D6).
 *
 * Security invariants:
 * - Server-generated `randomUUID()` request keys (never trusts `toolCallId` as key).
 * - Rejects/auto-cancels any request whose `sessionId !== activeSessionId`.
 * - Freezes an immutable receipt snapshot at arrival merged with a bounded
 *   `toolCalls` cache (`MAX_TOOL_CALL_CACHE = 200`); subsequent `tool_call_update`
 *   notifications NEVER mutate a pending permission card (TOCTOU defense).
 * - Scrubs bidirectional override & ASCII control characters on every rendered
 *   field (`title`, `locations`, `commandPreview`, `diffs`).
 * - Omits `allow_always` in v1 (ADR-060 D6): only `allow_once`, `reject_once`,
 *   and `reject_always` are surfaced, and UI labels come solely from `kind`.
 * - Single-use resolution + mandatory timeout resolving `{ outcome: "cancelled" }`.
 */

export const DEFAULT_PERMISSION_TIMEOUT_MS = 120_000;
const MAX_TOOL_CALL_CACHE = 200;
const MAX_PREVIEW_CHARS = 2_000;
const MAX_DIFF_CHARS = 16_000;
const MAX_TITLE_CHARS = 240;

// Bidi overrides/isolates + C0/DEL control chars (preserving \n and \t for diffs/commands).
// biome-ignore lint/suspicious/noControlCharactersInRegex: deliberate security scrub of control/bidi chars
const BIDI_AND_CONTROL_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: deliberate single-line control scrub
const SINGLE_LINE_CONTROL_RE =
  /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;

export function scrubDisplayText(input: string, maxLen: number, multiline = false): string {
  const re = multiline ? BIDI_AND_CONTROL_RE : SINGLE_LINE_CONTROL_RE;
  const cleaned = input.replace(re, "");
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

export type AcpPermissionWireResult =
  | { outcome: { outcome: "selected"; optionId: string } }
  | { outcome: { outcome: "cancelled" } };

export type PermissionDecideOutcome =
  | { ok: true; requestId: string }
  | { ok: false; code: "PERMISSION_NOT_FOUND" | "INVALID_OPTION" };

interface CachedToolCall {
  title?: string;
  kind?: string;
  commandPreview?: string;
  locations: string[];
  diffs: AcpPermissionDiffView[];
}

interface PendingEntry {
  view: AcpPermissionRequestView;
  validOptionIds: Map<string, AcpPermissionOptionKind>;
  resolve: (result: AcpPermissionWireResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface AcpPermissionBroker {
  noteToolCallUpdate(params: AcpSessionUpdateParams): void;
  clearToolCallCache(): void;
  requestPermission(
    params: AcpRequestPermissionParams,
    activeSessionId: string | null,
  ): Promise<AcpPermissionWireResult>;
  listPending(): AcpPermissionRequestView[];
  pendingCount(): number;
  decide(
    requestId: string,
    outcome: "selected" | "cancelled",
    optionId?: string,
  ): PermissionDecideOutcome;
  /** Inspect the option kind before deciding (used for licence check on allow_*). */
  getOptionKind(requestId: string, optionId: string): AcpPermissionOptionKind | undefined;
  cancelAll(): void;
  subscribe(cb: (pending: AcpPermissionRequestView[]) => void): () => void;
}

function extractCommandPreview(rawInput: unknown): string | undefined {
  if (typeof rawInput === "string" && rawInput.trim().length > 0) {
    return scrubDisplayText(rawInput, MAX_PREVIEW_CHARS, true);
  }
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return undefined;
  const rec = rawInput as Record<string, unknown>;
  for (const key of ["command", "cmd", "script", "path", "filePath", "file_path", "url"]) {
    if (typeof rec[key] === "string" && (rec[key] as string).trim().length > 0) {
      return scrubDisplayText(rec[key] as string, MAX_PREVIEW_CHARS, true);
    }
  }
  try {
    const serialized = JSON.stringify(rawInput, null, 2);
    if (serialized && serialized !== "{}") {
      return scrubDisplayText(serialized, MAX_PREVIEW_CHARS, true);
    }
  } catch {
    // ignore unserializable input
  }
  return undefined;
}

function extractDiffs(
  content: AcpRequestPermissionParams["toolCall"]["content"] | undefined,
): AcpPermissionDiffView[] {
  if (!Array.isArray(content)) return [];
  const diffs: AcpPermissionDiffView[] = [];
  for (const block of content) {
    if (block.type !== "diff") continue;
    diffs.push({
      ...(typeof block.path === "string"
        ? { path: scrubDisplayText(block.path, MAX_TITLE_CHARS) }
        : {}),
      ...(typeof block.oldText === "string"
        ? { oldText: scrubDisplayText(block.oldText, MAX_DIFF_CHARS, true) }
        : {}),
      ...(typeof block.newText === "string"
        ? { newText: scrubDisplayText(block.newText, MAX_DIFF_CHARS, true) }
        : {}),
    });
  }
  return diffs;
}

function extractLocations(locations: Array<{ path: string; line?: number }> | undefined): string[] {
  if (!Array.isArray(locations)) return [];
  return locations.slice(0, 20).map((loc) => {
    const cleanPath = scrubDisplayText(loc.path, MAX_TITLE_CHARS);
    return typeof loc.line === "number" ? `${cleanPath}:${loc.line}` : cleanPath;
  });
}

function mapAllowedOptionKind(kind: string): AcpPermissionOptionKind | null {
  // ADR-060 D6: deliberately omit `allow_always` in v1.
  if (kind === "allow_once") return "allow_once";
  if (kind === "reject_once") return "reject_once";
  if (kind === "reject_always") return "reject_always";
  return null;
}

const MAX_PENDING_PERMISSIONS = 32;

/** The cached call with one update laid over it: a field the update lacks stays. */
function mergeToolCall(
  prev: CachedToolCall | undefined,
  u: AcpSessionUpdateParams["update"],
): CachedToolCall {
  const locations = extractLocations(u.locations);
  const blocks = Array.isArray(u.content) ? u.content : u.content ? [u.content] : undefined;
  const diffs = extractDiffs(blocks);
  return {
    title: typeof u.title === "string" ? scrubDisplayText(u.title, MAX_TITLE_CHARS) : prev?.title,
    kind: typeof u.kind === "string" ? scrubDisplayText(u.kind, 64) : prev?.kind,
    commandPreview: extractCommandPreview(u.rawInput) ?? prev?.commandPreview,
    locations: locations.length > 0 ? locations : (prev?.locations ?? []),
    diffs: diffs.length > 0 ? diffs : (prev?.diffs ?? []),
  };
}

function offeredOptions(raw: AcpRequestPermissionParams["options"]): {
  options: AcpPermissionOptionView[];
  validOptionIds: Map<string, AcpPermissionOptionKind>;
} {
  const validOptionIds = new Map<string, AcpPermissionOptionKind>();
  for (const opt of raw) {
    const kind = mapAllowedOptionKind(opt.kind);
    if (kind !== null && !validOptionIds.has(opt.optionId)) validOptionIds.set(opt.optionId, kind);
  }
  const options = [...validOptionIds].map(([optionId, kind]) => ({ optionId, kind }));
  return { options, validOptionIds };
}

/** Deeply frozen receipt snapshot: later tool_call_update events cannot mutate it. */
function receiptView(
  tc: AcpRequestPermissionParams["toolCall"],
  cached: CachedToolCall | undefined,
  request: Pick<AcpPermissionRequestView, "requestId" | "options" | "createdAt" | "expiresAt">,
): AcpPermissionRequestView {
  const { kind, commandPreview, ...shown } = receiptFields(tc, cached);
  return Object.freeze({
    ...request,
    toolCallId: scrubDisplayText(tc.toolCallId, 128),
    title: shown.title,
    ...(kind ? { toolKind: kind } : {}),
    ...(commandPreview ? { commandPreview } : {}),
    locations: Object.freeze([...shown.locations]) as string[],
    diffs: Object.freeze(
      shown.diffs.map((d) => Object.freeze({ ...d })),
    ) as AcpPermissionDiffView[],
    options: Object.freeze(
      request.options.map((o) => Object.freeze({ ...o })),
    ) as AcpPermissionOptionView[],
  });
}

/** What the request itself says, falling back to what earlier updates said. */
function receiptFields(
  tc: AcpRequestPermissionParams["toolCall"],
  cached: CachedToolCall = { locations: [], diffs: [] },
): CachedToolCall & { title: string } {
  return {
    title: scrubDisplayText(tc.title ?? cached.title ?? "Tool action requested", MAX_TITLE_CHARS),
    kind: tc.kind ? scrubDisplayText(tc.kind, 64) : cached.kind,
    commandPreview: extractCommandPreview(tc.rawInput) ?? cached.commandPreview,
    locations: tc.locations?.length ? extractLocations(tc.locations) : cached.locations,
    diffs: tc.content?.length ? extractDiffs(tc.content) : cached.diffs,
  };
}

export function createAcpPermissionBroker(opts?: {
  timeoutMs?: number;
  now?: () => number;
}): AcpPermissionBroker {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
  const now = opts?.now ?? (() => Date.now());
  const toolCalls = new Map<string, CachedToolCall>();
  const pending = new Map<string, PendingEntry>();
  const listeners = new Set<(items: AcpPermissionRequestView[]) => void>();

  const emitChange = (): void => {
    const snapshot = listPending();
    for (const cb of listeners) {
      try {
        cb(snapshot);
      } catch (err) {
        console.error("[Tandem][ACP] permission subscriber error:", err);
      }
    }
  };

  const listPending = (): AcpPermissionRequestView[] =>
    [...pending.values()].map((entry) => entry.view);

  const noteToolCallUpdate = (params: AcpSessionUpdateParams): void => {
    const u = params.update;
    if (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update") return;
    if (!u.toolCallId) return;
    const merged = mergeToolCall(toolCalls.get(u.toolCallId), u);
    // Delete first, so the call moves to the newest end of the bounded cache.
    toolCalls.delete(u.toolCallId);
    toolCalls.set(u.toolCallId, merged);
    while (toolCalls.size > MAX_TOOL_CALL_CACHE) {
      const oldest = toolCalls.keys().next().value;
      if (oldest !== undefined) toolCalls.delete(oldest);
      else break;
    }
  };

  const requestPermission = (
    params: AcpRequestPermissionParams,
    activeSessionId: string | null,
  ): Promise<AcpPermissionWireResult> => {
    const { options, validOptionIds } = offeredOptions(params.options);
    if (
      activeSessionId === null ||
      params.sessionId !== activeSessionId ||
      pending.size >= MAX_PENDING_PERMISSIONS ||
      options.length === 0
    ) {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }

    const requestId = randomUUID();
    const createdAt = now();
    const view = receiptView(params.toolCall, toolCalls.get(params.toolCall.toolCallId), {
      requestId,
      options,
      createdAt,
      expiresAt: createdAt + timeoutMs,
    });

    return new Promise<AcpPermissionWireResult>((resolve) => {
      const timer = setTimeout(() => {
        if (!pending.delete(requestId)) return;
        emitChange();
        resolve({ outcome: { outcome: "cancelled" } });
      }, timeoutMs);
      timer.unref?.();

      pending.set(requestId, { view, validOptionIds, resolve, timer });
      emitChange();
    });
  };

  const getOptionKind = (
    requestId: string,
    optionId: string,
  ): AcpPermissionOptionKind | undefined => pending.get(requestId)?.validOptionIds.get(optionId);

  const decide = (
    requestId: string,
    outcome: "selected" | "cancelled",
    optionId?: string,
  ): PermissionDecideOutcome => {
    const entry = pending.get(requestId);
    if (!entry) return { ok: false, code: "PERMISSION_NOT_FOUND" };
    if (outcome === "selected") {
      if (!optionId || !entry.validOptionIds.has(optionId)) {
        return { ok: false, code: "INVALID_OPTION" };
      }
      pending.delete(requestId);
      clearTimeout(entry.timer);
      emitChange();
      entry.resolve({ outcome: { outcome: "selected", optionId } });
      return { ok: true, requestId };
    }
    pending.delete(requestId);
    clearTimeout(entry.timer);
    emitChange();
    entry.resolve({ outcome: { outcome: "cancelled" } });
    return { ok: true, requestId };
  };

  const cancelAll = (): void => {
    if (pending.size === 0) return;
    const entries = [...pending.values()];
    pending.clear();
    emitChange();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.resolve({ outcome: { outcome: "cancelled" } });
    }
  };

  const subscribe = (cb: (items: AcpPermissionRequestView[]) => void): (() => void) => {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  };

  return {
    noteToolCallUpdate,
    clearToolCallCache: () => toolCalls.clear(),
    requestPermission,
    listPending,
    pendingCount: () => pending.size,
    decide,
    getOptionKind,
    cancelAll,
    subscribe,
  };
}
