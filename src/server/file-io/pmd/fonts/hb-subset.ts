/**
 * HarfBuzz's subsetter, as WebAssembly, for the one job the font rebuild
 * gives it (ADR-063 rule 5): parsing GSUB, GPOS and GDEF into HarfBuzz's own
 * model and serializing them again. Every other table it would write is
 * dropped; Tandem writes those itself (`rebuild.ts`), and Tandem's walker
 * (`layout.ts`) checks and cleans the three it keeps.
 *
 * The module is `vendor/harfbuzz-subset/` (harfbuzzjs 1.6.4, hashed in
 * `pin.json`). It imports nothing and its memory cannot grow past
 * `pin.memoryPages` (checked here at load), so a parser bug stays inside a
 * 65 MiB sandbox with nothing to call. One instance serves one file's faces
 * (`freshInstance`) and is also replaced after any failed call: a trap or an
 * allocation failure is a refused face, never a crash. A call that hangs is not interrupted here; the
 * pages worker's per-request timer ends the worker.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { FontRefusal, refuse } from "./sfnt.js";

/** `hb_subset_flags_t` bits at the pin (hb-subset.h). */
export const HB_SUBSET_FLAGS = {
  NO_HINTING: 0x0001,
  RETAIN_GIDS: 0x0002,
  NOTDEF_OUTLINE: 0x0040,
  NO_PRUNE_UNICODE_RANGES: 0x0100,
} as const;

/**
 * The flag word: hinting dropped, glyph ids kept (so the engine's record of a
 * rebuilt face names the same glyphs), and nothing passed through or named.
 */
export const SUBSET_FLAGS =
  HB_SUBSET_FLAGS.NO_HINTING |
  HB_SUBSET_FLAGS.RETAIN_GIDS |
  HB_SUBSET_FLAGS.NOTDEF_OUTLINE |
  HB_SUBSET_FLAGS.NO_PRUNE_UNICODE_RANGES;

/** `hb_subset_sets_t`: the set of table tags to drop. */
const SETS_DROP_TABLE_TAG = 3;
const MEMORY_MODE_READONLY = 1;

/** The tables HarfBuzz is asked to emit; `maxp` only to check its glyph count. */
const KEPT = new Set(["GSUB", "GPOS", "GDEF", "maxp"]);

/** The WebAssembly global, typed for what is used here (the server's lib has no DOM). */
interface WasmMemory {
  readonly buffer: ArrayBuffer;
  grow(pages: number): number;
}
interface HbModule {
  readonly __hbModule?: never;
}
const wasm = (
  globalThis as unknown as {
    WebAssembly: {
      Module: (new (bytes: Uint8Array) => HbModule) & { imports(m: HbModule): unknown[] };
      Instance: new (m: HbModule, imports: object) => { exports: unknown };
    };
  }
).WebAssembly;

const EXPORTS = [
  "malloc",
  "free",
  "hb_blob_create",
  "hb_blob_destroy",
  "hb_blob_get_length",
  "hb_blob_get_data",
  "hb_face_create",
  "hb_face_destroy",
  "hb_face_reference_blob",
  "hb_set_add",
  "hb_subset_input_create_or_fail",
  "hb_subset_input_destroy",
  "hb_subset_input_keep_everything",
  "hb_subset_input_set_flags",
  "hb_subset_input_get_flags",
  "hb_subset_input_set",
  "hb_subset_or_fail",
] as const satisfies readonly Exclude<keyof Exports, "memory">[];

interface Exports {
  memory: WasmMemory;
  malloc(size: number): number;
  free(ptr: number): void;
  hb_blob_create(data: number, length: number, mode: number, user: number, destroy: number): number;
  hb_blob_destroy(blob: number): void;
  hb_blob_get_length(blob: number): number;
  hb_blob_get_data(blob: number, length: number): number;
  hb_face_create(blob: number, index: number): number;
  hb_face_destroy(face: number): void;
  hb_face_reference_blob(face: number): number;
  hb_set_add(set: number, value: number): void;
  hb_subset_input_create_or_fail(): number;
  hb_subset_input_destroy(input: number): void;
  hb_subset_input_keep_everything(input: number): void;
  hb_subset_input_set_flags(input: number, flags: number): void;
  hb_subset_input_get_flags(input: number): number;
  hb_subset_input_set(input: number, which: number): number;
  hb_subset_or_fail(face: number, input: number): number;
}

interface Pin {
  sha256: string;
  memoryPages: number;
}

function vendorDir(): URL {
  return import.meta.url.endsWith(".ts")
    ? new URL("../../../../../vendor/harfbuzz-subset/", import.meta.url)
    : new URL("./harfbuzz-subset/", import.meta.url);
}

let compiled: { module: HbModule; pin: Pin } | null = null;
let instance: Exports | null = null;

/** The vendored module, checked against its pin and compiled once. */
function load(): { module: HbModule; pin: Pin } {
  if (compiled) return compiled;
  const { pin, bytes } = readVendored();
  if (createHash("sha256").update(bytes).digest("hex") !== pin.sha256) {
    refuse("layout-unavailable", "hash");
  }
  const module = new wasm.Module(bytes);
  if (wasm.Module.imports(module).length !== 0) refuse("layout-unavailable", "imports");
  compiled = { module, pin };
  return compiled;
}

