import {
  API_DOCUMENT_RAW,
  API_DOCUMENT_RELOAD,
  API_PMD_SOURCE,
  API_PMD_SOURCE_CHECK,
} from "../../shared/api-paths.js";
import { DOCUMENT_CHANGED, type MarkdownSource } from "../../shared/markdown-source.js";
import type { SourceCheck } from "../../shared/pmd/source-check.js";
import { API_BASE } from "../utils/fileUpload.js";
import { type Clash, mergeSource } from "../utils/merge-source.js";
import { type SyncState, waitForSync } from "../utils/wait-for-sync.js";

/**
 * What a source view asks the server, and how its edits meet a document that
 * changed meanwhile. Apart from the view, so that it is tested without one.
 */

/** Unapplied source text, with the text it was made from and which version that was. */
export interface SourceDraft {
  text: string;
  base: MarkdownSource;
  /** Set while the text is a merge the user has not applied yet. */
  review?: SourceReview;
  /** Set when it could not be applied until a question about the file was answered. */
  kept?: boolean;
}

/** Whose drafts hold something the document doesn't. A merge under review need not. */
export function unappliedDrafts(drafts: ReadonlyMap<string, SourceDraft>): Set<string> {
  const differs = ({ text, base }: SourceDraft): boolean => text !== base.markdown;
  return new Set([...drafts].filter(([, draft]) => differs(draft)).map(([id]) => id));
}

/** A merge put in the box for the user to look at, rather than applied unseen. */
export interface SourceReview {
  /** The places both sides changed. None when only the merge's shape is in doubt. */
  clashes: Clash[];
  /** Whose text the box has in those places. */
  prefer: "mine" | "theirs";
  /** The whole text either way, each as the box last had it. */
  merged: { mine: string; theirs: string };
  /** The text both sides started from. */
  from: string;
}

export type Applied =
  | { kind: "applied"; source: MarkdownSource; merged: boolean }
  | { kind: "review"; draft: SourceDraft }
  /** The view was closed before an answer that asked for more. */
  | { kind: "gone" };

/** A refusal, with the server's label for it. */
export class SourceError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** How often a document may change under an apply before the user is told to wait. */
const MAX_TRIES = 3;

/** `fetch`, saying in words that nothing answered: its own error text is "Failed to fetch". */
async function askServer(path: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(`${API_BASE}${path}`, init);
  } catch {
    throw new SourceError("Tandem's server isn't answering.");
  }
}

function asSource(body: Record<string, unknown>): MarkdownSource | null {
  const { markdown, revision } = body;
  return typeof markdown === "string" && typeof revision === "string"
    ? { markdown, revision }
    : null;
}

/** The answer's body, `{}` when it is not an object. */
async function bodyOf(res: Response): Promise<Record<string, unknown>> {
  const body: unknown = await res.json().catch(() => null);
  return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
}

function refusal(res: Response, body: Record<string, unknown>): SourceError {
  const message = typeof body.message === "string" ? body.message : res.statusText;
  return new SourceError(message, typeof body.error === "string" ? body.error : undefined);
}

/** Where a document's source is read and applied. A `.pmd` is applied without being saved. */
const sourceRoutes = (format: string) =>
  format === "pmd"
    ? { read: API_PMD_SOURCE, apply: API_PMD_SOURCE }
    : { read: API_DOCUMENT_RAW, apply: API_DOCUMENT_RELOAD };

const postJson = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/** What stops a `.pmd` with this text from having pages, or null when that can't be told now. */
export async function checkSource(
  documentId: string,
  markdown: string,
  signal: AbortSignal,
): Promise<SourceCheck | null> {
  try {
    const res = await fetch(`${API_BASE}${API_PMD_SOURCE_CHECK}`, {
      ...postJson({ documentId, markdown }),
      signal,
    });
    const check = (await bodyOf(res)) as Partial<SourceCheck>;
    return res.ok && Array.isArray(check.problems) && !check.unchecked
      ? (check as SourceCheck)
      : null;
  } catch {
    return null;
  }
}

