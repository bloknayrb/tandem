import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type {
  AcpPermissionOptionKind,
  AcpPermissionRequestView,
  AcpPermissionsListResponse,
} from "../../shared/acp/contract.js";
import {
  type AcpGatedTool,
  argumentsDigest,
  grantAcpTicket,
  isAcpGatedTool,
  isAcpPreapprovedTool,
} from "../sessions/acp-tool-gate.js";
import type { AcpAskedCall, AcpCall } from "./adapters/types.js";
import type { AcpCallNews } from "./call-book.js";
import { type AcpCallView, describeCall, visibleText } from "./permission-view.js";
import type { AcpRequestPermissionParams } from "./protocol.js";

/**
 * The managed agent's permission cards (ADR-060 D6).
 *
 * - Only a Tandem tool that needs the user's OK raises one. Any other request
 *   is refused without asking.
 * - One card at a time, and the clock runs only while it is up.
 * - What a card shows never changes under the user. The one exception fills in
 *   a card that had nothing to show yet, which had no Allow: 1.x asks before it
 *   has sent the call's arguments. A later change refuses the call.
 * - An Allow must carry the digest of what was shown, and it grants one ticket
 *   for exactly that call. Without the ticket Tandem refuses the call itself,
 *   whatever the agent believes it was allowed.
 */

export const PERMISSION_TIMEOUT_MS = 120_000;
const MAX_WAITING = 32;
const MAX_TITLE_CHARS = 240;

export type AcpPermissionAnswer =
  | { outcome: { outcome: "selected"; optionId: string } }
  | { outcome: { outcome: "cancelled" } };

export const CANCELLED: AcpPermissionAnswer = { outcome: { outcome: "cancelled" } };

export type AcpDecision =
  | { ok: true; requestId: string }
  | { ok: false; code: "PERMISSION_NOT_FOUND" | "INVALID_OPTION" };

/** The run a request came in on. */
export interface AcpRequestRun {
  serial: number;
  sessionId: string;
}

/** A request in Tandem's words, with what is known of the call it is about. */
export interface AcpAsk {
  asked: AcpAskedCall;
  known: AcpCall | undefined;
  /** This agent asks for every tool, also those that need no card. */
  asksForEverything?: boolean;
}

type Arguments = Record<string, unknown>;

interface Card {
  readonly requestId: string;
  readonly serial: number;
  readonly toolCallId: string;
  readonly tool: AcpGatedTool;
  readonly agentTitle?: string;
  readonly options: ReadonlyMap<string, AcpPermissionOptionKind>;
  readonly answer: (answer: AcpPermissionAnswer) => void;
  args: Arguments | undefined;
  call: AcpCallView;
  shown?: { createdAt: number; expiresAt: number; timer: ReturnType<typeof setTimeout> };
}

export interface AcpPermissionBroker {
  noteToolCall(news: AcpCallNews): void;
  request(
    params: AcpRequestPermissionParams,
    ask: AcpAsk,
    run: AcpRequestRun,
  ): Promise<AcpPermissionAnswer>;
  list(): AcpPermissionsListResponse;
  count(): number;
  optionKind(requestId: string, optionId: string): AcpPermissionOptionKind | undefined;
  allow(requestId: string, optionId: string, digest: string | undefined): AcpDecision;
  deny(requestId: string): AcpDecision;
  /** The turn is over or being cancelled: nothing left to ask. */
  cancelAll(): void;
  subscribe(cb: () => void): () => void;
}

/** The offered options we know, or null when they do not form a real choice. */
function readOptions(
  offered: AcpRequestPermissionParams["options"],
): Map<string, AcpPermissionOptionKind> | null {
  const ids = new Set(offered.map((o) => o.optionId));
  if (ids.size !== offered.length) return null;
  const known = new Map<string, AcpPermissionOptionKind>();
  for (const { optionId, kind } of offered) {
    // `allow_always` is left out: the agent would save it in its own config.
    if (kind === "allow_once" || kind === "reject_once" || kind === "reject_always") {
      known.set(optionId, kind);
    }
  }
  return [...known.values()].includes("allow_once") ? known : null;
}

function allowance(options: ReadonlyMap<string, AcpPermissionOptionKind>): AcpPermissionAnswer {
  const allow = [...options].find(([, kind]) => kind === "allow_once");
  return allow ? { outcome: { outcome: "selected", optionId: allow[0] } } : CANCELLED;
}

function rejection(options: AcpRequestPermissionParams["options"]): AcpPermissionAnswer {
  const reject = options.find((o) => o.kind === "reject_once");
  return reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : CANCELLED;
}