/** The module and its pin from disk; a missing or unreadable file is Tandem's fault, not the face's. */
function readVendored(): { pin: Pin; bytes: Buffer } {
  const dir = vendorDir();
  try {
    return {
      pin: JSON.parse(readFileSync(fileURLToPath(new URL("pin.json", dir)), "utf8")) as Pin,
      bytes: readFileSync(fileURLToPath(new URL("harfbuzz-subset.wasm", dir))),
    };
  } catch {
    return refuse("layout-unavailable", "unreadable");
  }
}

/** A live instance whose memory is already at its pinned maximum. */
function current(): Exports {
  if (instance) return instance;
  const { module, pin } = load();
  const x = new wasm.Instance(module, {}).exports as unknown as Exports;
  // A module without an export the rebuild calls is Tandem's fault: refuse
  // here, before a call would throw and read as the face's.
  for (const name of EXPORTS) {
    if (typeof x[name] !== "function") refuse("layout-unavailable", `export ${name}`);
  }
  if (x.memory.buffer.byteLength !== pin.memoryPages * 65536)
    refuse("layout-unavailable", "memory");
  let grew = true;
  try {
    x.memory.grow(1);
  } catch {
    grew = false;
  }
  if (grew) refuse("layout-unavailable", "memory can grow");
  instance = x;
  return x;
}

function tagValue(tag: string): number {
  return (
    ((tag.charCodeAt(0) << 24) |
      (tag.charCodeAt(1) << 16) |
      (tag.charCodeAt(2) << 8) |
      tag.charCodeAt(3)) >>>
    0
  );
}

/**
 * HarfBuzz's re-serialization of `face`'s layout tables (and `maxp`), as an
 * sfnt. `tags` are the face's table tags, all dropped but `KEPT`. Refuses
 * when HarfBuzz fails, traps or runs out of memory; the instance is then
 * replaced before the next call.
 */
export function subsetLayout(face: Uint8Array, tags: Iterable<string>): Uint8Array {
  let x: Exports;
  try {
    x = current();
  } catch (e) {
    // Compiling or starting the module failed (memory not reserved, an
    // export missing): Tandem's or the runtime's fault, not the face's.
    instance = null;
    if (e instanceof FontRefusal) throw e;
    return refuse("layout-unavailable", e instanceof Error ? e.name : "unknown");
  }
  try {
    return run(x, face, tags);
  } catch (e) {
    instance = null;
    if (e instanceof FontRefusal) throw e;
    // A trap (RuntimeError), or a JS error from a bad pointer: the face is refused.
    return refuse("layout-subset-failed", e instanceof Error ? e.name : "unknown");
  }
}

function run(x: Exports, face: Uint8Array, tags: Iterable<string>): Uint8Array {
  const ptr = x.malloc(face.length);
  if (ptr === 0) refuse("layout-memory");
  const handles = { blob: 0, face: 0, input: 0, out: 0, outBlob: 0 };
  let failed = true;
  try {
    new Uint8Array(x.memory.buffer).set(face, ptr);
    handles.blob = x.hb_blob_create(ptr, face.length, MEMORY_MODE_READONLY, 0, 0);
    handles.face = x.hb_face_create(handles.blob, 0);
    handles.input = x.hb_subset_input_create_or_fail();
    if (handles.input === 0) refuse("layout-memory");
    x.hb_subset_input_keep_everything(handles.input);
    x.hb_subset_input_set_flags(handles.input, SUBSET_FLAGS);
    if (x.hb_subset_input_get_flags(handles.input) !== SUBSET_FLAGS) refuse("layout-flags");
    const drop = x.hb_subset_input_set(handles.input, SETS_DROP_TABLE_TAG);
    for (const tag of tags) if (!KEPT.has(tag)) x.hb_set_add(drop, tagValue(tag));
    handles.out = x.hb_subset_or_fail(handles.face, handles.input);
    if (handles.out === 0) refuse("layout-subset-failed");
    handles.outBlob = x.hb_face_reference_blob(handles.out);
    const length = x.hb_blob_get_length(handles.outBlob);
    const data = x.hb_blob_get_data(handles.outBlob, 0);
    if (data === 0 || data + length > x.memory.buffer.byteLength) refuse("layout-subset-failed");
    const out = new Uint8Array(x.memory.buffer).slice(data, data + length);
    failed = false;
    return out;
  } finally {
    // A trap in the cleanup must not replace the error that got here (the
    // instance is discarded after any error); after a success it refuses.
    let ok = true;
    try {
      release(x, handles, ptr);
    } catch {
      ok = false;
    }
    if (!ok) {
      instance = null;
      if (!failed) refuse("layout-subset-failed", "release");
    }
  }
}

function release(
  x: Exports,
  h: { blob: number; face: number; input: number; out: number; outBlob: number },
  ptr: number,
): void {
  if (h.outBlob) x.hb_blob_destroy(h.outBlob);
  if (h.out) x.hb_face_destroy(h.out);
  if (h.input) x.hb_subset_input_destroy(h.input);
  if (h.face) x.hb_face_destroy(h.face);
  if (h.blob) x.hb_blob_destroy(h.blob);
  x.free(ptr);
}

/**
 * Drops the live instance, so the next call gets a fresh one: `rebuildFace`
 * calls it before and after each face, so a face that corrupted HarfBuzz's
 * heap without trapping cannot affect another face, and no face's bytes
 * stay in that heap once it is rebuilt.
 */
export function freshInstance(): void {
  instance = null;
}
