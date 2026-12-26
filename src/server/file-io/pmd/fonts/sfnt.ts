/**
 * Bounds-checked reading and writing of an sfnt (TrueType) font file, for the
 * font rebuild (ADR-063 rule 5).
 *
 * The reader trusts nothing in the bytes: every read is checked against the
 * table it is in, and a failed check throws `FontRefusal`, which the rebuild
 * turns into a refused face. The writer only ever writes tables Tandem built.
 */

/** Why a face was refused. The code is stable; the detail is for logs. */
export class FontRefusal extends Error {
  constructor(
    readonly code: string,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "FontRefusal";
  }
}

export function refuse(code: string, detail?: string): never {
  throw new FontRefusal(code, detail);
}

/** A view over one table's bytes; every read is checked against its length. */
export class Reader {
  private readonly view: DataView;
  constructor(
    readonly bytes: Uint8Array,
    readonly tag: string,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  get length(): number {
    return this.bytes.length;
  }
  private need(at: number, size: number): void {
    if (!Number.isInteger(at) || at < 0 || at + size > this.bytes.length) {
      refuse("out-of-bounds", `${this.tag} at ${at}+${size} of ${this.bytes.length}`);
    }
  }
  u8(at: number): number {
    this.need(at, 1);
    return this.view.getUint8(at);
  }
  i8(at: number): number {
    this.need(at, 1);
    return this.view.getInt8(at);
  }
  u16(at: number): number {
    this.need(at, 2);
    return this.view.getUint16(at);
  }
  i16(at: number): number {
    this.need(at, 2);
    return this.view.getInt16(at);
  }
  u32(at: number): number {
    this.need(at, 4);
    return this.view.getUint32(at);
  }
  i32(at: number): number {
    this.need(at, 4);
    return this.view.getInt32(at);
  }
  slice(at: number, size: number): Uint8Array {
    this.need(at, size);
    return this.bytes.subarray(at, at + size);
  }
  sub(at: number, size: number, tag = this.tag): Reader {
    return new Reader(this.slice(at, size), tag);
  }
}

/** A growing big-endian byte buffer. */
export class Writer {
  private buf = new Uint8Array(256);
  private view = new DataView(this.buf.buffer);
  private len = 0;
  get length(): number {
    return this.len;
  }
  private room(size: number): void {
    if (this.len + size <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + size) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }
  u8(v: number): this {
    this.room(1);
    this.view.setUint8(this.len, v);
    this.len += 1;
    return this;
  }
  i8(v: number): this {
    this.room(1);
    this.view.setInt8(this.len, v);
    this.len += 1;
    return this;
  }
  u16(v: number): this {
    checkRange(v, 0, 0xffff);
    this.room(2);
    this.view.setUint16(this.len, v);
    this.len += 2;
    return this;
  }
  i16(v: number): this {
    checkRange(v, -0x8000, 0x7fff);
    this.room(2);
    this.view.setInt16(this.len, v);
    this.len += 2;
    return this;
  }
  u32(v: number): this {
    checkRange(v, 0, 0xffffffff);
    this.room(4);
    this.view.setUint32(this.len, v);
    this.len += 4;
    return this;
  }
  i32(v: number): this {
    checkRange(v, -0x80000000, 0x7fffffff);
    this.room(4);
    this.view.setInt32(this.len, v);
    this.len += 4;
    return this;
  }
  bytes(b: Uint8Array): this {
    this.room(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
    return this;
  }
  /** Pads with zeros to a multiple of `n`. */
  align(n: number): this {
    while (this.len % n !== 0) this.u8(0);
    return this;
  }
  /** Overwrites a u16 already written (for offsets filled in later). */
  setU16(at: number, v: number): void {
    checkRange(v, 0, 0xffff);
    this.view.setUint16(at, v);
  }
  setU32(at: number, v: number): void {
    checkRange(v, 0, 0xffffffff);
    this.view.setUint32(at, v);
  }
  done(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

/** A value Tandem is about to write is out of its field's range: refuse, never wrap. */
function checkRange(v: number, lo: number, hi: number): void {
  if (!Number.isInteger(v) || v < lo || v > hi) refuse("field-range", `${v} not in ${lo}..${hi}`);
}

export const TRUETYPE = 0x00010000;
const MAX_TABLES = 64;

export function tagOf(r: Reader, at: number): string {
  return String.fromCharCode(r.u8(at), r.u8(at + 1), r.u8(at + 2), r.u8(at + 3));
}

/**
 * The table directory of a TrueType face: each table's bytes by tag.
 * Refuses anything but a single TrueType-outline face (CFF `OTTO`, a
 * collection `ttcf`, WOFF, Apple `true`), more than 64 tables, a duplicate
 * tag, or a table outside the file.
 */
export function readDirectory(face: Uint8Array): Map<string, Uint8Array> {
  const r = new Reader(face, "sfnt");
  const version = r.u32(0);
  if (version !== TRUETYPE) refuse("not-truetype", `sfnt version 0x${version.toString(16)}`);
  const count = r.u16(4);
  if (count === 0 || count > MAX_TABLES) refuse("table-count", String(count));
  const tables = new Map<string, Uint8Array>();
  for (let i = 0; i < count; i++) {
    const at = 12 + 16 * i;
    const tag = tagOf(r, at);
    if (!/^[\x20-\x7e]{4}$/.test(tag)) refuse("table-tag");
    if (tables.has(tag)) refuse("duplicate-table", tag);
    tables.set(tag, r.slice(r.u32(at + 8), r.u32(at + 12)));
  }
  return tables;
}

/** The sfnt checksum of a table: the sum of its big-endian u32s, zero-padded. */
export function checksum(b: Uint8Array): number {
  let sum = 0;
  const whole = b.length & ~3;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let i = 0; i < whole; i += 4) sum = (sum + v.getUint32(i)) >>> 0;
  if (whole < b.length) {
    let last = 0;
    for (let i = whole; i < whole + 4; i++) last = (last << 8) | (i < b.length ? b[i] : 0);
    sum = (sum + (last >>> 0)) >>> 0;
  }
  return sum;
}

/** Offset of `checksumAdjustment` in `head`. */
const HEAD_CHECKSUM_AT = 8;

/**
 * A TrueType face from Tandem-built tables: sorted directory, each table
 * 4-byte aligned, checksums and `head.checksumAdjustment` computed.
 */
export function writeFace(tables: Map<string, Uint8Array>): Uint8Array {
  const tags = [...tables.keys()].sort();
  const n = tags.length;
  let entrySelector = 0;
  while (2 ** (entrySelector + 1) <= n) entrySelector++;
  const searchRange = 2 ** entrySelector * 16;
  const w = new Writer();
  w.u32(TRUETYPE)
    .u16(n)
    .u16(searchRange)
    .u16(entrySelector)
    .u16(n * 16 - searchRange);
  let offset = 12 + 16 * n;
  let headAt = -1;
  for (const tag of tags) {
    const data = tables.get(tag) as Uint8Array;
    const body = tag === "head" ? withZeroAdjustment(data) : data;
    for (let k = 0; k < 4; k++) w.u8(tag.charCodeAt(k));
    w.u32(checksum(body)).u32(offset).u32(data.length);
    if (tag === "head") headAt = offset;
    offset += (data.length + 3) & ~3;
  }
  for (const tag of tags) {
    const data = tables.get(tag) as Uint8Array;
    w.bytes(tag === "head" ? withZeroAdjustment(data) : data).align(4);
  }
  if (headAt < 0) refuse("missing-table", "head");
  const out = w.done();
  new DataView(out.buffer).setUint32(headAt + HEAD_CHECKSUM_AT, (0xb1b0afba - checksum(out)) >>> 0);
  return out;
}

function withZeroAdjustment(head: Uint8Array): Uint8Array {
  const copy = head.slice();
  new DataView(copy.buffer).setUint32(HEAD_CHECKSUM_AT, 0);
  return copy;
}