/** The document's source as the server has it now. */
export async function loadSource(documentId: string, format = "md"): Promise<MarkdownSource> {
  const { read } = sourceRoutes(format);
  const res = await askServer(`${read}?documentId=${encodeURIComponent(documentId)}`);
  const body = await bodyOf(res);
  const source = res.ok ? asSource(body) : null;
  if (!source) throw refusal(res, body);
  return source;
}

/** Applies not answered yet, by document: a view opened meanwhile holds the same draft. */
const applying = new Map<string, Promise<Applied>>();

/** What an earlier view of this document, closed since, is still applying: `null` if it came to nothing. */
export async function appliedMeanwhile(documentId: string): Promise<MarkdownSource | null> {
  const result = await applying.get(documentId)?.catch(() => null);
  return result?.kind === "applied" ? result.source : null;
}

export const isApplying = (documentId: string): boolean => applying.has(documentId);

/**
 * Put a draft into the document. When the document has changed since the draft's
 * base, the server refuses and says how it reads now; the two are merged and
 * sent again, unless both changed the same lines or the merge may read
 * differently from either, which the user decides. Throws {@link SourceError}
 * with nothing applied.
 */
export async function applySource(
  documentId: string,
  draft: SourceDraft,
  provider: SyncState,
  isGone: () => boolean,
  format = "md",
): Promise<Applied> {
  const answer = send(documentId, draft, provider, isGone, sourceRoutes(format).apply);
  applying.set(documentId, answer);
  try {
    return await answer;
  } finally {
    if (applying.get(documentId) === answer) applying.delete(documentId);
  }
}

async function send(
  documentId: string,
  draft: SourceDraft,
  provider: SyncState,
  isGone: () => boolean,
  route: string,
): Promise<Applied> {
  // An edit of this window's that arrived after the text went in would be lost.
  if (!(await waitForSync(provider))) {
    throw new SourceError(
      "Some of your earlier edits haven't reached Tandem's server yet. Nothing was applied. Try again in a moment.",
    );
  }
  let { text, base } = draft;
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const res = await askServer(
      route,
      postJson({ documentId, markdown: text, revision: base.revision }),
    );
    const body = await bodyOf(res);
    const source = asSource(body);
    if (res.ok && source) return { kind: "applied", source, merged: attempt > 0 };
    // Only this refusal, of the several 409s: the others changed nothing to merge.
    if (res.ok || !source || body.error !== DOCUMENT_CHANGED) throw refusal(res, body);
    if (isGone()) return { kind: "gone" };

    const { mine, theirs, clashes, reshapes } = mergeSource(base.markdown, text, source.markdown);
    if (clashes.length > 0 || reshapes) {
      const merged = { mine, theirs };
      const review: SourceReview = { clashes, prefer: "mine", merged, from: base.markdown };
      return { kind: "review", draft: { text: mine, base: source, review } };
    }
    text = mine;
    base = source;
  }
  throw new SourceError(
    "This document keeps changing. Nothing was applied, and your text is still here. Try again in a moment.",
  );
}

/**
 * The draft with the other side's text in the clashing places. What was typed
 * elsewhere since goes along; what was typed in those places stays with the side
 * it was typed on, and is there again on switching back.
 */
export function switchSide(draft: SourceDraft, review: SourceReview): SourceDraft {
  const prefer = review.prefer === "mine" ? "theirs" : "mine";
  const before = review.merged[review.prefer];
  const after = review.merged[prefer];
  const text = draft.text === before ? after : mergeSource(before, draft.text, after).theirs;
  const merged =
    prefer === "mine" ? { mine: text, theirs: draft.text } : { mine: draft.text, theirs: text };
  // As they read now; typing can have made the two alike, and then there is none to show.
  const now = mergeSource(review.from, merged.mine, merged.theirs).clashes;
  const clashes = now.length > 0 ? now : review.clashes;
  return { ...draft, text, review: { ...review, clashes, prefer, merged } };
}
