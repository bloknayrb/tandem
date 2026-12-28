/**
 * A `.pmd`'s faces in Tandem's window (ADR-063 rule 5), rebuilt by the server
 * (`/api/pmd/fonts`) and loaded here only, with `new FontFace(family, bytes)`
 * under the generated family names, never `@font-face`, `data:` or `blob:`
 * (`tests/client/pmd-faces.test.ts` scans the client for those).
 *
 * Dark behind `PMD_EDIT_ON_PAGES` (rule 7): only a window whose engine is on
 * asks for faces at all, and nothing draws with them until the editing
 * surface lands.
 *
 * - A face several documents use is loaded once, and counted once against
 *   `MAX_HELD_BYTES` across every open document.
 * - Each document holds one set: acquiring again replaces it.
 * - `releasePmdFaces` runs where every close of a tab converges
 *   (`hooks/yjsSync.svelte.ts`); a face no document holds is removed.
 * - A family that arrives again with different bytes is refused: names are
 *   the source face's sha256, so that means a broken or hostile answer.
 */

import { API_PMD_FONTS } from "../../shared/api-paths.js";
import {
  PMD_EDIT_ON_PAGES,
  PMD_FACE_FAMILY,
  type PmdPagesEngine,
} from "../../shared/pmd/edit-on-pages.js";
import { API_BASE } from "./fileUpload.js";

/** Rule 5: at most this many bytes of rebuilt faces across open documents. */
export const MAX_HELD_BYTES = 64 * 1024 * 1024;
/** Longer than the server's rebuild job may take (15 s from its worker's start), with room. */
const BUSY_TRIES = 12;
const BUSY_WAIT_MS = 2000;

interface NavigatorLike {
  userAgent: string;
  userAgentData?: { brands?: { brand: string }[] };
}

