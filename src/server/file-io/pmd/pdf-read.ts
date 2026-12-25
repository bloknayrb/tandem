/**
 * A strict reader of the PDF files the layout engine writes (`pmd_pdf`), for
 * `pdf-check.ts`. It reads the whole file in order and refuses anything it does
 * not understand: it is a gate, not a general PDF parser.
 *
 * What it accepts is the shape the engine writes (pmd-rs `pdf.rs`, `finish`):
 * a `%PDF-1.x` header, top-level objects (streams, and object streams holding
 * the rest), and a cross-reference stream at the end, then `startxref` and
 * `%%EOF`. Every cross-reference entry must land on an object it read, and
 * every object it read must have an entry, so a viewer that seeks by the table
 * finds exactly the objects that were checked. Between objects only whitespace
 * and comments may stand.
 *
 * Only the object streams and the cross-reference stream are inflated (they
 * hold objects that must be checked); the inflation is capped as it runs,
 * across both. Content, font and image streams are kept as raw bytes and are
 * never parsed.
 */
import { inflateSync } from "node:zlib";

export type PdfValue =
  | number
  | boolean
  | null
  | PdfName
  | PdfString
  | PdfValue[]
  | PdfDict
  | PdfRef;

export interface PdfName {
  t: "name";
  /** The decoded name, `#xx` read, as a Latin-1 string. */
  v: string;
}
export interface PdfString {
  t: "str";
  /** The decoded bytes. */
  b: Uint8Array;
  hex: boolean;
}
export interface PdfDict {
  t: "dict";
  d: Map<string, PdfValue>;
}
export interface PdfRef {
  t: "ref";
  n: number;
}

export interface PdfObject {
  value: PdfValue;
  /** Raw (undecoded) stream bytes, when the object is a stream. */
  stream?: Uint8Array;
}

export interface PdfFile {
  objects: Map<number, PdfObject>;
  /** The cross-reference stream's dictionary, which is the trailer. */
  trailer: PdfDict;
  /** The numbers of the object streams and the cross-reference stream. */
  structural: Set<number>;
}

export class PdfReadError extends Error {}

/** Bytes inflated across the file's object and cross-reference streams. */
export const MAX_INFLATED_BYTES = 64 * 1024 * 1024;
const MAX_DEPTH = 64;
const MAX_OBJECTS = 2_000_000;

const WS = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set("()<>[]{}/%".split("").map((c) => c.charCodeAt(0)));
const latin1 = new TextDecoder("latin1");

function fail(why: string): never {
  throw new PdfReadError(why);
}

class Lexer {
  pos = 0;
  constructor(
    readonly buf: Uint8Array,
    readonly allowStreams: boolean,
  ) {}

  skip(): void {
    const b = this.buf;
    while (this.pos < b.length) {
      const c = b[this.pos];
      if (WS.has(c)) this.pos++;
      else if (c === 37 /* % */) {
        while (this.pos < b.length && b[this.pos] !== 10 && b[this.pos] !== 13) this.pos++;
      } else break;
    }
  }

  /** A bare word (keyword or number) at the position, without moving past it. */
  peekWord(): string {
    this.skip();
    let end = this.pos;
    while (end < this.buf.length && !WS.has(this.buf[end]) && !DELIM.has(this.buf[end])) end++;
    return latin1.decode(this.buf.subarray(this.pos, end));
  }

  word(): string {
    const w = this.peekWord();
    this.pos += w.length;
    return w;
  }

  expect(word: string): void {
    if (this.word() !== word) fail(`expected ${word}`);
  }

  int(): number {
    const w = this.word();
    if (!/^\d{1,10}$/.test(w)) fail("expected an integer");
    return Number(w);
  }