export function createAcpPermissionBroker(opts: { timeoutMs?: number } = {}): AcpPermissionBroker {
  const timeoutMs = opts.timeoutMs ?? PERMISSION_TIMEOUT_MS;
  /** In order; the first is the one on screen. */
  let cards: Card[] = [];
  const listeners = new Set<() => void>();

  const changed = (): void => {
    showFirst();
    for (const cb of listeners) cb();
  };

  const settle = (card: Card, answer: AcpPermissionAnswer): void => {
    cards = cards.filter((c) => c !== card);
    clearTimeout(card.shown?.timer);
    card.answer(answer);
    changed();
  };

  const refuse = (card: Card): void => {
    const reject = [...card.options].find(([, kind]) => kind === "reject_once");
    settle(card, reject ? { outcome: { outcome: "selected", optionId: reject[0] } } : CANCELLED);
  };

  const showFirst = (): void => {
    const card = cards[0];
    if (!card || card.shown) return;
    const createdAt = Date.now();
    const timer = setTimeout(() => refuse(card), timeoutMs);
    // It may have waited behind a card whose call has since changed the text,
    // or opened the document this one names.
    if (card.call.blocked !== "details-disagree") card.call = describeCall(card.tool, card.args);
    card.shown = { createdAt, expiresAt: createdAt + timeoutMs, timer };
  };

  const view = (card: Card): AcpPermissionRequestView => ({
    requestId: card.requestId,
    tool: card.tool,
    ...card.call,
    ...(card.agentTitle ? { agentTitle: card.agentTitle } : {}),
    options: [...card.options].map(([optionId, kind]) => ({ optionId, kind })),
    createdAt: card.shown?.createdAt ?? 0,
    expiresAt: card.shown?.expiresAt ?? 0,
  });

  const noteToolCall = ({ id, call: { tool, args } }: AcpCallNews): void => {
    for (const card of cards.filter((c) => c.toolCallId === id)) {
      if (tool !== card.tool) refuse(card);
      else if (!args) continue;
      else if (card.call.blocked === "waiting-for-details") {
        card.args = args;
        card.call = describeCall(card.tool, args);
        changed();
      } else if (card.call.digest !== argumentsDigest(args)) {
        refuse(card);
      }
    }
  };

  const describe = (
    tool: AcpGatedTool,
    stated: Arguments | undefined,
    announced: Arguments | undefined,
  ): Pick<Card, "args" | "call"> => {
    const args = stated ?? announced;
    const call = describeCall(tool, args);
    const disagree = stated && announced && argumentsDigest(stated) !== argumentsDigest(announced);
    return { args, call: disagree ? { ...call, blocked: "details-disagree" } : call };
  };

  const request = (
    params: AcpRequestPermissionParams,
    { asked, known, asksForEverything }: AcpAsk,
    run: AcpRequestRun,
  ): Promise<AcpPermissionAnswer> => {
    const { toolCall } = params;
    if (params.sessionId !== run.sessionId) return Promise.resolve(CANCELLED);
    const { tool } = asked;
    const options = readOptions(params.options);
    if (asksForEverything && tool && options && isAcpPreapprovedTool(tool)) {
      return Promise.resolve(allowance(options));
    }
    if (!tool || !isAcpGatedTool(tool) || !options || cards.length >= MAX_WAITING) {
      return Promise.resolve(rejection(params.options));
    }
    return new Promise((answer) => {
      const title = toolCall.title && visibleText(toolCall.title).slice(0, MAX_TITLE_CHARS);
      cards.push({
        requestId: randomUUID(),
        serial: run.serial,
        toolCallId: toolCall.toolCallId,
        tool,
        ...(title ? { agentTitle: title } : {}),
        options,
        answer,
        ...describe(tool, asked.args, known?.args),
      });
      changed();
    });
  };

  /** Only the card on screen can be answered. */
  const onScreen = (requestId: string): Card | undefined =>
    cards[0]?.requestId === requestId ? cards[0] : undefined;

  return {
    noteToolCall,
    request,
    list: () => ({
      pending: cards.slice(0, 1).map(view),
      waiting: Math.max(0, cards.length - 1),
    }),
    count: () => cards.length,
    optionKind: (requestId, optionId) => onScreen(requestId)?.options.get(optionId),
    allow: (requestId, optionId, digest) => {
      const card = onScreen(requestId);
      if (!card) return { ok: false, code: "PERMISSION_NOT_FOUND" };
      if (
        card.options.get(optionId) !== "allow_once" ||
        card.call.blocked ||
        digest !== card.call.digest
      ) {
        return { ok: false, code: "INVALID_OPTION" };
      }
      // Looked up again: the document may have been closed, or the comment
      // edited, since the card was drawn. Then it no longer says what happens.
      const { serial, tool, args, call } = card;
      const stillTrue = (): boolean => isDeepStrictEqual(describeCall(tool, args), call);
      if (!stillTrue()) {
        refuse(card);
        return { ok: false, code: "PERMISSION_NOT_FOUND" };
      }
      grantAcpTicket({ serial, tool, digest: call.digest, stillTrue });
      settle(card, { outcome: { outcome: "selected", optionId } });
      return { ok: true, requestId };
    },
    deny: (requestId) => {
      const card = onScreen(requestId);
      if (!card) return { ok: false, code: "PERMISSION_NOT_FOUND" };
      refuse(card);
      return { ok: true, requestId };
    },
    cancelAll: () => {
      const open = cards;
      cards = [];
      for (const card of open) {
        clearTimeout(card.shown?.timer);
        card.answer(CANCELLED);
      }
      if (open.length > 0) changed();
    },
    subscribe: (cb) => {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
  };
}
