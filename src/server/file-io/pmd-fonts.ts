/**
 * A `.pmd`'s faces rebuilt for Tandem's window (ADR-063 rule 5), in a one-shot
 * worker of the pages bundle, one job at a time, like the PDF export: a face
 * that hangs HarfBuzz is ended by this job's timer and costs that worker only,
 * never the shared pages worker and every document's kept layouts.
 *
 * Answers are cached by the face set's hash (`pmd/font-assets.ts`): the last
 * two rebuilt sets, and up to `NEGATIVE_MAX` sets that failed. A refusal is the
 * file's and deterministic, so it is remembered at once; a timeout (the job's
 * own, or a rebuild budget's `face-time` / `file-time`) or a crash is
 * remembered only the second time within `FAILED_FORGET_MS`, since it may have
 * been the machine's (HarfBuzz failing to start counts); an error the rebuild
 * code throws is refused at once but only for ten minutes.
 * A busy answer is never remembered, and a second ask for the set being
 * rebuilt waits for that job instead of being told busy.
 */
import type { FontAsset, FontsOutcome } from "./pmd/font-assets.js";
import {
  deathOf,
  endWorker,
  LAYOUT_TIME_LIMIT_MS,
  PmdPagesError,
  spawnPagesWorker,
} from "./pmd-pages.js";
import type { PagesReply, PagesRequest } from "./pmd-pages-worker.js";

/** The rebuild needs no engine and no merge: a smaller heap than the pages worker's. */
const FONTS_HEAP_MB = 256;
const POSITIVE_MAX = 2;
export const NEGATIVE_MAX = 64;

/**
 * `retry`: a failure that may have been the machine's and is not remembered
 * yet, so the window should ask again rather than take it as the file's.
 */
export type FontsAnswer =
  | FontsOutcome
  | { ok: false; reason: "busy" }
  | { ok: false; reason: string; id?: string; retry: true };

const rebuilt = new Map<string, FontsOutcome & { ok: true }>();
/** `until`: a failure that may have been the machine's is refused for a while only. */
const refused = new Map<string, { reason: string; id?: string; until?: number }>();
/** When a set first failed in a way that may have been the machine's. */
const failedOnce = new Map<string, number>();
/** A second such failure counts only this long after the first: a retry under the same load is not one. */
export const FAILED_AGAIN_MS = 60_000;
/** A first such failure older than this is forgotten: the next one is a new first one. */
export const FAILED_FORGET_MS = 5 * FAILED_AGAIN_MS;
/** How long a remembered machine-like failure refuses the set. */
export const MACHINE_REFUSAL_MS = 10 * 60_000;
/** The one job running, by face set: a second ask for the same set waits for it. */
let running: { faceSet: string; job: Promise<FontsAnswer> } | null = null;

/** Refusals a loaded machine can cause as well as the file. */
const MAYBE_MACHINE = new Set(["face-time", "file-time", "layout-unavailable"]);
/**
 * An error the rebuild code threw on the file's bytes: most likely the file's,
 * but an allocation failure under memory pressure throws too, so it is refused
 * at once (no retry storm) and only for `MACHINE_REFUSAL_MS`.
 */
const REFUSED_FOR_A_WHILE = new Set(["rebuild-error"]);

/**
 * A failure that may have been the machine's: refused only when it fails
 * again at least `FAILED_AGAIN_MS` after the first time, and then only for
 * `MACHINE_REFUSAL_MS`.
 */
function failedMaybe(faceSet: string, reason: string, id?: string): FontsAnswer {
  const named = { reason, ...(id ? { id } : {}) };
  const now = Date.now();
  let first = failedOnce.get(faceSet);
  if (first !== undefined && now - first > FAILED_FORGET_MS) {
    failedOnce.delete(faceSet);
    first = undefined;
  }
  if (first !== undefined && now - first >= FAILED_AGAIN_MS) {
    failedOnce.delete(faceSet);
    remember(refused, faceSet, { ...named, until: now + MACHINE_REFUSAL_MS }, NEGATIVE_MAX);
    return { ok: false, ...named };
  }
  if (first === undefined) remember(failedOnce, faceSet, now, NEGATIVE_MAX);
  return { ok: false, ...named, retry: true };
}