  value(depth = 0): PdfValue {
    if (depth > MAX_DEPTH) fail("nested too deeply");
    this.skip();
    const b = this.buf;
    if (this.pos >= b.length) fail("unexpected end");
    const c = b[this.pos];
    if (c === 47 /* / */) return this.name();
    if (c === 40 /* ( */) return this.literal();
    if (c === 60 /* < */) {
      if (b[this.pos + 1] === 60) return this.dict(depth);
      return this.hexString();
    }
    if (c === 91 /* [ */) return this.array(depth);
    const w = this.word();
    if (w === "true") return true;
    if (w === "false") return false;
    if (w === "null") return null;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(w)) return this.numberOrRef(w);
    fail(`unexpected ${w ? JSON.stringify(w.slice(0, 20)) : "delimiter"}`);
  }

  array(depth: number): PdfValue[] {
    this.pos++;
    const out: PdfValue[] = [];
    for (;;) {
      this.skip();
      if (this.buf[this.pos] === 93 /* ] */) {
        this.pos++;
        return out;
      }
      out.push(this.value(depth + 1));
    }
  }

  /** A number just read as `w`; an integer may be the start of a reference `n g R`. */
  numberOrRef(w: string): number | PdfRef {
    if (/^\d+$/.test(w)) {
      const save = this.pos;
      const g = this.peekWord();
      if (/^\d+$/.test(g)) {
        this.pos += g.length;
        if (this.peekWord() === "R") {
          this.pos += 1;
          if (g !== "0") fail("a reference to a generation other than 0");
          return { t: "ref", n: Number(w) };
        }
      }
      this.pos = save;
    }
    const n = Number(w);
    if (!Number.isFinite(n)) fail("a number out of range");
    return n;
  }

  name(): PdfName {
    this.pos++;
    const out: number[] = [];
    const b = this.buf;
    while (this.pos < b.length && !WS.has(b[this.pos]) && !DELIM.has(b[this.pos])) {
      const c = b[this.pos];
      if (c === 35 /* # */) {
        const hex = latin1.decode(b.subarray(this.pos + 1, this.pos + 3));
        if (!/^[0-9A-Fa-f]{2}$/.test(hex)) fail("a bad #xx in a name");
        out.push(Number.parseInt(hex, 16));
        this.pos += 3;
      } else {
        if (c < 0x21 || c > 0x7e) fail("a byte outside ASCII in a name");
        out.push(c);
        this.pos++;
      }
    }
    if (out.includes(0)) fail("a NUL in a name");
    return { t: "name", v: latin1.decode(Uint8Array.from(out)) };
  }

  literal(): PdfString {
    const b = this.buf;
    this.pos++;
    const out: number[] = [];
    let depth = 1;
    while (this.pos < b.length) {
      const c = b[this.pos++];
      if (c === 92 /* \ */) this.escape(out);
      else if (c === 40) {
        depth++;
        out.push(c);
      } else if (c === 41) {
        if (--depth === 0) return { t: "str", b: Uint8Array.from(out), hex: false };
        out.push(c);
      } else out.push(c);
    }
    fail("an unended string");
  }

  /** The escape after a backslash in a literal string, its bytes pushed onto `out`. */
  escape(out: number[]): void {
    const b = this.buf;
    const e = b[this.pos++];
    const simple: Record<number, number> = { 110: 10, 114: 13, 116: 9, 98: 8, 102: 12 };
    if (e in simple) out.push(simple[e]);
    else if (e === 40 || e === 41 || e === 92) out.push(e);
    else if (e === 13) {
      if (b[this.pos] === 10) this.pos++;
    } else if (e === 10) {
      // A line continuation.
    } else if (e >= 48 && e <= 55) {
      let v = e - 48;
      for (let k = 0; k < 2 && b[this.pos] >= 48 && b[this.pos] <= 55; k++)
        v = v * 8 + (b[this.pos++] - 48);
      out.push(v & 0xff);
    } else fail("an unknown escape in a string");
  }

  hexString(): PdfString {
    const b = this.buf;
    this.pos++;
    let digits = "";
    while (this.pos < b.length && b[this.pos] !== 62 /* > */) {
      const c = b[this.pos++];
      if (WS.has(c)) continue;
      const ch = String.fromCharCode(c);
      if (!/[0-9A-Fa-f]/.test(ch)) fail("a bad hex string");
      digits += ch;
    }
    if (this.pos >= b.length) fail("an unended hex string");
    this.pos++;
    if (digits.length % 2) digits += "0";
    const out = new Uint8Array(digits.length / 2);
    for (let i = 0; i < out.length; i++)
      out[i] = Number.parseInt(digits.slice(2 * i, 2 * i + 2), 16);
    return { t: "str", b: out, hex: true };
  }

  dict(depth: number): PdfDict {
    this.pos += 2;
    const d = new Map<string, PdfValue>();
    for (;;) {
      this.skip();
      if (this.buf[this.pos] === 62 && this.buf[this.pos + 1] === 62) {
        this.pos += 2;
        return { t: "dict", d };
      }
      if (this.buf[this.pos] !== 47) fail("a dictionary key that is not a name");
      const key = this.name().v;
      if (d.has(key)) fail("a key given twice");
      d.set(key, this.value(depth + 1));
    }
  }
}

