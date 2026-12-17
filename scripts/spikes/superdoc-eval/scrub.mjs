// Scrub a .docx: replace every letter and digit of visible text, names and
// link targets with placeholders, keeping structure, runs and text lengths.
// Engine-free. Usage: node scrub.mjs <in.docx> <out.docx>
// Prints a JSON summary only (counts and flags), never document text.
import { existsSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { readZip, writeZip } from "./zip.mjs";

// A character reference or one of the five named entities. Numeric references
// are decoded only to decide whether they hide a letter or digit; anything else
// is written back exactly as it was, so `&#60;` never becomes a raw `<`.
const ENTITY = /(&(?:amp|lt|gt|quot|apos);|&#(?:x[0-9a-fA-F]+|\d+);)/;
const refChar = (ref) => {
  const m = /^&#(x[0-9a-fA-F]+|\d+);$/.exec(ref);
  if (!m) return null;
  const cp = m[1][0] === "x" ? Number.parseInt(m[1].slice(1), 16) : Number(m[1]);
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : null;
};
// One placeholder per UTF-16 unit, so text lengths (and offsets) are kept.
const placeholder = (c) =>
  (/[\p{L}\p{M}]/u.test(c)
    ? c === c.toUpperCase() && c !== c.toLowerCase()
      ? "X"
      : "x"
    : "0"
  ).repeat(c.length);
/** Letters → x/X, digits → 0, one placeholder per character. Entities are kept,
 *  except a numeric reference to a letter or digit, which becomes its placeholder. */
export const scrubChars = (s) =>
  s
    .split(ENTITY)
    .map((seg, i) => {
      if (i % 2) {
        const c = refChar(seg);
        return c && /[\p{L}\p{M}\p{N}]/u.test(c) ? placeholder(c) : seg;
      }
      return seg.replace(/[\p{L}\p{M}\p{N}]/gu, placeholder);
    })
    .join("");
/** A name another part points to (a VML shape id, a building block, a person)
 *  gets a placeholder of the same length that no other name in the file gets:
 *  "Text Box 2" and "Text Box 3" must not both become "Xxxx Xxx 0". Variants
 *  differ only in the case of their x/X letters, so they stay placeholders. A
 *  value that is already placeholders only is kept, so the transform is
 *  idempotent and doubles as the leak check. */
const uniqueName = (v, ctx) => {
  const t = (ctx.names ??= { map: new Map(), taken: new Set() });
  // A value that is already placeholders only is kept, and reserved, so no
  // later name takes it; if an earlier name already took it, it gets a variant.
  if (!leaks(v) && (!t.taken.has(v) || t.map.get(v) === v)) {
    t.map.set(v, v);
    t.taken.add(v);
    return v;
  }
  let p = t.map.get(v);
  if (p !== undefined) return p;
  const base = scrubChars(v);
  const letters = [...base].flatMap((c, i) => (c === "x" || c === "X" ? [i] : []));
  p = base;
  for (let n = 1; t.taken.has(p) && n < 2 ** Math.min(letters.length, 20); n++) {
    const a = [...base];
    letters.forEach((i, b) => {
      if ((n >> b) & 1) a[i] = a[i] === "x" ? "X" : "x";
    });
    p = a.join("");
  }
  // Out of case variants (a digit-only name, or very many names): lengthen.
  for (let k = 1; t.taken.has(p); k++) p = base + "x".repeat(k);
  t.map.set(v, p);
  t.taken.add(p);
  return p;
};
/** True if `s` still holds a letter or digit other than the placeholders. */
const leaks = (s) =>
  s
    .split(ENTITY)
    .some((seg, i) =>
      /[\p{L}\p{M}\p{N}]/u.test((i % 2 ? (refChar(seg) ?? "") : seg).replace(/[xX0]/g, "")),
    );

// Start-tag patterns below are quote-aware: an attribute value may hold a raw
// ">" (legal XML), which must not end the tag early.
// Elements whose text content is scrubbed whole. The leak check reads the same list.
const TEXT_NAMES =
  "w:t|w:delText|a:t|m:t|c:v|dc:creator|cp:lastModifiedBy|dc:title|dc:subject|cp:keywords|dc:description|cp:category|cp:contentStatus|dc:identifier|cp:version|Company|Manager|Template|HyperlinkBase|vt:lpwstr|vt:lpstr|vt:bstr|c:f|cx:f|cx:v|cx:pt";
// Numeric property values are private data in docProps/custom.xml, but
// structural counts elsewhere (app.xml HeadingPairs), so they are scrubbed
// only in custom.xml.
const CUSTOM_NUMBERS =
  "vt:i1|vt:i2|vt:i4|vt:i8|vt:int|vt:ui1|vt:ui2|vt:ui4|vt:ui8|vt:uint|vt:r4|vt:r8|vt:decimal|vt:cy";
const CUSTOM_NUM_ELEMS = new RegExp(`(<(${CUSTOM_NUMBERS})(\\s[^>]*)?>)([^<]*)(</\\2>)`, "g");
const isCustomProps = (name) => /^docprops\/custom\.xml$/i.test(name);
const TEXT_ELEMS = new RegExp(
  `(<(${TEXT_NAMES})(\\s(?:[^>"']|"[^"]*"|'[^']*')*)?>)([^<]*)(</\\2>)`,
  "g",
);

// ---------------------------------------------------------------- field codes
// A field's instruction can be split over several w:instrText runs, so each
// field is joined from its begin to its separate (or end) and scrubbed whole.
// Kept: the field keyword, switches, format words after \*, a date picture
// after \@, small numbers after a switch (TOC \o "1-3", SEQ \s 1) and names of
// bookmarks the document defines. Every other token is scrubbed.
const FIELD_KEYWORDS = new Set(
  (
    "ADDIN ADDRESSBLOCK ADVANCE ASK AUTHOR AUTONUM AUTONUMLGL AUTONUMOUT AUTOTEXT AUTOTEXTLIST " +
    "BARCODE BIBLIOGRAPHY BIDIOUTLINE CITATION COMMENTS COMPARE CREATEDATE DATABASE DATE " +
    "DDE DDEAUTO GLOSSARY IMPORT " +
    "DOCPROPERTY DOCVARIABLE EDITTIME EMBED EQ FILENAME FILESIZE FILLIN FORMCHECKBOX " +
    "FORMDROPDOWN FORMTEXT GOTOBUTTON GREETINGLINE HYPERLINK IF INCLUDEPICTURE INCLUDETEXT " +
    "INDEX INFO KEYWORDS LASTSAVEDBY LINK LISTNUM MACROBUTTON MERGEFIELD MERGEREC MERGESEQ " +
    "NEXT NEXTIF NOTEREF NUMCHARS NUMPAGES NUMWORDS PAGE PAGEREF PRINT PRINTDATE PRIVATE " +
    "QUOTE RD REF REVNUM SAVEDATE SECTION SECTIONPAGES SEQ SET SHAPE SKIPIF STYLEREF SUBJECT " +
    "SYMBOL TA TC TEMPLATE TIME TITLE TOA TOC USERADDRESS USERINITIALS USERNAME XE"
  ).split(" "),
);
const FORMAT_WORDS = new Set(
  (
    "MERGEFORMAT CHARFORMAT ARABIC ALPHABETIC ROMAN UPPER LOWER CAPS FIRSTCAP CARDTEXT " +
    "DOLLARTEXT HEX ORDTEXT ORDINAL ARABICDASH CIRCLENUM GB1 GB2 GB3 GB4"
  ).split(" "),
);
// A real date picture: date letters (M, d, y, H, h, m, s), AM/PM, and
// characters that are not letters or digits. "Mammy" does not parse. One
// character per repetition, so no nested quantifier can backtrack.
const DATE_PICTURE = /^(?:[MdyHhms]|AM\/PM|am\/pm|[^\p{L}\p{N}])+$/u;
const unquote = (t) =>
  t.startsWith("&quot;") && t.endsWith("&quot;") && t.length >= 12
    ? t.slice(6, -6)
    : t.startsWith('"') && t.endsWith('"') && t.length >= 2
      ? t.slice(1, -1)
      : t;
// Keywords and functions of "=" formula fields.
const FORMULA_WORDS = new Set(
  (
    "ABOVE BELOW LEFT RIGHT ABS AND AVERAGE COUNT DEFINED FALSE IF INT MAX MIN MOD NOT OR " +
    "PRODUCT ROUND SIGN SUM TRUE"
  ).split(" "),
);
// Fields whose first argument is an identifier, kept so the field still
// resolves: a style or a document property name, a SEQ sequence name (Table
// and Chart must stay distinct) or an add-in's field type (ZOTERO_ITEM).
const NAMED_ARG = new Set(["STYLEREF", "DOCPROPERTY", "SEQ", "ADDIN"]);
/** [start,end) ranges of `instr` to scrub. */
function fieldScrubRanges(instr, bookmarks) {
  const ranges = [];
  let prevSwitch = null;
  let keyword = null;
  let index = 0;
  for (const m of instr.matchAll(/&quot;.*?&quot;|"[^"]*"|[^\s"]+/g)) {
    const tok = m[0];
    const v = unquote(tok);
    const i = index++;
    if (i === 0 && tok.startsWith("=")) keyword = "=";
    const isSwitch = /^\\[A-Za-z*#@!]$/.test(tok);
    if (keyword === "=" && !isSwitch && prevSwitch === null) {
      // Formula: keep function names, ABOVE/LEFT/..., cell references (A1,
      // B12) and bookmark names (with underscores); scrub other words.
      // Entities (&lt; &amp;) are masked so a range never cuts into one.
      const masked = tok.replace(/&[^;\s]*;/g, (e) => " ".repeat(e.length));
      // A numeric reference to a letter or digit (&#x41;) is text in disguise.
      for (const e of tok.matchAll(/&#(?:x[0-9a-fA-F]+|\d+);/g))
        if (/[\p{L}\p{M}\p{N}]/u.test(refChar(e[0]) ?? ""))
          ranges.push([m.index + e.index, m.index + e.index + e[0].length]);
      for (const w of masked.matchAll(/[\p{L}\p{M}\p{N}_]+/gu))
        if (
          !FORMULA_WORDS.has(w[0].toUpperCase()) &&
          !bookmarks.has(w[0].toLowerCase()) &&
          !/^[A-Za-z]{1,2}\d+$/.test(w[0])
        )
          ranges.push([m.index + w.index, m.index + w.index + w[0].length]);
      continue;
    }
    let keep;
    if (isSwitch) {
      // A real switch: a backslash and one switch character (\h, \o, \*, \@, \#).
      keep = true;
      prevSwitch = tok.slice(1);
    } else {
      if (i === 0 && FIELD_KEYWORDS.has(v.toUpperCase())) keyword = v.toUpperCase();
      keep =
        (i === 0 && keyword !== null) ||
        (i === 1 &&
          NAMED_ARG.has(keyword) &&
          (keyword !== "ADDIN" || /^[A-Za-z][\w.]*$/.test(v))) ||
        !/[\p{L}\p{M}\p{N}]/u.test(v) ||
        bookmarks.has(v.toLowerCase()) ||
        (prevSwitch === "*" && FORMAT_WORDS.has(v.toUpperCase())) ||
        (prevSwitch === "@" && DATE_PICTURE.test(v)) ||
        (prevSwitch === "t" && keyword === "TOC") ||
        (prevSwitch === "c" && keyword === "TOC") ||
        (prevSwitch !== null && /^\d{1,2}(-\d{1,2})?$/.test(v));
      prevSwitch = null;
    }
    if (!keep) ranges.push([m.index, m.index + tok.length]);
  }
  return ranges.sort((p, q) => p[0] - q[0]); // a formula token adds entity and word ranges
}
/** Scrub one instruction string (already joined). */
export const scrubInstr = (instr, bookmarks = new Set()) => {
  let out = "";
  let at = 0;
  for (const [a, b] of fieldScrubRanges(instr, bookmarks)) {
    out += instr.slice(at, a) + scrubChars(instr.slice(a, b));
    at = b;
  }
  return out + instr.slice(at);
};
const FIELD_PARTS =
  /<w:fldChar\b(?:[^>"']|"[^"]*"|'[^']*')*\bw:fldCharType=["'](begin|separate|end)["'](?:[^>"']|"[^"]*"|'[^']*')*>|(<w:(?:del)?[iI]nstrText(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>)([^<]*)(<\/w:(?:del)?[iI]nstrText>)/g;
/** Every field's instruction nodes: [{nodes:[{bodyStart,bodyEnd}]}]. */
function fields(x) {
  const all = [];
  const stack = [];
  for (const m of x.matchAll(FIELD_PARTS)) {
    if (m[1] === "begin") {
      const f = { nodes: [], open: true };
      all.push(f);
      stack.push(f);
    } else if (m[1]) {
      const f = stack.at(-1);
      if (f) f.open = false;
      if (m[1] === "end") stack.pop();
    } else {
      const bodyStart = m.index + m[2].length;
      const node = { bodyStart, bodyEnd: bodyStart + m[3].length };
      const f = stack.at(-1);
      if (f?.open) f.nodes.push(node);
      else all.push({ nodes: [node] }); // an instruction outside any open field
    }
  }
  return all;
}
/** Scrub every field instruction in a part, keeping each node's slice. */
function scrubFields(x, bookmarks) {
  const edits = [];
  for (const f of fields(x)) {
    const bodies = f.nodes.map((n) => x.slice(n.bodyStart, n.bodyEnd));
    const joined = bodies.join("");
    const ranges = fieldScrubRanges(joined, bookmarks);
    let base = 0;
    f.nodes.forEach((n, k) => {
      const len = bodies[k].length;
      let body = "";
      let at = 0;
      for (const [a, b] of ranges) {
        const s0 = Math.max(a - base, 0);
        const s1 = Math.min(b - base, len);
        if (s1 <= s0) continue;
        body += bodies[k].slice(at, s0) + scrubChars(bodies[k].slice(s0, s1));
        at = s1;
      }
      body += bodies[k].slice(at);
      if (body !== bodies[k]) edits.push([n.bodyStart, n.bodyEnd, body]);
      base += len;
    });
  }
  edits.sort((p, q) => q[0] - p[0]);
  for (const [a, b, body] of edits) x = x.slice(0, a) + body + x.slice(b);
  return x;
}
// Names that fields refer to and the scrubber keeps: bookmarks (REF, PAGEREF,
// formulas) and document variables (DOCVARIABLE).
const BOOKMARK_NAME =
  /<(?:w:bookmarkStart|w:docVar)\b(?:[^>"']|"[^"]*"|'[^']*')*\bw:name=(["'])([\s\S]*?)\1/g;

// ---------------------------------------------------------------- attributes
// Both quote styles are matched. Person attributes, on any element (tracked
// changes of every kind, comments, people).
const PERSON_ATTRS = /(\s(?:[\w.-]+:)?(?:author|initials|userId|providerId)=)(["'])([\s\S]*?)\2/g;
// Free-text attributes, only on elements that can carry free text. Names that
// something refers back to are left alone: bookmark names (w:hyperlink w:anchor
// and REF fields), form-field names (w:ffData/w:name, read by macros and REF)
// and document-variable names (DOCVARIABLE fields).
// Numbering level text: letters are free text ("Article %1"), but %N is the
// level placeholder and must survive.
const scrubLvlText = (v) =>
  [...v].length === 1 // a bullet glyph ("o" in Courier New), not text
    ? v
    : v
        .split(/(%\d)/)
        .map((seg, i) => (i % 2 ? seg : scrubChars(seg)))
        .join("");
const W_VAL = /(\s(?:w:val)=)(["'])([\s\S]*?)\2/g;
// A number format's codes (0, #, d, mmm, [Red], the -409 locale of [$x-409]) are
// structure; its quoted ("units", &quot;units&quot;), backslash-escaped and
// bracketed currency ([$Acme-409]) literals are free text.
const scrubFormat = (v) =>
  v
    .replace(/\[\$([^\]-]*)/g, (_m, t) => `[$${scrubChars(t)}`)
    .replace(/(&quot;|")([\s\S]*?)\1/g, (_m, q, t) => q + scrubChars(t) + q)
    // An escape may be followed by an entity (\&#x41;), which is one character.
    .replace(/\\(&(?:#x[0-9a-fA-F]+|#\d+|\w+);|[^\\])/g, (_m, c) => `\\${scrubChars(c)}`);
const FORMAT_ELEMS = /(<([\w.-]+:formatCode)(\s(?:[^>"']|"[^"]*"|'[^']*')*)?>)([^<]*)(<\/\2>)/g;
/** [elements, attributes, transform(value, bookmarks)]. A value is clean when
 *  its transform leaves it unchanged, which is also the leak check. */
const ATTR_RULES = [
  [
    /<w:hyperlink\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    /(\s(?:w:tooltip|w:docLocation)=)(["'])([\s\S]*?)\2/g,
    scrubChars,
  ],
  [
    /<w:fldSimple\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    /(\s(?:w:instr)=)(["'])([\s\S]*?)\2/g,
    scrubInstr,
  ],
  [
    /<([\w.-]+:cNvPr|[\w.-]+:docPr|a:hlinkClick|a:hlinkHover|a:hlinkMouseOver)\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    /(\s(?:descr|title|name|tooltip|invalidUrl)=)(["'])([\s\S]*?)\2/g,
    scrubChars,
  ],
  // Free text only. Checkbox and dropdown w:default/w:result values are
  // booleans and indexes; a text input's w:default is handled in TEXT_INPUT.
  [
    /<(w:alias|w:tag|w:helpText|w:statusText|w:listEntry)\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    W_VAL,
    scrubChars,
  ],
  [/<w:docVar\b(?:[^>"']|"[^"]*"|'[^']*')*>/g, W_VAL, scrubChars],
  // Building-block references (sdt placeholders, docPartObj); scrubbed with the
  // same mapping as the glossary's w:name, so the link still resolves.
  [/<(w:docPart|w:docPartCategory)\b(?:[^>"']|"[^"]*"|'[^']*')*>/g, W_VAL, uniqueName],
  [/<(w:tblCaption|w:tblDescription)\b(?:[^>"']|"[^"]*"|'[^']*')*>/g, W_VAL, scrubChars], // table alt text
  [
    /<(w:comboBox|w:dropDownList)\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    /(\s(?:w:lastValue)=)(["'])([\s\S]*?)\2/g,
    scrubChars,
  ],
  [
    /<w:listItem\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    /(\s(?:w:displayText|w:value)=)(["'])([\s\S]*?)\2/g,
    scrubChars,
  ],
  [/<w:attr\b(?:[^>"']|"[^"]*"|'[^']*')*>/g, W_VAL, scrubChars], // smartTagPr / customXmlPr properties
  [
    /<(w:customXml|w:smartTag)\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    /(\s(?:w:element|w:uri)=)(["'])([\s\S]*?)\2/g,
    scrubChars,
  ], // custom schema element names
  [
    /<[\w.-]+:ocxPr\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    /(\s(?:[\w.-]+:)?value=)(["'])([\s\S]*?)\2/g,
    scrubChars,
  ], // ActiveX property-bag values (captions, text); the property names are kept
  [
    /<(w15:sectionTitle|w:placeholder)\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    /(\s(?:w15:val|w:val)=)(["'])([\s\S]*?)\2/g,
    scrubChars,
  ],
  [
    /<[\w.-]+:prSet\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    /(\s(?:phldrT)=)(["'])([\s\S]*?)\2/g,
    scrubChars,
  ], // SmartArt placeholder prompts (custT is a boolean, kept)
  [/<w:control\b(?:[^>"']|"[^"]*"|'[^']*')*>/g, /(\s(?:w:name)=)(["'])([\s\S]*?)\2/g, scrubChars],
  [/<(w:entryMacro|w:exitMacro)\b(?:[^>"']|"[^"]*"|'[^']*')*>/g, W_VAL, scrubChars],
  [
    /<(w:connectString|w:query|w:udl|w:table|w:src|w:mailSubject|w:addressFieldName)\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    W_VAL,
    scrubChars,
  ], // mail merge
  [
    /<[\w.-]+:schema\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    /(\s(?:[\w.-]+:)?(?:manifestLocation|schemaLocation)=)(["'])([\s\S]*?)\2/g,
    scrubChars,
  ], // settings' schema library: local file paths (user and folder names)
  [/<we:property\b(?:[^>"']|"[^"]*"|'[^']*')*>/g, /(\s(?:value)=)(["'])([\s\S]*?)\2/g, scrubChars], // web add-in settings
  [
    /<[\w.-]+:signatureline\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    /(\s(?:[\w.-]+:)?(?:suggestedsigner|suggestedsigner2|suggestedsigneremail|signinginstructions|addlxml)=)(["'])([\s\S]*?)\2/g,
    scrubChars,
  ], // VML signature line: signer name, title, email, instructions
  [
    /<[\w.-]+:permStart\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    /(\s(?:[\w.-]+:)?ed=)(["'])([\s\S]*?)\2/g,
    scrubChars,
  ], // editing permission granted to a named user
  [/<w:lvlText\b(?:[^>"']|"[^"]*"|'[^']*')*>/g, W_VAL, scrubLvlText],
  [
    /<[\w.-]+:numFmt\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    /(\s(?:formatCode)=)(["'])([\s\S]*?)\2/g,
    (v) => scrubFormat(v),
  ], // chart number formats: only quoted and escaped literals
  [
    /<v:[A-Za-z]+\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    /(\s(?:alt|title|o:title|string|href|o:href)=)(["'])([\s\S]*?)\2/g,
    scrubChars,
  ],
  // A linked text box names the next box by its id; the same mapping keeps the
  // chain and the name scrubbed.
  [
    /<v:[A-Za-z]+\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    /(\sstyle=)(["'])([\s\S]*?)\2/g,
    (v, ctx) =>
      v.replace(/(mso-next-textbox:\s*#)([^;]*)/g, (_m, p, id) =>
        /^_x0000_/.test(id) ? p + id : p + uniqueName(id, ctx),
      ),
  ],
  // A VML shape's id is its user-visible name ("Text Box 2"), except Word's
  // internal _x0000_ ids, which shapetype references point at.
  [
    /<v:[A-Za-z]+\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
    /(\s(?:id)=)(["'])([\s\S]*?)\2/g,
    (v, ctx) => (/^_x0000_/.test(v) ? v : uniqueName(v, ctx)),
  ],
];
// A text form field is either <w:textInput/> or <w:textInput>…</w:textInput>;
// the lazy match must not run from a self-closing one into a later field.
const FIXED_DATE = "2000-01-01T00:00:00Z";
// Dates are replaced whole by a fixed valid date, not scrubbed by character.
const DATE_ELEMS = /(<(vt:filetime|vt:date)(\s(?:[^>"']|"[^"]*"|'[^']*')*)?>)([^<]*)(<\/\2>)/g;
const DATE_ATTR = [
  /<w:date\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
  /(\s(?:w:fullDate)=)(["'])([\s\S]*?)\2/g,
  () => FIXED_DATE,
];
// Building-block names, descriptions and categories, only in the glossary part
// (elsewhere w:name is a form-field name, which is kept).
const GLOSSARY_ATTR = [/<(w:name|w:description)\b(?:[^>"']|"[^"]*"|'[^']*')*>/g, W_VAL, uniqueName];
// w:fldData is a base64 payload (EndNote keeps whole citation records there).
// It is replaced by zero bytes of the same decoded length.
const FLD_DATA = /(<w:fldData(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>)([^<]*)(<\/w:fldData>)/g;
const zeroFldData = (b64) => Buffer.alloc(Buffer.from(b64, "base64").length).toString("base64");
const TEXT_INPUT =
  /<w:textInput\b(?:(?:[^>"']|"[^"]*"|'[^']*')*\/>|(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/w:textInput>)/g;
const TEXT_INPUT_DEFAULT = [/<w:default\b(?:[^>"']|"[^"]*"|'[^']*')*>/g, W_VAL, scrubChars];
// Mail-merge field mappings name the data source's columns. w:name here is a
// column name, not a form-field name, so it is scrubbed only inside the block.
const FIELD_MAP = /<w:fieldMapData\b[\s\S]*?<\/w:fieldMapData>/g;
const FIELD_MAP_NAMES = [
  /<(w:name|w:mappedName)\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
  W_VAL,
  scrubChars,
];
// customXml data parts: every attribute value except namespace declarations.
const CUSTOM_ATTRS = [
  /<[^\s/>!?](?:[^>"']|"[^"]*"|'[^']*')*>/g,
  /(\s(?!xmlns|xsi:|xml:)[^\s=/>"']+=)(["'])([\s\S]*?)\2/g,
  scrubChars,
];
// OPC part names are case-insensitive.
const isCustomData = (name) => /^customxml\//i.test(name) && !/itemprops|_rels/i.test(name);
/** Apply one rule; `onValue` sees each value and returns its replacement. */
const applyRule = (x, [elems, attrs, fn], bookmarks, onValue) =>
  x.replace(elems, (tag) =>
    tag.replace(attrs, (_m, pre, q, v) => pre + q + onValue(v, fn(v, bookmarks)) + q),
  );
/** Every attribute rule that applies to a part, text inputs included. */
function eachAttrRule(name, x, bookmarks, onValue) {
  for (const rule of ATTR_RULES) x = applyRule(x, rule, bookmarks, onValue);
  x = x.replace(TEXT_INPUT, (blk) => applyRule(blk, TEXT_INPUT_DEFAULT, bookmarks, onValue));
  x = x.replace(FIELD_MAP, (blk) => applyRule(blk, FIELD_MAP_NAMES, bookmarks, onValue));
  if (isCustomData(name)) x = applyRule(x, CUSTOM_ATTRS, bookmarks, onValue);
  x = applyRule(x, DATE_ATTR, bookmarks, onValue);
  if (/^word\/glossary\/document\.xml$/i.test(name))
    x = applyRule(x, GLOSSARY_ATTR, bookmarks, onValue);
  return x;
}
const allBookmarks = (entries) => {
  const set = new Set();
  for (const { name, data } of entries)
    if (/\.xml$/i.test(name))
      for (const m of normalizeXml(data.toString("utf8")).matchAll(BOOKMARK_NAME))
        set.add(m[2].toLowerCase()); // Word matches bookmark names case-insensitively
  return set;
};

const PNG_1PX = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8ffff3f0005fe02fe0def46b80000000049454e44ae426082",
  "hex",
);
const JPG_1PX = Buffer.from(
  "ffd8ffe000104a46494600010100000100010000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffdb0043010909090c0b0c180d0d1832211c213232323232323232323232323232323232323232323232323232323232323232323232323232323232323232323232323232ffc00011080001000103012200021101031101ffc4001f0000010501010101010100000000000000000102030405060708090a0bffc400b5100002010303020403050504040000017d01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9faffc4001f0100030101010101010101010000000000000102030405060708090a0bffc400b51100020102040403040705040400010277000102031104052131061241510761711322328108144291a1b1c109233352f0156272d10a162434e125f11718191a262728292a35363738393a434445464748494a535455565758595a636465666768696a737475767778797a82838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae2e3e4e5e6e7e8e9eaf2f3f4f5f6f7f8f9faffda000c03010002110311003f00f7fa28a2803fffd9",
  "hex",
);
const GIF_1PX = Buffer.from(
  "47494638376101000100810000ffffff0000000000000000002c000000000100010000080400010404003b",
  "hex",
);
const PLACEHOLDER = { png: PNG_1PX, jpg: JPG_1PX, jpeg: JPG_1PX, gif: GIF_1PX };

/** Rewrite an XML part into the plain shape the patterns above expect, with
 *  the same meaning: CDATA sections become escaped text, comments and
 *  processing instructions after the root start are dropped, and attribute
 *  spacing around "=" is removed. The leak check counts any part that this
 *  would still change. */
/** Remove every match, repeating until none is left, so a removal can't join
 *  two halves into a new match (`<!<!---->--`). */
function removeAll(s, re, fn = () => "") {
  let prev;
  do {
    prev = s;
    s = s.replace(re, fn);
  } while (s !== prev);
  return s;
}
function normalizeXml(x) {
  // The prolog is whitespace, the declaration, comments, PIs and a DOCTYPE; a
  // "<" inside a prolog comment is not the root.
  const root = x.match(
    /^(?:\s|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!(?!--)(?:[^>"'[]|"[^"]*"|'[^']*'|\[[^\]]*\])*>)*/,
  )[0].length;
  const head = x.slice(0, root);
  const rest = x.slice(root);
  return (
    // Only the XML declaration survives in the prolog: other processing
    // instructions (InfoPath's mso-infoPathSolution) carry paths and names.
    removeAll(head, /<!--[\s\S]*?-->|<\?(?!xml\s)[\s\S]*?\?>/g) +
    // One left-to-right pass, so whichever construct opens first wins (a
    // "<![CDATA[" inside a comment is comment text). CDATA becomes escaped
    // text, which can't open anything; repeated until nothing changes.
    removeAll(rest, /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>/g, (_m, t) =>
      t === undefined ? "" : t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
    )
      .replace(/<\/([^\s>]+)\s+>/g, "</$1>")
      .replace(/<[^\s/>!?](?:[^>"']|"[^"]*"|'[^']*')*>/g, (tag) =>
        tag.replace(/("[^"]*"|'[^']*')|\s*=\s*/g, (m, q) => q ?? "="),
      )
  );
}

// Media and embedded files keep the name their producer gave them, which can
// be a client's name. Any name not shaped like Word's own is renamed.
const MEDIA_DIR = /(^|\/)(media|embeddings)\//i;
const GENERIC_MEDIA =
  /^(?:image|media|hdphoto|oleObject|package|m|Microsoft_(?:Excel_(?:Worksheet|Chart|Binary_Worksheet|Macro-Enabled_Worksheet|97-2003_Worksheet)|Word_(?:Document|Macro-Enabled_Document|97_-_2003_Document)|PowerPoint_(?:Presentation|Slide|Macro-Enabled_Presentation|97-2003_Presentation)|Visio_Drawing))\d*\.[A-Za-z0-9]{1,5}$/;
// Every other part must be named the way Word names parts: each path segment,
// less its digits and extensions, is one of these. Any other name may be a
// client's, so it is counted as a leak and never printed.
const WORD_PART_WORDS = new Set(
  (
    "word docprops customxml _rels media embeddings charts theme glossary diagrams fonts activex " +
    "printersettings webextensions ink drawings document styles styleswitheffects settings " +
    "websettings fonttable numbering footnotes endnotes comments commentsextended commentsids " +
    "commentsextensible people header footer item itemprops core app custom thumbnail chart " +
    "colors style drawing data layout quickstyle image oleobject package vbaproject vbadata " +
    "customizations attachedtoolbars webextension taskpanes font hdphoto intelligence " +
    "docmetadata labelinfo chartex themeoverride vbaprojectsignature keymapcustomizations"
  ).split(" "),
);
const wordShaped = (name) =>
  name.split("/").every(
    (seg, i, all) =>
      (seg === "" && i === all.length - 1) ||
      seg === "[Content_Types].xml" ||
      seg === ".rels" ||
      GENERIC_MEDIA.test(seg) ||
      WORD_PART_WORDS.has(
        seg
          // One extension only (or .xml.rels): an extra dotted segment
          // (footer1.AcmeHoldings.xml) is a name of its own, not Word's.
          .replace(/(?:\.xml\.rels|\.[A-Za-z0-9]+)$/i, "")
          .replace(/\d+$/, "")
          .toLowerCase(),
      ),
  );
/** A part name safe to print: Word's own shape, or only its position. */
const logName = (name, i) => (wordShaped(name) ? name : `part ${i}`);
const safeDecode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
const nonGenericMedia = (name) =>
  MEDIA_DIR.test(name) &&
  !name.endsWith("/") &&
  !GENERIC_MEDIA.test(safeDecode(posix.basename(name)));
/** Renames non-generic media parts and rewrites every reference to them:
 *  internal relationship Targets and content-type Overrides. */
function renameMedia(entries) {
  const renamed = new Map();
  const taken = new Set(entries.map((e) => e.name.toLowerCase()));
  let k = 0;
  for (const { name } of entries)
    if (nonGenericMedia(name)) {
      const ext = /\.([A-Za-z0-9]{1,5})$/.exec(name)?.[1] ?? "bin";
      let to;
      do to = `${posix.dirname(name)}/m${++k}.${ext}`;
      while (taken.has(to.toLowerCase()));
      taken.add(to.toLowerCase());
      renamed.set(name, to);
    }
  if (renamed.size === 0) return entries;
  // Zip names may keep percent-encoding (System.IO.Packaging), so both the
  // raw and the decoded spelling resolve to the new name.
  const lower = new Map();
  for (const [a, b] of renamed) {
    lower.set(a.toLowerCase(), b);
    lower.set(safeDecode(a).toLowerCase(), b);
  }
  const target = (src, t) => {
    const abs = t.startsWith("/");
    const full = posix.normalize(abs ? t.slice(1) : posix.join(posix.dirname(src), t));
    const to = lower.get(full.toLowerCase()) ?? lower.get(safeDecode(full).toLowerCase());
    if (!to) return null;
    return abs ? `/${to}` : posix.relative(posix.dirname(src), to);
  };
  return entries.map(({ name, data }) => {
    let x = null;
    if (notUtf8(data)) return { name: renamed.get(name) ?? name, data }; // refused later, never re-encoded
    if (/\.rels$/i.test(name)) {
      // word/_rels/document.xml.rels describes word/document.xml.
      const src = name.replace(/(^|\/)_rels\/([^/]*)\.rels$/i, "$1$2");
      x = normalizeXml(data.toString("utf8")).replace(
        /<Relationship\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
        (rel) =>
          /TargetMode=["']External["']/.test(rel)
            ? rel
            : rel.replace(/(\sTarget=)(["'])([\s\S]*?)\2/, (m, pre, q, t) => {
                const to = target(src, t);
                return to ? pre + q + to + q : m;
              }),
      );
    } else if (/^\[Content_Types\]\.xml$/i.test(name))
      x = normalizeXml(data.toString("utf8")).replace(
        /(\sPartName=)(["'])\/([\s\S]*?)\2/g,
        (m, pre, q, t) => {
          const to = lower.get(t.toLowerCase()) ?? lower.get(safeDecode(t).toLowerCase());
          return to ? `${pre}${q}/${to}${q}` : m;
        },
      );
    return { name: renamed.get(name) ?? name, data: x === null ? data : Buffer.from(x, "utf8") };
  });
}

// The rules above name elements and attributes by Word's own prefixes. A part
// that binds one of these namespaces to another prefix (or as the default)
// can't be matched by them, so it is refused rather than half-scrubbed. Every
// namespace a fixed-prefix rule names (w, w15, a, we, v, o) must be listed.
const CANONICAL_PREFIX = {
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main": "w",
  "http://purl.oclc.org/ooxml/wordprocessingml/main": "w", // Strict
  "http://schemas.microsoft.com/office/word/2010/wordml": "w14",
  "http://schemas.microsoft.com/office/word/2012/wordml": "w15",
  "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing": "wp",
  "http://schemas.openxmlformats.org/drawingml/2006/main": "a",
  "http://purl.oclc.org/ooxml/drawingml/main": "a", // Strict
  "http://schemas.microsoft.com/office/webextensions/webextension/2010/11": "we",
  "http://schemas.openxmlformats.org/drawingml/2006/picture": "pic",
  "http://schemas.openxmlformats.org/officeDocument/2006/math": "m",
  "urn:schemas-microsoft-com:vml": "v",
  "urn:schemas-microsoft-com:office:office": "o",
  "http://schemas.openxmlformats.org/package/2006/metadata/core-properties": "cp",
  "http://purl.org/dc/elements/1.1/": "dc",
  // Relationship and content-type parts use these as the default namespace.
  "http://schemas.openxmlformats.org/package/2006/relationships": "",
  "http://schemas.openxmlformats.org/package/2006/content-types": "",
};
/** Namespace bindings that differ from Word's own prefix. */
function oddPrefixes(x) {
  const odd = [];
  for (const m of x.matchAll(/\sxmlns(?::([\w.-]+))?=(["'])([\s\S]*?)\2/g)) {
    const want = Object.hasOwn(CANONICAL_PREFIX, m[3]) ? CANONICAL_PREFIX[m[3]] : null;
    if (want !== null && (m[1] ?? "") !== want) odd.push(m[1] ?? "(default)");
  }
  return odd;
}

// Every text node, with the element that holds it (mixed content included).
const XML_TOKENS =
  /<(\/?)([^\s/>!?]+)(?:[^>"']|"[^"]*"|'[^']*')*?(\/?)>|<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!(?:[^>"']|"[^"]*"|'[^']*')*>|([^<]+)/g;
function* textNodes(x) {
  const stack = [];
  for (const m of x.matchAll(XML_TOKENS)) {
    if (m[4] !== undefined) yield { owner: stack.at(-1) ?? "", text: m[4] };
    else if (m[2] && !m[3]) {
      if (m[1]) stack.pop();
      else stack.push(m[2]);
    }
  }
}
// Elements whose text is structural (enumerations, numbers, dates, app
// metadata), and field instructions and payloads, which their own checks cover.
// App and core property names are structural only in their own parts.
const APP_STRUCTURAL = new Set(
  (
    "Application AppVersion DocSecurity ScaleCrop LinksUpToDate SharedDoc HyperlinksChanged " +
    "Pages Words Characters Lines Paragraphs CharactersWithSpaces TotalTime"
  ).split(" "),
);
const CORE_STRUCTURAL = new Set(
  "cp:revision dcterms:created dcterms:modified cp:lastPrinted dc:language".split(" "),
);
const STRUCTURAL_TEXT = new Set(
  (
    "wp:align wp:posOffset " +
    "wp14:pctWidth wp14:pctHeight wp14:pctPosHOffset wp14:pctPosVOffset c:formatCode cx:formatCode vt:bool vt:filetime vt:date o:LockedField " +
    "w:instrText w:delInstrText w:fldData"
  ).split(" "),
);
const STRUCTURAL_SCRUBBED =
  /<(w:instrText|w:delInstrText|w:fldData|[\w.-]+:formatCode|vt:filetime|vt:date)(\s(?:[^>"'/]|"[^"]*"|'[^']*')*)?>([\s\S]*?)<\/\1>/g;
const NUMERIC_STRUCTURAL = new Set(CUSTOM_NUMBERS.split("|"));
/** Fail closed: any letter or digit other than a placeholder, in any element
 *  not known as structural, counts. "true" and "false" are enumerations. */
const unknownLeak = (owner, text, part) =>
  !STRUCTURAL_TEXT.has(owner) &&
  !(APP_STRUCTURAL.has(owner) && /^docprops\/app\.xml$/i.test(part)) &&
  !(CORE_STRUCTURAL.has(owner) && /^docprops\/core\.xml$/i.test(part)) &&
  !(NUMERIC_STRUCTURAL.has(owner) && !isCustomProps(part)) &&
  !/^\s*(?:true|false)\s*$/i.test(text) &&
  leaks(text);

/** Places a letter or digit other than the x/X/0 placeholders survives: text
 *  nodes, field instructions (a scrubbed instruction must scrub to itself), and
 *  every attribute the scrubber is meant to clear. */
export function leakCount(entries) {
  const bookmarks = allBookmarks(entries); // fields may refer to a bookmark in another part
  let n = 0;
  for (const e of entries) {
    if (nonGenericMedia(e.name) || !wordShaped(e.name)) n++; // a producer's name, possibly a client's
    if (/\.rels$/i.test(e.name) && notUtf8(e.data)) {
      n++;
      continue;
    }
    if (/\.rels$/i.test(e.name)) {
      const raw = e.data.toString("utf8");
      const r = normalizeXml(raw);
      if (r !== raw) n++;
      for (const rel of r.match(/<Relationship\b(?:[^>"']|"[^"]*"|'[^']*')*>/g) ?? [])
        if (
          /TargetMode=["']External["']/.test(rel) &&
          !/\bTarget=(["'])https:\/\/example\.com\/x\1/.test(rel)
        )
          n++;
        // An internal link must name a Word-shaped part (a generic one in media).
        else if (!/TargetMode=["']External["']/.test(rel)) {
          const t = /\sTarget=(["'])([\s\S]*?)\1/.exec(rel)?.[2] ?? "";
          const segs = safeDecode(t)
            .split("/")
            .filter((s) => s !== "" && s !== "." && s !== "..");
          if (nonGenericMedia(t) || !wordShaped(segs.join("/"))) n++;
        }
      n += oddPrefixes(r).length;
      // A relationship part holds no text and only the four OPC attributes.
      for (const t of textNodes(r)) if (leaks(t.text)) n++;
      for (const rel of r.match(/<Relationship\b(?:[^>"']|"[^"]*"|'[^']*')*>/g) ?? [])
        for (const a of rel.matchAll(/\s([^\s=/>"']+)=/g))
          if (!["Id", "Type", "Target", "TargetMode"].includes(a[1])) n++;
    }
    if (/^\[Content_Types\]\.xml$/i.test(e.name))
      for (const m of normalizeXml(e.data.toString("utf8")).matchAll(
        /\sPartName=(["'])\/?([\s\S]*?)\1/g,
      ))
        if (nonGenericMedia(m[2]) || !wordShaped(safeDecode(m[2]))) n++; // orphan Overrides too
    if (!/\.xml$/i.test(e.name)) continue;
    if (notUtf8(e.data)) {
      n++; // unreadable as UTF-8: counted as a leak, never assumed clean
      continue;
    }
    const x = e.data.toString("utf8");
    // Comments, CDATA, stray processing instructions or spaced "=" hide text
    // from the patterns below, so a part still holding any of them counts.
    if (normalizeXml(x) !== x) n++;
    n += oddPrefixes(x).length;
    if (/<!DOCTYPE/i.test(x)) n++; // OOXML forbids DTDs; their identifiers are never read
    // Elements scrubbed by their own text-only patterns: a child element
    // stops those patterns matching, so any child counts.
    for (const m of x.matchAll(STRUCTURAL_SCRUBBED)) if (m[3].includes("<")) n++;
    for (const m of x.matchAll(FORMAT_ELEMS)) if (scrubFormat(m[4]) !== m[4]) n++;
    // Fail closed: any other element's text holding even one letter or digit
    // that isn't a placeholder counts, whatever its prefix or part.
    for (const { owner, text } of textNodes(x)) if (unknownLeak(owner, text, e.name)) n++;
    for (const m of x.matchAll(DATE_ELEMS)) if (m[4] !== FIXED_DATE) n++;
    for (const m of x.matchAll(FLD_DATA)) if (Buffer.from(m[2], "base64").some((c) => c !== 0)) n++;
    for (const m of x.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>|<!--([\s\S]*?)-->/g))
      if (leaks(m[1] ?? m[2])) n++;
    for (const f of fields(x)) {
      const joined = f.nodes.map((nd) => x.slice(nd.bodyStart, nd.bodyEnd)).join("");
      if (scrubInstr(joined, bookmarks) !== joined) n++;
    }
    for (const m of x.matchAll(PERSON_ATTRS)) if (uniqueName(m[3], bookmarks) !== m[3]) n++;
    eachAttrRule(e.name, x, bookmarks, (v, scrubbed) => {
      if (scrubbed !== v) n++;
      return v;
    });
    if (isCustomData(e.name)) for (const { text } of textNodes(x)) if (leaks(text)) n++;
  }
  return n;
}

/** A part not stored as UTF-8 (a UTF-16 BOM or encoding declaration) can't be
 *  scrubbed or checked as text, so it is refused. */
const notUtf8 = (data) =>
  (data[0] === 0xff && data[1] === 0xfe) ||
  (data[0] === 0xfe && data[1] === 0xff) ||
  /^<\?xml[^>]*encoding\s*=\s*["'](?!utf-8["'])/i.test(data.subarray(0, 200).toString("latin1"));

export function scrubDocx(buf) {
  const summary = { textNodes: 0, attrs: 0, externalTargets: 0, mediaReplaced: 0, flagged: [] };
  const entries = renameMedia(readZip(buf));
  const bookmarks = allBookmarks(entries);
  const out = entries.map(({ name, data }, i) => {
    if (/\.(xml|rels)$/i.test(name) && notUtf8(data)) {
      summary.flagged.push(`${logName(name, i)}: not UTF-8, not scrubbed`);
      return { name, data };
    }
    if (/\.(xml|rels)$/i.test(name)) {
      let x = normalizeXml(data.toString("utf8"));
      if (/<!DOCTYPE/i.test(x)) summary.flagged.push(`${logName(name, i)}: DOCTYPE, not scrubbed`);
      if (oddPrefixes(x).length)
        summary.flagged.push(`${logName(name, i)}: non-standard namespace prefix, not scrubbed`);
      x = x.replace(TEXT_ELEMS, (_m, open, t, _a, body, close) => {
        summary.textNodes++;
        // A chart cache number in exponent form (1.5E-2) would scrub to an
        // invalid double (0.0X-0); it becomes 0.
        if (/^(?:c:v|cx:v|cx:pt)$/.test(t) && /^\s*-?[\d.]+[eE][-+]?\d+\s*$/.test(body))
          return `${open}0${close}`;
        return open + scrubChars(body) + close;
      });
      x = scrubFields(x, bookmarks);
      if (isCustomProps(name))
        x = x.replace(
          CUSTOM_NUM_ELEMS,
          // A fixed valid number: scrubbing the characters of 1.5E+10 would
          // leave an invalid xsd:double (0.0X+00).
          (_m, open, _t, _a, _body, close) => `${open}0${close}`,
        );
      x = x
        .replace(DATE_ELEMS, (_m, open, _t, _a, _v, close) => open + FIXED_DATE + close)
        .replace(FLD_DATA, (_m, open, v, close) => open + zeroFldData(v) + close)
        .replace(FORMAT_ELEMS, (_m, open, _t, _a, v, close) => open + scrubFormat(v) + close);
      x = x.replace(PERSON_ATTRS, (_m, pre, q, v) => {
        summary.attrs++;
        return pre + q + uniqueName(v, bookmarks) + q; // distinct people stay distinct
      });
      x = eachAttrRule(name, x, bookmarks, (_v, scrubbed) => {
        summary.attrs++;
        return scrubbed;
      });
      x = x.replace(/<Relationship\b(?:[^>"']|"[^"]*"|'[^']*')*>/g, (rel) => {
        if (!/TargetMode=["']External["']/.test(rel)) return rel;
        summary.externalTargets++;
        return rel.replace(/\bTarget=(["'])[\s\S]*?\1/, 'Target="https://example.com/x"');
      });
      if (isCustomData(name)) {
        summary.flagged.push(
          `${logName(name, i)}: custom XML text and attributes scrubbed by letter only`,
        );
        // Real text nodes only: a raw ">" inside an attribute value is not
        // the end of the tag.
        x = x.replace(XML_TOKENS, (m, _c, _t, _s, text) =>
          text === undefined ? m : scrubChars(text),
        );
      }
      if (/^word\/charts\//.test(name))
        summary.flagged.push(`${logName(name, i)}: chart caches scrubbed; check`);
      return { name, data: Buffer.from(x, "utf8") };
    }
    const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase();
    if (
      (MEDIA_DIR.test(name) || /^docProps\/thumbnail/i.test(name)) &&
      ext &&
      Object.hasOwn(PLACEHOLDER, ext)
    ) {
      summary.mediaReplaced++;
      return { name, data: PLACEHOLDER[ext] };
    }
    if (/^word\/fonts\//.test(name)) return { name, data }; // embedded fonts carry no document text
    if (name.endsWith("/") && data.length === 0) return { name, data }; // a directory entry
    summary.flagged.push(`${logName(name, i)}: binary not scrubbed`);
    return { name, data };
  });
  summary.leakedTextNodes = leakCount(out);
  return { buf: writeZip(out), summary };
}

/** Run as a script, also through a symlink, junction or subst drive. */
const isMain = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
/** Same file by identity, not spelling (case, 8.3 short names, links). */
const sameFile = (a, b) => {
  try {
    const x = statSync(a, { bigint: true }),
      y = statSync(b, { bigint: true });
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
};

if (process.argv[1] && isMain()) {
  const [, , inp, outp] = process.argv;
  if (!inp || !outp) {
    console.error("usage: node scrub.mjs <in.docx> <out.docx>");
    process.exit(1);
  }
  // Never scrub in place: the original must survive a refusal.
  if (existsSync(outp) && sameFile(outp, inp)) {
    console.error("scrub: the output path is the input file");
    process.exit(1);
  }
  // Never leave an earlier run's output where this run's refusal would be.
  try {
    rmSync(outp, { force: true });
  } catch {
    console.error("scrub: the output path could not be cleared (a directory?)");
    process.exit(2);
  }
  let input;
  try {
    input = readFileSync(inp);
  } catch {
    console.error("scrub: the input could not be read");
    process.exit(2);
  }
  let result;
  try {
    result = scrubDocx(input);
  } catch {
    // Error messages can name zip entries; print none of them.
    console.error("scrub: the input could not be read as a .docx");
    process.exit(2);
  }
  const { buf, summary } = result;
  console.log(JSON.stringify(summary));
  // A file that may still hold real text is never written.
  if (summary.leakedTextNodes > 0 || summary.flagged.some((f) => f.endsWith("not scrubbed")))
    process.exitCode = 2;
  else writeFileSync(outp, buf);
}
