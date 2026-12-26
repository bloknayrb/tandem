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
 * remembered only the second time, since it may have been the machine's.
 * A busy answer is never remembered.
 */
import type { FontAsset, FontsOutcome } from "./pmd/font-assets.js";
import { endWorker, LAYOUT_TIME_LIMIT_MS, PmdPagesError, spawnPagesWorker } from "./pmd-pages.js";
import type { PagesReply, PagesRequest } from "./pmd-pages-worker.js";

/** The rebuild needs no engine and no merge: a smaller heap than the pages worker's. */
const FONTS_HEAP_MB = 256;
const POSITIVE_MAX = 2;
export const NEGATIVE_MAX = 64;

export type FontsAnswer = FontsOutcome | { ok: false; reason: "busy" | "time" | "crashed" };

const rebuilt = new Map<string, FontsOutcome & { ok: true }>();
const refused = new Map<string, { reason: string; id?: string }>();
const failedOnce = new Map<string, true>();
let running = false;

/** Refusals a loaded machine can cause as well as the file. */
const MAYBE_MACHINE = new Set(["face-time", "file-time"]);

/** A failure that may have been the machine's: refused only the second time. */
function failedMaybe(faceSet: string, reason: string, id?: string): void {
  if (failedOnce.has(faceSet)) {
    failedOnce.delete(faceSet);
    remember(refused, faceSet, { reason, ...(id ? { id } : {}) }, NEGATIVE_MAX);
  } else remember(failedOnce, faceSet, true, NEGATIVE_MAX);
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
  const no = refused.get(faceSet);
  if (no) return { ok: false, ...no };
  if (running) return { ok: false, reason: "busy" };
  running = true;
  try {
    const out = await run(assets);
    if (!out.ok && MAYBE_MACHINE.has(out.reason)) {
      failedMaybe(faceSet, out.reason, out.id);
      return out;
    }
    if (out.ok) remember(rebuilt, faceSet, out, POSITIVE_MAX);
    else
      remember(
        refused,
        faceSet,
        { reason: out.reason, ...(out.id ? { id: out.id } : {}) },
        NEGATIVE_MAX,
      );
    failedOnce.delete(faceSet);
    return out;
  } catch (err) {
    const reason = err instanceof PmdPagesError && err.failure === "time" ? "time" : "crashed";
    if (err instanceof PmdPagesError && err.failure === "unavailable") return { ok: false, reason };
    failedMaybe(faceSet, reason);
    return { ok: false, reason };
  } finally {
    running = false;
  }
}

async function run(assets: FontAsset[]): Promise<FontsOutcome> {
  const w = spawnPagesWorker(FONTS_HEAP_MB);
  try {
    const reply = await new Promise<PagesReply>((resolve, reject) => {
      const timer = setTimeout(() => reject(new PmdPagesError("time")), LAYOUT_TIME_LIMIT_MS);
      const crashed = () => {
        clearTimeout(timer);
        reject(new PmdPagesError("crashed"));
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