/** Read one top-level object body after `n 0 obj`, through `endobj`. */
function readTopObject(lex: Lexer): PdfObject {
  const value = lex.value();
  const after = lex.peekWord();
  if (after === "stream") {
    if (!lex.allowStreams) fail("a stream inside an object stream");
    if (!isDict(value)) fail("a stream without a dictionary");
    lex.pos += "stream".length;
    const b = lex.buf;
    if (b[lex.pos] === 13 && b[lex.pos + 1] === 10) lex.pos += 2;
    else if (b[lex.pos] === 10) lex.pos += 1;
    else fail("no line end after stream");
    const length = value.d.get("Length");
    if (typeof length !== "number" || !Number.isInteger(length) || length < 0)
      fail("a stream length that is not a direct integer");
    if (lex.pos + length > b.length) fail("a stream longer than the file");
    const stream = b.subarray(lex.pos, lex.pos + length);
    lex.pos += length;
    lex.expect("endstream");
    lex.expect("endobj");
    return { value, stream };
  }
  lex.expect("endobj");
  return { value };
}

export function isDict(v: PdfValue | undefined): v is PdfDict {
  return typeof v === "object" && v !== null && !Array.isArray(v) && v.t === "dict";
}

function nameOf(v: PdfValue | undefined): string | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) && v.t === "name"
    ? v.v
    : undefined;
}

class Inflater {
  used = 0;
  run(data: Uint8Array): Uint8Array {
    const left = MAX_INFLATED_BYTES - this.used;
    let out: Buffer;
    try {
      out = inflateSync(data, { maxOutputLength: Math.max(1, left) });
    } catch {
      fail("a stream that does not inflate within the limit");
    }
    this.used += out.length;
    return out;
  }
}

/** The stream's data, inflated: only `/Filter /FlateDecode` with no parameters is read. */
function decoded(obj: PdfObject, inflater: Inflater): Uint8Array {
  const d = (obj.value as PdfDict).d;
  if (d.has("DecodeParms")) fail("parameters on a stream that is read");
  if (nameOf(d.get("Filter")) !== "FlateDecode") fail("a stream that is read must be Flate");
  return inflater.run(obj.stream as Uint8Array);
}