function refusalRecord(out: { reason: string; id?: string }) {
  const until = REFUSED_FOR_A_WHILE.has(out.reason) ? Date.now() + MACHINE_REFUSAL_MS : undefined;
  return { reason: out.reason, ...(out.id ? { id: out.id } : {}), ...(until ? { until } : {}) };
}

/** A remembered refusal of `faceSet`, forgetting one whose time is up. */
function refusalOf(faceSet: string): { reason: string; id?: string } | null {
  const no = refused.get(faceSet);
  if (!no) return null;
  if (no.until !== undefined && Date.now() >= no.until) {
    refused.delete(faceSet);
    return null;
  }
  return { reason: no.reason, ...(no.id ? { id: no.id } : {}) };
}

function remember<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value as string);
}

/** Every asset of the set `faceSet` rebuilt, or why not. */
export async function rebuiltFonts(faceSet: string, assets: FontAsset[]): Promise<FontsAnswer> {
  const hit = rebuilt.get(faceSet);
  if (hit) {
    remember(rebuilt, faceSet, hit, POSITIVE_MAX);
    return hit;
  }
  const no = refusalOf(faceSet);
  if (no) return { ok: false, ...no };
  if (running) return running.faceSet === faceSet ? running.job : { ok: false, reason: "busy" };
  const job = rebuildOnce(faceSet, assets);
  running = { faceSet, job };
  try {
    return await job;
  } finally {
    running = null;
  }
}

async function rebuildOnce(faceSet: string, assets: FontAsset[]): Promise<FontsAnswer> {
  try {
    const out = await run(assets).catch(refusedForMemory);
    if (!out.ok && MAYBE_MACHINE.has(out.reason)) return failedMaybe(faceSet, out.reason, out.id);
    if (out.ok) remember(rebuilt, faceSet, out, POSITIVE_MAX);
    else remember(refused, faceSet, refusalRecord(out), NEGATIVE_MAX);
    failedOnce.delete(faceSet);
    return out;
  } catch (err) {
    if (err instanceof PmdPagesError && err.failure === "unavailable")
      return { ok: false, reason: "unavailable", retry: true };
    const reason = err instanceof PmdPagesError && err.failure === "time" ? "time" : "crashed";
    return failedMaybe(faceSet, reason);
  }
}

/** A rebuild that ran out of memory in a worker of its own did so on these fonts. */
function refusedForMemory(err: unknown): FontsOutcome {
  if (err instanceof PmdPagesError && err.failure === "too-large")
    return { ok: false, reason: "rebuild-error" };
  throw err;
}

async function run(assets: FontAsset[]): Promise<FontsOutcome> {
  const w = spawnPagesWorker(FONTS_HEAP_MB);
  try {
    const reply = await new Promise<PagesReply>((resolve, reject) => {
      const timer = setTimeout(() => reject(new PmdPagesError("time")), LAYOUT_TIME_LIMIT_MS);
      const crashed = (err: unknown) => {
        clearTimeout(timer);
        reject(deathOf(err));
      };
      w.once("error", crashed);
      w.once("messageerror", crashed);
      w.once("exit", crashed);
      w.on("message", (r: PagesReply) => {
        clearTimeout(timer);
        resolve(r);
      });
      const request: PagesRequest = { id: 1, kind: "fonts", assets };
      w.postMessage(request);
    });
    // An error the rebuild code threw on this file's bytes is the file's, not the machine's.
    if (!reply.ok && reply.failure === "bad-output") return { ok: false, reason: "rebuild-error" };
    if (!reply.ok || !reply.fonts) throw new PmdPagesError("crashed");
    return reply.fonts;
  } finally {
    void endWorker(w);
  }
}

/** Test seam: forget every cached answer. */
export function clearPmdFontsCache(): void {
  rebuilt.clear();
  refused.clear();
  failedOnce.clear();
}
