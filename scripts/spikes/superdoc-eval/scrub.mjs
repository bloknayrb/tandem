// Scrub a .docx: replace every letter and digit of visible text, names and
// link targets with placeholders, keeping structure, runs and text lengths.
// Engine-free. Usage: node scrub.mjs <in.docx> <out.docx>
// Prints a JSON summary only (counts and flags), never document text.
import { readFileSync, writeFileSync } from "node:fs";
import { readZip, writeZip } from "./zip.mjs";

const scrubChars = (s) =>
  s
    .split(/(&[#\w]+;)/)
    .map((seg, i) =>
      i % 2
        ? seg
        : seg
            .replace(/\p{L}/gu, (c) =>
              (c === c.toUpperCase() && c !== c.toLowerCase() ? "X" : "x").repeat(c.length),
            )
            .replace(/\p{N}/gu, (c) => "0".repeat(c.length)),
    )
    .join("");

const TEXT_ELEMS =
  /(<(w:t|w:delText|w:instrText|wp:posOffset|a:t|m:t|dc:creator|cp:lastModifiedBy|dc:title|dc:subject|cp:keywords|dc:description|cp:category|Company|Manager|vt:lpwstr)(\s[^>]*)?>)([^<]*)(<\/\2>)/g;
const NAME_ATTRS =
  /(\s(?:w:author|w:initials|w15:author|w15:userId|w:tooltip|descr|title|w:name|w:instr|w:val|w:alias|w:tag)=")([^"]*)(")/g;
// w:name / w:val are scrubbed only where they can carry free text:
const ATTR_ELEMS =
  /<(w:comment|w:ins|w:del|w:moveFrom|w:moveTo|w:rPrChange|w:pPrChange|w15:person|w15:presenceInfo|w:hyperlink|wp:docPr|pic:cNvPr|w:fldSimple|w:bookmarkStart|w:alias|w:tag|w:ffData|w:name|w:default|w:helpText|w:statusText|w:listEntry|w:result)\b[^>]*>/g;

const PNG_1PX = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
    "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
  "hex",
);
const JPG_1PX = Buffer.from(
  "ffd8ffe000104a46494600010100000100010000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffc0000b080001000101011100ffc4001f0000010501010101010100000000000000000102030405060708090a0bffc400b5100002010303020403050504040000017d01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9faffda0008010100003f00fbd3ffd9",
  "hex",
);

/** Text nodes still holding a letter other than x/X (the scrub's leak check). */
export function leakCount(entries) {
  return entries
    .filter((e) => /\.xml$/.test(e.name))
    .reduce(
      (n, e) =>
        n +
        [...e.data.toString("utf8").matchAll(/<(w:t|w:delText|a:t)(\s[^>]*)?>([^<]*)<\//g)].filter(
          (m) => /[^\W\dxX_]/u.test(m[3].replace(/&[#\w]+;/g, "")),
        ).length,
      0,
    );
}

export function scrubDocx(buf) {
  const summary = { textNodes: 0, attrs: 0, externalTargets: 0, mediaReplaced: 0, flagged: [] };
  const out = readZip(buf).map(({ name, data }) => {
    if (/\.(xml|rels)$/i.test(name)) {
      let x = data.toString("utf8");
      x = x.replace(TEXT_ELEMS, (_m, open, _t, _a, body, close) => {
        summary.textNodes++;
        return open + scrubChars(body) + close;
      });
      x = x.replace(ATTR_ELEMS, (tag) =>
        tag.replace(NAME_ATTRS, (_m, pre, v, post) => {
          summary.attrs++;
          return pre + scrubChars(v) + post;
        }),
      );
      x = x.replace(
        /(<Relationship\b[^>]*\bTarget=")([^"]*)("[^>]*TargetMode="External"[^>]*>)|(<Relationship\b[^>]*TargetMode="External"[^>]*\bTarget=")([^"]*)(")/g,
        (...m) => {
          summary.externalTargets++;
          return m[1]
            ? `${m[1]}https://example.com/x${m[3]}`
            : `${m[4]}https://example.com/x${m[6]}`;
        },
      );
      if (/^customXml\//.test(name) && !/itemProps|_rels/.test(name))
        summary.flagged.push(`${name}: custom XML scrubbed by letter only`),
          (x = scrubChars(x.replace(/<[^>]+>/g, (t) => `\u0000${t}\u0000`)).replace(
            /\u0000(<[^>]+>)\u0000/g,
            "$1",
          ));
      return { name, data: Buffer.from(x, "utf8") };
    }
    if (/^word\/media\/.+\.png$/i.test(name)) {
      summary.mediaReplaced++;
      return { name, data: PNG_1PX };
    }
    if (/^word\/media\/.+\.jpe?g$/i.test(name)) {
      summary.mediaReplaced++;
      return { name, data: JPG_1PX };
    }
    if (/^word\/(media|embeddings)\//.test(name))
      summary.flagged.push(`${name}: binary not scrubbed`);
    return { name, data };
  });
  summary.leakedTextNodes = leakCount(out);
  return { buf: writeZip(out), summary };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [, , inp, outp] = process.argv;
  const { buf, summary } = scrubDocx(readFileSync(inp));
  writeFileSync(outp, buf);
  console.log(JSON.stringify(summary));
  if (summary.leakedTextNodes > 0) process.exitCode = 2;
}