/** Read the whole file, or throw `PdfReadError`. */
export function readPdf(buf: Uint8Array): PdfFile {
  const head = latin1.decode(buf.subarray(0, 9));
  if (!/^%PDF-1\.\d\n$/.test(head)) fail("no PDF header");
  const { top, startxref } = readTopLevel(buf);
  const [xrefNum, xrefObj] = findXref(top, startxref);
  const trailer = xrefObj.value as PdfDict;

  const inflater = new Inflater();
  const objects = new Map<number, PdfObject>();
  const structural = new Set<number>([xrefNum]);
  const inStream = new Map<number, { stream: number; index: number }>();
  for (const [n, { obj }] of top) {
    objects.set(n, obj);
    if (obj.stream && nameOf((obj.value as PdfDict).d.get("Type")) === "ObjStm") {
      structural.add(n);
      readObjectStream(n, obj, inflater, objects, inStream, top);
    }
  }
  if (objects.size > MAX_OBJECTS) fail("too many objects");
  checkXref(trailer, decoded(xrefObj, inflater), top, inStream, objects);
  return { objects, trailer, structural };
}

type TopObjects = Map<number, { obj: PdfObject; offset: number }>;

/** Every top-level object, in order, up to `startxref` (which must end the file). */
function readTopLevel(buf: Uint8Array): { top: TopObjects; startxref: number } {
  const lex = new Lexer(buf, true);
  const top: TopObjects = new Map();
  for (;;) {
    lex.skip();
    if (lex.pos >= buf.length) fail("no startxref");
    const offset = lex.pos;
    const w = lex.word();
    if (w === "startxref") {
      const startxref = lex.int();
      checkTail(buf, offset, startxref);
      return { top, startxref };
    }
    if (!/^\d{1,10}$/.test(w)) fail("text outside an object");
    const n = Number(w);
    if (lex.int() !== 0) fail("an object of a generation other than 0");
    lex.expect("obj");
    if (n === 0 || top.has(n)) fail("an object number given twice");
    top.set(n, { obj: readTopObject(lex), offset });
  }
}

/** The cross-reference stream `startxref` points at, with a trailer of known keys only. */
function findXref(top: TopObjects, startxref: number): [number, PdfObject] {
  const xrefEntry = [...top.entries()].find(([, v]) => v.offset === startxref);
  if (!xrefEntry) fail("startxref does not point at an object");
  const [xrefNum, { obj: xrefObj }] = xrefEntry;
  if (!xrefObj.stream || nameOf((xrefObj.value as PdfDict).d.get("Type")) !== "XRef")
    fail("startxref does not point at a cross-reference stream");
  for (const key of (xrefObj.value as PdfDict).d.keys())
    if (!["Type", "Size", "W", "Index", "Root", "Info", "Filter", "Length", "ID"].includes(key))
      fail(`an unexpected trailer key /${key}`);
  return [xrefNum, xrefObj];
}

/**
 * The `startxref` the loop reached, at `at`, must be the file's last words:
 * the number, a line end, `%%EOF`, an optional line end, the end. Any bytes
 * after it would be objects the loop never read.
 */
function checkTail(buf: Uint8Array, at: number, startxref: number): void {
  const marker = new TextEncoder().encode(`startxref\n${startxref}\n%%EOF`);
  const end = at + marker.length;
  const matches = marker.every((c, i) => buf[at + i] === c);
  const ends = end === buf.length || (end === buf.length - 1 && buf[end] === 10);
  if (!matches || !ends) fail("the file does not end with startxref and %%EOF");
}

function readObjectStream(
  num: number,
  obj: PdfObject,
  inflater: Inflater,
  objects: Map<number, PdfObject>,
  inStream: Map<number, { stream: number; index: number }>,
  top: Map<number, unknown>,
): void {
  const { count, first } = objectStreamShape(obj);
  const data = decoded(obj, inflater);
  const entries = objectStreamHeader(data, count, first);
  const body = data.subarray(first);
  for (let i = 0; i < entries.length; i++) {
    const [n, at] = entries[i];
    const end = i + 1 < entries.length ? entries[i + 1][1] : body.length;
    if (at < 0 || end < at || end > body.length) fail("an object stream offset out of order");
    if (n === 0 || objects.has(n) || top.has(n)) fail("an object number given twice");
    const lex = new Lexer(body.subarray(at, end), false);
    const value = lex.value();
    lex.skip();
    if (lex.pos !== end - at) fail("more than one object at an object stream offset");
    objects.set(n, { value });
    inStream.set(n, { stream: num, index: i });
  }
}