/** The window's engine, named only when positively known; anything else is null. */
export function windowEngine(nav: NavigatorLike = navigator): PmdPagesEngine | null {
  const brands = nav.userAgentData?.brands?.map((b) => b.brand) ?? [];
  // Edge (and WebView2) also lists "Chromium": test it first.
  if (brands.includes("Microsoft Edge") || brands.includes("Microsoft Edge WebView2"))
    return "msedge";
  if (brands.includes("Google Chrome") || brands.includes("Chromium")) return "chromium";
  const ua = nav.userAgent;
  if (/Edg\//.test(ua)) return "msedge";
  if (/Chrome\/|Chromium\//.test(ua)) return "chromium";
  // Only Apple's WebKit (Safari, WKWebView): WebKitGTK says "X11" or "Linux".
  if (/AppleWebKit\//.test(ua) && /Macintosh|Mac OS X/.test(ua) && !/Linux|X11/.test(ua))
    return "webkit";
  return null;
}

/** Whether this window may load a file's faces at all. */
export function facesOffered(
  flags: Record<PmdPagesEngine, boolean> = PMD_EDIT_ON_PAGES,
  engine: PmdPagesEngine | null = typeof navigator === "undefined" ? null : windowEngine(),
): boolean {
  return engine !== null && flags[engine];
}

export interface FaceBytes {
  family: string;
  bytes: Uint8Array;
}

interface Held {
  face: FontFace | null;
  digest: string;
  size: number;
  holders: Set<string>;
}

interface DocSet {
  generation: number;
  faceSet: string;
  /** Asset id → family; a null-prototype object, so no asset id reads an inherited key. */
  families: Record<string, string>;
  /** False while the set loads: until then the document holds none of it. */
  loaded: boolean;
}

const held = new Map<string, Held>();
const docs = new Map<string, DocSet>();
let reserved = 0;
let generations = 0;
/**
 * Each document's latest sync: an older one's answer, arriving late, is
 * dropped, and so is one whose document closed meanwhile (release forgets it).
 */
const syncs = new Map<string, number>();
let syncCount = 0;
/** A set still loading, so a sync naming the same set waits for it rather than fetching again. */
const loading = new Map<string, { faceSet: string; done: Promise<AcquireResult> }>();
/**
 * The set last turned down for a document, not fetched again: by this window
 * (cap, bad family) for good, or by the server for `SERVER_REFUSAL_MS`, which
 * may have been the machine's (it refuses such a set for ten minutes).
 */
const turnedDown = new Map<string, { faceSet: string; until?: number }>();
const SERVER_REFUSAL_MS = 10 * 60_000;

function turnedDownSet(documentId: string): string | undefined {
  const t = turnedDown.get(documentId);
  if (t?.until !== undefined && Date.now() >= t.until) {
    turnedDown.delete(documentId);
    return undefined;
  }
  return t?.faceSet;
}

async function digestOf(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

function drop(documentId: string): void {
  for (const [family, h] of held) {
    if (!h.holders.delete(documentId) || h.holders.size > 0) continue;
    held.delete(family);
    reserved -= h.size;
    if (h.face) document.fonts.delete(h.face);
  }
  docs.delete(documentId);
}

/** Forget a closed document's faces; a face no other document holds is removed. */
export function releasePmdFaces(documentId: string): void {
  syncs.delete(documentId);
  // A close may free room under the cap: every document may try its set again.
  turnedDown.clear();
  drop(documentId);
}

/** Forget every document's faces (all tabs torn down). */
export function releaseAllPmdFaces(): void {
  syncs.clear();
  turnedDown.clear();
  for (const id of [...docs.keys()]) drop(id);
}

/** Whether `documentId` holds the set `faceSet`, every face of it still loaded. */
export function holdsFaceSet(documentId: string, faceSet: string): boolean {
  const d = docs.get(documentId);
  if (!d?.loaded || d.faceSet !== faceSet) return false;
  return Object.values(d.families).every((f) => held.get(f)?.holders.has(documentId));
}

/** The face set `documentId` holds loaded now, or null. */
export function heldFaceSet(documentId: string): string | null {
  const d = docs.get(documentId);
  return d?.loaded ? d.faceSet : null;
}

/** The family a document's asset id draws with, once its set is loaded. */
export function familyFor(documentId: string, assetId: string): string | null {
  const families = docs.get(documentId)?.families;
  return families && Object.hasOwn(families, assetId) ? families[assetId] : null;
}

/** Whether `faces` and `families` name a well-formed set: generated names, each face once. */
function wellFormed(families: Record<string, string>, faces: FaceBytes[]): boolean {
  const names = new Set(faces.map((f) => f.family));
  return (
    faces.every((f) => PMD_FACE_FAMILY.test(f.family)) &&
    names.size === faces.length &&
    Object.values(families).every((f) => names.has(f))
  );
}

/** Count `documentId` as holding `faces`, reserving the bytes of new ones; false past the cap. */
function reserve(documentId: string, faces: FaceBytes[]): boolean {
  const fresh = faces.filter((f) => !held.has(f.family));
  const size = fresh.reduce((n, f) => n + f.bytes.length, 0);
  if (reserved + size > MAX_HELD_BYTES) return false;
  for (const f of faces) {
    const h = held.get(f.family);
    if (h) h.holders.add(documentId);
    else
      held.set(f.family, {
        face: null,
        digest: "",
        size: f.bytes.length,
        holders: new Set([documentId]),
      });
  }
  reserved += size;
  return true;
}

/** Load one reserved face: "gone" when the load was overtaken, "bad" on other bytes. */
async function loadFace(f: FaceBytes, current: () => boolean): Promise<"ok" | "gone" | "bad"> {
  const digest = await digestOf(f.bytes);
  if (!current()) return "gone";
  const h = held.get(f.family);
  // Same family, other bytes: refused, and the cap stays counted at the held size.
  if (!h || h.size !== f.bytes.length) return "bad";
  if (h.digest === "") h.digest = digest;
  else if (h.digest !== digest) return "bad";
  if (h.face) return "ok";
  const face = new FontFace(f.family, f.bytes as BufferSource);
  await face.load();
  if (!current() || held.get(f.family) !== h) return "gone";
  if (!h.face) {
    h.face = face;
    document.fonts.add(face);
  }
  return "ok";
}

/**
 * Load `faces` as `documentId`'s set, replacing any set it held. False (and
 * nothing held for it) on a bad family, a family whose bytes differ from the
 * held ones, the cap, a face that fails to load, or a close meanwhile.
 */
export async function acquirePmdFaces(
  documentId: string,
  faceSet: string,
  families: Record<string, string>,
  faces: FaceBytes[],
): Promise<boolean> {
  return (await startAcquire(documentId, faceSet, families, faces)) === "loaded";
}

/** "gone": overtaken by a newer acquire, or the document closed, meanwhile. */
type AcquireResult = "loaded" | "refused" | "gone";

function startAcquire(
  documentId: string,
  faceSet: string,
  families: Record<string, string>,
  faces: FaceBytes[],
): Promise<AcquireResult> {
  const done = acquireNow(documentId, faceSet, families, faces);
  const entry = { faceSet, done };
  loading.set(documentId, entry);
  void done.finally(() => {
    if (loading.get(documentId) === entry) loading.delete(documentId);
  });
  return done;
}

/** Stop counting `documentId` as holding any family outside `keep`; a face no one holds is removed. */
function releaseExcept(documentId: string, keep: Set<string>): void {
  for (const [family, h] of held) {
    if (keep.has(family) || !h.holders.delete(documentId) || h.holders.size > 0) continue;
    held.delete(family);
    reserved -= h.size;
    if (h.face) document.fonts.delete(h.face);
  }
}

async function acquireNow(
  documentId: string,
  faceSet: string,
  families: Record<string, string>,
  faces: FaceBytes[],
): Promise<AcquireResult> {
  // Faces the new set shares with the old stay loaded; only the old set's others go.
  releaseExcept(documentId, new Set(faces.map((f) => f.family)));
  const generation = ++generations;
  docs.set(documentId, { generation, faceSet, families: Object.create(null), loaded: false });
  const current = () => docs.get(documentId)?.generation === generation;
  // Reserve the new bytes before any wait, so two loads cannot both pass the cap.
  if (!wellFormed(families, faces) || !reserve(documentId, faces)) return fail(documentId, current);
  try {
    for (const f of faces) {
      const r = await loadFace(f, current);
      if (r === "gone") return "gone";
      if (r === "bad") return fail(documentId, current);
    }
  } catch {
    return fail(documentId, current);
  }
  if (!current()) return "gone";
  docs.set(documentId, {
    generation,
    faceSet,
    families: Object.assign(Object.create(null), families),
    loaded: true,
  });
  return "loaded";
}

function fail(documentId: string, current: () => boolean): "refused" | "gone" {
  if (!current()) return "gone";
  drop(documentId);
  return "refused";
}

function fromBase64(s: string): Uint8Array | null {
  let bin: string;
  try {
    bin = atob(s);
  } catch {
    return null;
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Waits before asking again after an unavailable answer: the server may be busy with other sets. */
const AGAIN_MS = [10_000, 30_000, 60_000];

/**
 * After a new layout: bring its faces in, only where this window's engine is
 * on (rule 7), and only while `alive` (the pages session still shows the
 * document). An unavailable answer is asked again a few times, later.
 */
export function syncFacesFor(documentId: string, key: string, alive: () => boolean): void {
  if (!facesOffered()) return;
  const attempt = async (n: number): Promise<void> => {
    const result = await syncPmdFaces(documentId, key, alive);
    if (result !== "unavailable" || n >= AGAIN_MS.length) return;
    const seq = syncs.get(documentId);
    await sleep(AGAIN_MS[n]);
    // Asked again only while no newer layout's sync, close or teardown came meanwhile.
    if (alive() && syncs.get(documentId) === seq) await attempt(n + 1);
  };
  void attempt(0).catch(() => {});
}

export type FacesResult = "loaded" | "refused" | "stale" | "unavailable";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Bring `documentId`'s faces for the layout `key` into the window: nothing to
 * fetch when the document already holds (or this window already turned down)
 * the set the server names.
 */
export async function syncPmdFaces(
  documentId: string,
  key: string,
  alive: () => boolean = () => true,
): Promise<FacesResult> {
  const seq = ++syncCount;
  syncs.set(documentId, seq);
  // Closed, torn down, overtaken by a newer layout's sync, or no longer shown.
  const late = () => syncs.get(documentId) !== seq || !alive();
  const have = docs.get(documentId)?.faceSet ?? turnedDownSet(documentId) ?? "";
  let answer = await fetchFonts(documentId, key, have, late);
  if (late()) return "stale";
  if (answer.kind === "same") {
    const known = await knownSet(documentId, answer.faceSet, late);
    if (known) return known;
    answer = await fetchFonts(documentId, key, "", late);
    if (late()) return "stale";
  }
  if (answer.kind === "refused") refusedByServer(documentId, answer.faceSet, late);
  if (answer.kind !== "faces") return answer.kind === "same" ? "unavailable" : answer.kind;
  const r = await startAcquire(documentId, answer.faceSet, answer.families, answer.faces);
  if (r === "refused" && !late()) turnedDown.set(documentId, { faceSet: answer.faceSet });
  return outcome(r);
}

/** The pages go back to a picture: no older set held, and this one not asked for again for a while. */
function refusedByServer(documentId: string, faceSet: string | undefined, late: () => boolean) {
  drop(documentId);
  if (faceSet && !late())
    turnedDown.set(documentId, { faceSet, until: Date.now() + SERVER_REFUSAL_MS });
}

const outcome = (r: AcquireResult): FacesResult => (r === "gone" ? "stale" : r);

/** The outcome for a set the server says the window has, or null to fetch it. */
async function knownSet(
  documentId: string,
  faceSet: string,
  late: () => boolean,
): Promise<FacesResult | null> {
  if (holdsFaceSet(documentId, faceSet)) return "loaded";
  if (turnedDownSet(documentId) === faceSet) return "refused";
  const pending = loading.get(documentId);
  if (pending?.faceSet !== faceSet) return null;
  const r = await pending.done;
  // The sync that started the load may be overtaken: this one records the refusal.
  if (r === "refused" && !late()) turnedDown.set(documentId, { faceSet });
  return outcome(r);
}

type FontsAnswer =
  | { kind: "same"; faceSet: string }
  | { kind: "faces"; faceSet: string; families: Record<string, string>; faces: FaceBytes[] }
  | { kind: "refused"; faceSet?: string }
  | { kind: "stale" | "unavailable" };

async function fetchFonts(
  documentId: string,
  key: string,
  have: string,
  late: () => boolean,
): Promise<FontsAnswer> {
  const q = `documentId=${encodeURIComponent(documentId)}&key=${encodeURIComponent(key)}${have ? `&have=${have}` : ""}`;
  for (let tries = 0; ; tries++) {
    let res: Response;
    try {
      res = await fetch(`${API_BASE}${API_PMD_FONTS}?${q}`);
    } catch {
      return { kind: "unavailable" };
    }
    if (res.status === 409) return { kind: "stale" };
    if (res.status === 503 && res.headers.get("Retry-After") && tries + 1 < BUSY_TRIES) {
      await sleep(BUSY_WAIT_MS);
      // A closed or overtaken sync stops asking, so it holds no rebuild slot.
      if (late()) return { kind: "unavailable" };
      continue;
    }
    if (!res.ok) return { kind: "unavailable" };
    return readFonts(await res.json().catch(() => null));
  }
}

function readFonts(data: unknown): FontsAnswer {
  const d = data as {
    faceSet?: unknown;
    same?: unknown;
    refused?: unknown;
    families?: unknown;
    faces?: unknown;
  } | null;
  if (!d || typeof d !== "object") return { kind: "unavailable" };
  if (d.refused)
    return typeof d.faceSet === "string"
      ? { kind: "refused", faceSet: d.faceSet }
      : { kind: "refused" };
  if (typeof d.faceSet !== "string") return { kind: "unavailable" };
  if (d.same === true) return { kind: "same", faceSet: d.faceSet };
  if (!d.families || typeof d.families !== "object" || !Array.isArray(d.faces))
    return { kind: "unavailable" };
  const families: Record<string, string> = {};
  for (const [id, f] of Object.entries(d.families as Record<string, unknown>)) {
    if (typeof f !== "string") return { kind: "unavailable" };
    families[id] = f;
  }
  const faces = readFaces(d.faces);
  return faces ? { kind: "faces", faceSet: d.faceSet, families, faces } : { kind: "unavailable" };
}

/** Each face's family and bytes, or null on any malformed entry. */
function readFaces(list: unknown[]): FaceBytes[] | null {
  const faces: FaceBytes[] = [];
  for (const f of list as { family?: unknown; data?: unknown }[]) {
    if (typeof f?.family !== "string" || typeof f.data !== "string") return null;
    const bytes = fromBase64(f.data);
    if (!bytes) return null;
    faces.push({ family: f.family, bytes });
  }
  return faces;
}
