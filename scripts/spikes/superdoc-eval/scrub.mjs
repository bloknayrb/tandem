// Scrub a .docx: replace every letter and digit of visible text, names and
// link targets with placeholders, keeping structure, runs and text lengths.
// Engine-free. Usage: node scrub.mjs <in.docx> <out.docx>
// Prints a JSON summary only (counts and flags), never document text.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { readZip, writeZip } from "./zip.mjs";

const NAMED_ENTITY = /(&(?:amp|lt|gt|quot|apos);)/;
const decodeNumeric = (s) =>
  s.replace(/&#(x[0-9a-fA-F]+|\d+);/g, (_m, n) =>
    String.fromCodePoint(n[0] === "x" ? Number.parseInt(n.slice(1), 16) : Number(n)),
  );
/** Letters → x/X, digits → 0. The five named XML entities are kept; numeric
 *  character references are decoded first, so they cannot smuggle text. */
export const scrubChars = (s) =>
  s
    .split(NAMED_ENTITY)
    .map((seg, i) =>
      i % 2
        ? seg
        : decodeNumeric(seg)
            .replace(/\p{L}/gu, (c) =>
              (c === c.toUpperCase() && c !== c.toLowerCase() ? "X" : "x").repeat(c.length),
            )
            .replace(/\p{N}/gu, (c) => "0".repeat(c.length)),
    )
    .join("");

// Elements whose text content is scrubbed whole.
const TEXT_ELEMS =
  /(<(w:t|w:delText|a:t|m:t|c:v|dc:creator|cp:lastModifiedBy|dc:title|dc:subject|cp:keywords|dc:description|cp:category|Company|Manager|vt:lpwstr|vt:lpstr)(\s[^>]*)?>)([^<]*)(<\/\2>)/g;
// Field instructions: only quoted strings are scrubbed, so field types and
// bookmark targets (REF _Toc123, PAGEREF ...) keep working.
const INSTR_TEXT = /(<w:instrText(\s[^>]*)?>)([^<]*)(<\/w:instrText>)/g;
const scrubQuoted = (s) =>
  s.replace(/(&quot;|")(.*?)(&quot;|")/g, (_m, a, b, c) => a + scrubChars(b) + c);
// Person attributes, on any element (tracked changes of every kind, comments, people).
const PERSON_ATTRS =
  /(\s(?:w:author|w:initials|w15:author|w15:userId|w15:providerId)=")([^"]*)(")/g;
// Free-text attributes, only on the elements that can carry free text. Bookmark
// names are deliberately left alone so w:hyperlink w:anchor and REF fields resolve.
const FREE_ATTRS =
  /(\s(?:w:tooltip|descr|title|name|w:name|w:val|w:alias|w:tag|w:instr)=")([^"]*)(")/g;
const ATTR_ELEMS =
  /<(w:hyperlink|wp:docPr|pic:cNvPr|w:fldSimple|w:alias|w:tag|w:ffData|w:name|w:default|w:helpText|w:statusText|w:listEntry|w:result|w:docVar)\b[^>]*>/g;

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

/** Text nodes still holding any letter or digit other than the x/X/0 placeholders. */
export function leakCount(entries) {
  const TEXTY = /<(w:t|w:delText|a:t|m:t|c:v|vt:lpstr|vt:lpwstr)(\s[^>]*)?>([^<]*)<\//g;
  return entries
    .filter((e) => /\.xml$/.test(e.name))
    .reduce(
      (n, e) =>
        n +
        [...e.data.toString("utf8").matchAll(TEXTY)].filter((m) =>
          /[\p{L}\p{N}]/u.test(
            decodeNumeric(m[3].replace(/&(?:amp|lt|gt|quot|apos);/g, "")).replace(/[xX0]/g, ""),
          ),
        ).length,
      0,
    );
}

export function scrubDocx(buf) {
  const summary = { textNodes: 0, attrs: 0, externalTargets: 0, mediaReplaced: 0, flagged: [] };
  const entries = readZip(buf);
  const out = entries.map(({ name, data }) => {
    if (/\.(xml|rels)$/i.test(name)) {
      let x = data.toString("utf8");
      x = x.replace(TEXT_ELEMS, (_m, open, _t, _a, body, close) => {
        summary.textNodes++;
        return open + scrubChars(body) + close;
      });
      x = x.replace(INSTR_TEXT, (_m, open, _a, body, close) => open + scrubQuoted(body) + close);
      x = x.replace(PERSON_ATTRS, (_m, pre, v, post) => {
        summary.attrs++;
        return pre + scrubChars(v) + post;
      });
      x = x.replace(ATTR_ELEMS, (tag) =>
        tag.replace(FREE_ATTRS, (_m, pre, v, post) => {
          summary.attrs++;
          return pre + (/w:instr="$/.test(pre) ? scrubQuoted(v) : scrubChars(v)) + post;
        }),
      );
      x = x.replace(/<Relationship\b[^>]*>/g, (rel) => {
        if (!/TargetMode="External"/.test(rel)) return rel;
        summary.externalTargets++;
        return rel.replace(/\bTarget="[^"]*"/, 'Target="https://example.com/x"');
      });
      if (/^customXml\//.test(name) && !/itemProps|_rels/.test(name)) {
        summary.flagged.push(`${name}: custom XML text scrubbed by letter only`);
        x = x.replace(/>([^<]+)</g, (_m, t) => `>${scrubChars(t)}<`);
      }
      if (/^word\/charts\//.test(name))
        summary.flagged.push(`${name}: chart caches scrubbed; check`);
      return { name, data: Buffer.from(x, "utf8") };
    }
    const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase();
    if (/^(word\/media|docProps\/thumbnail)/.test(name) && PLACEHOLDER[ext]) {
      summary.mediaReplaced++;
      return { name, data: PLACEHOLDER[ext] };
    }
    if (/^word\/fonts\//.test(name)) return { name, data }; // embedded fonts carry no document text
    summary.flagged.push(`${name}: binary not scrubbed`);
    return { name, data };
  });
  summary.leakedTextNodes = leakCount(out);
  return { buf: writeZip(out), summary };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , inp, outp] = process.argv;
  const { buf, summary } = scrubDocx(readFileSync(inp));
  writeFileSync(outp, buf);
  console.log(JSON.stringify(summary));
  if (summary.leakedTextNodes > 0 || summary.flagged.some((f) => f.endsWith("not scrubbed")))
    process.exitCode = 2;
}