function objectStreamShape(obj: PdfObject): { count: number; first: number } {
  const d = (obj.value as PdfDict).d;
  for (const key of d.keys())
    if (!["Type", "N", "First", "Filter", "Length"].includes(key))
      fail(`an unexpected object stream key /${key}`);
  const count = d.get("N");
  const first = d.get("First");
  if (!isInt(count) || !isInt(first)) fail("an object stream without N and First");
  return { count, first };
}

function isInt(v: PdfValue | undefined): v is number {
  return typeof v === "number" && Number.isInteger(v);
}

/** The `n offset` pairs at the head of an object stream, which must fill exactly `First` bytes. */
function objectStreamHeader(data: Uint8Array, count: number, first: number): [number, number][] {
  const header = new Lexer(data.subarray(0, first), false);
  const entries: [number, number][] = [];
  for (let i = 0; i < count; i++) entries.push([header.int(), header.int()]);
  header.skip();
  if (header.pos !== first) fail("an object stream header that is not as long as First");
  return entries;
}

/** The cross-reference stream's `/W` widths and `/Size`, which must cover the table exactly once. */
function xrefShape(trailer: PdfDict, table: Uint8Array): { w: number[]; size: number } {
  const w = trailer.d.get("W");
  const size = trailer.d.get("Size");
  if (!Array.isArray(w) || w.length !== 3 || !w.every((x) => isInt(x) && x >= 0 && x <= 8))
    fail("a bad /W");
  if (!isInt(size)) fail("a bad /Size");
  const index = trailer.d.get("Index") ?? [0, size];
  if (!Array.isArray(index) || index.length !== 2 || index[0] !== 0 || index[1] !== size)
    fail("a cross-reference stream that does not cover every object once");
  const widths = w as number[];
  const row = widths[0] + widths[1] + widths[2];
  if (row === 0 || table.length !== row * size)
    fail("a cross-reference stream of the wrong length");
  return { w: widths, size };
}

function checkXref(
  trailer: PdfDict,
  table: Uint8Array,
  top: Map<number, { offset: number }>,
  inStream: Map<number, { stream: number; index: number }>,
  objects: Map<number, PdfObject>,
): void {
  const { w, size } = xrefShape(trailer, table);
  const [w0, w1, w2] = w;
  const row = w0 + w1 + w2;
  const field = (at: number, width: number, dflt: number) => {
    if (width === 0) return dflt;
    let v = 0;
    for (let k = 0; k < width; k++) v = v * 256 + table[at + k];
    return v;
  };
  const seen = new Set<number>();
  for (let n = 0; n < size; n++) {
    const at = n * row;
    const type = field(at, w0, 1);
    const a = field(at + w0, w1, 0);
    const b = field(at + w0 + w1, w2, 0);
    if (n === 0) {
      if (type !== 0) fail("object 0 is not free");
      continue;
    }
    if (!placed(n, type, a, b, top, inStream)) fail(`object ${n} is not where the table says`);
    seen.add(n);
  }
  for (const n of objects.keys()) if (!seen.has(n)) fail(`object ${n} is not in the table`);
}

/** Whether a cross-reference row (`type a b`) names where object `n` was read. */
function placed(
  n: number,
  type: number,
  a: number,
  b: number,
  top: Map<number, { offset: number }>,
  inStream: Map<number, { stream: number; index: number }>,
): boolean {
  if (type === 1) {
    const t = top.get(n);
    return t !== undefined && t.offset === a && b === 0;
  }
  if (type === 2) {
    const s = inStream.get(n);
    return s !== undefined && s.stream === a && s.index === b;
  }
  fail(`object ${n} has no place in the table`);
}
