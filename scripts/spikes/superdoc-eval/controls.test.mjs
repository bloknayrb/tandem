// Controls for the comparison tool (eval-plan.md Gate 0). Each hand-made pair
// must be classified correctly before the tool is trusted on engine output.
import assert from "node:assert/strict";
import { test } from "node:test";
import { compareDocx, gate2Pass, paragraphDetail } from "./ooxml-compare.mjs";
import { leakCount, scrubDocx } from "./scrub.mjs";
import { readZip, writeZip } from "./zip.mjs";

const W =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"';
const P = (id, text, extra = "") =>
  `<w:p w14:paraId="${id}" w14:textId="77777777"><w:pPr><w:ind w:left="720"/></w:pPr>${extra}<w:r><w:rPr><w:b/></w:rPr><w:t>${text}</w:t></w:r></w:p>`;
const cell = (id, t) => `<w:tc><w:tcPr/>${P(id, t)}</w:tc>`;
const body = (ps) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${W}><w:body>${ps.join("")}<w:sectPr><w:pgSz w:w="12240"/></w:sectPr></w:body></w:document>`;
const BASE = [
  P("10000001", "Alpha one", '<w:bookmarkStart w:id="0" w:name="b"/>'),
  P("10000002", "Beta two"),
  `<w:tbl><w:tblPr/><w:tr>${cell("10000003", "Cell A")}${cell("10000004", "Cell B")}</w:tr></w:tbl>`,
  P("10000005", "Gamma three", '<w:bookmarkEnd w:id="0"/>'),
];
const parts = (doc, over = {}) =>
  [
    [
      "[Content_Types].xml",
      '<Types xmlns="x"><Default Extension="xml" ContentType="application/xml"/></Types>',
    ],
    [
      "_rels/.rels",
      '<Relationships xmlns="x"><Relationship Id="rId1" Target="word/document.xml"/></Relationships>',
    ],
    ["word/document.xml", doc],
    [
      "word/_rels/document.xml.rels",
      '<Relationships xmlns="x"><Relationship Id="rId1" Target="settings.xml"/></Relationships>',
    ],
    [
      "word/settings.xml",
      `<w:settings ${W}><w:rsids><w:rsid w:val="00A1"/></w:rsids></w:settings>`,
    ],
    ["word/numbering.xml", `<w:numbering ${W}><w:num w:numId="1"/></w:numbering>`],
    [
      "docProps/core.xml",
      '<cp:coreProperties xmlns:cp="c" xmlns:dcterms="d"><dcterms:modified>2026-01-01</dcterms:modified></cp:coreProperties>',
    ],
  ].map(([name, s]) => ({ name, data: Buffer.from(over[name] ?? s, "utf8") }));
const docx = (ps, over) => writeZip(parts(body(ps), over));
const orig = docx(BASE);

test("zip round-trips", () => {
  assert.deepEqual(
    readZip(orig).map((e) => e.name),
    parts(body(BASE)).map((e) => e.name),
  );
});

test("identical files pass Gate 2", () => {
  const r = compareDocx(orig, docx(BASE));
  assert.ok(gate2Pass(r), JSON.stringify(r));
});

test("timestamp-only change passes Gate 2; other core.xml change fails", () => {
  const t = docx(BASE, {
    "docProps/core.xml":
      '<cp:coreProperties xmlns:cp="c" xmlns:dcterms="d"><dcterms:modified>2026-12-17</dcterms:modified></cp:coreProperties>',
  });
  assert.ok(gate2Pass(compareDocx(orig, t)));
  const c = docx(BASE, {
    "docProps/core.xml":
      '<cp:coreProperties xmlns:cp="c" xmlns:dcterms="d"><dcterms:modified>2026-01-01</dcterms:modified><cp:revision>2</cp:revision></cp:coreProperties>',
  });
  assert.ok(!gate2Pass(compareDocx(orig, c)));
});

test("reordered zip is reported but content equal", () => {
  const ent = parts(body(BASE));
  const re = writeZip([ent[2], ...ent.slice(0, 2), ...ent.slice(3)]);
  const r = compareDocx(orig, re);
  assert.ok(r.orderChanged);
  assert.ok(gate2Pass(r));
});

test("inserted paragraph: exactly one ins, nothing else", () => {
  const b = [...BASE];
  b.splice(2, 0, P("10000009", "New"));
  const r = compareDocx(orig, docx(b));
  assert.deepEqual(
    r.document.changes.map((c) => c.kind),
    ["ins"],
  );
  assert.ok(r.document.outsideBodySame && r.document.finalSectPrSame);
});

test("deleted paragraph: exactly one del", () => {
  const r = compareDocx(orig, docx(BASE.filter((_, i) => i !== 1)));
  assert.deepEqual(
    r.document.changes.map((c) => c.kind),
    ["del"],
  );
});

test("attribute change in an untouched element is caught", () => {
  const b = [...BASE];
  b[3] = b[3].replace('w:left="720"', 'w:left="0"');
  const r = compareDocx(orig, docx(b));
  assert.equal(r.document.changes.length, 1);
  assert.equal(r.document.changes[0].kind, "mod");
});

test("edit in one cell does not hide damage in the other", () => {
  const b = [...BASE];
  b[2] = b[2]
    .replace("Cell A", "Cell A edited")
    .replace('w14:paraId="10000004"', 'w14:paraId="1000000F"');
  const r = compareDocx(orig, docx(b));
  const mods = r.document.changes.filter((c) => c.kind === "mod").map((c) => c.path);
  assert.equal(mods.length, 2, mods.join("\n"));
  assert.ok(mods.every((p) => p.includes("w:tc")));
});

test("changed unrelated part fails; rsid addition allowed only under edit exceptions", () => {
  const s2 = `<w:settings ${W}><w:rsids><w:rsid w:val="00A1"/><w:rsid w:val="00B2"/></w:rsids></w:settings>`;
  const r1 = compareDocx(orig, docx(BASE, { "word/settings.xml": s2 }));
  assert.deepEqual(r1.partsChanged, ["word/settings.xml"]);
  const r2 = compareDocx(orig, docx(BASE, { "word/settings.xml": s2 }), { exceptions: "edit" });
  assert.deepEqual(r2.partsChanged, []);
  assert.deepEqual(r2.partsChangedAllowed, ["word/settings.xml"]);
  const s3 = `<w:settings ${W}><w:rsids><w:rsid w:val="00FF"/></w:rsids></w:settings>`;
  assert.deepEqual(
    compareDocx(orig, docx(BASE, { "word/settings.xml": s3 }), { exceptions: "edit" }).partsChanged,
    ["word/settings.xml"],
  );
});

test("missing and added parts are caught", () => {
  const ent = parts(body(BASE));
  const r = compareDocx(
    orig,
    writeZip([
      ...ent.filter((e) => e.name !== "word/numbering.xml"),
      { name: "word/extra.xml", data: Buffer.from("<x/>") },
    ]),
  );
  assert.deepEqual(r.partsMissing, ["word/numbering.xml"]);
  assert.deepEqual(r.partsAdded, ["word/extra.xml"]);
});

test("new duplicate paraId is caught", () => {
  const b = [...BASE, P("10000002", "dup")];
  assert.deepEqual(compareDocx(orig, docx(b)).newDuplicateIds, ["paraId:10000002"]);
});

test("paragraph detail: clean edit vs. damaged edit", () => {
  const a =
    '<w:p w14:paraId="1"><w:pPr><w:ind/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>Hello </w:t></w:r><w:bookmarkStart w:id="1"/><w:r><w:t>world</w:t></w:r></w:p>';
  const good = paragraphDetail(a, a.replace("<w:t>world</w:t>", "<w:t>there</w:t>"));
  assert.ok(good.pPrSame && good.paraIdSame && good.changedBlockContiguous && good.markersSame);
  assert.deepEqual(good.newRunsForeignRPr, []);
  assert.equal(good.textAfter, "Hello there");
  const bad = paragraphDetail(
    a,
    a
      .replace('<w:bookmarkStart w:id="1"/>', "")
      .replace("<w:ind/>", "")
      .replace("<w:t>world</w:t>", "<w:rPr><w:i/></w:rPr><w:t>there</w:t>"),
  );
  assert.ok(!bad.pPrSame && !bad.markersSame);
  assert.deepEqual(bad.newRunsForeignRPr, ["<w:rPr><w:i/></w:rPr>"]);
});

test("scrub: text, names and links replaced; structure kept; leak check sees a miss", () => {
  const doc = body([
    P("1", "Secret &amp; Client 42", ""),
    `<w:ins w:id="1" w:author="Jane Roe" w:date="2026-01-01T00:00:00Z"><w:r><w:t>Ünïcode</w:t></w:r></w:ins>`,
  ]);
  const rels =
    '<Relationships xmlns="x"><Relationship Id="rId9" Type="h" Target="https://client.example/secret" TargetMode="External"/></Relationships>';
  const src = writeZip(parts(doc, { "word/_rels/document.xml.rels": rels }));
  const { buf, summary } = scrubDocx(src);
  const out = Object.fromEntries(readZip(buf).map((e) => [e.name, e.data.toString("utf8")]));
  assert.match(out["word/document.xml"], /<w:t>Xxxxxx &amp; Xxxxxx 00<\/w:t>/);
  assert.match(out["word/document.xml"], /w:author="Xxxx Xxx"/);
  assert.match(out["word/document.xml"], /<w:t>Xxxxxxx<\/w:t>/);
  assert.match(out["word/document.xml"], /w14:paraId="1"/);
  assert.match(out["word/_rels/document.xml.rels"], /Target="https:\/\/example.com\/x"/);
  assert.equal(summary.leakedTextNodes, 0);
  assert.equal(leakCount(readZip(src)), 2); // positive control: the unscrubbed file leaks
  // structure kept: same element skeleton once text is removed
  const skel = (x) => x.replace(/>[^<]*</g, "><").replace(/="[^"]*"/g, '=""');
  assert.equal(skel(out["word/document.xml"]), skel(doc));
});

test("scrub: custom XML text scrubbed, tags kept", () => {
  const src = writeZip([
    ...parts(body(BASE)),
    { name: "customXml/item1.xml", data: Buffer.from("<root><Client>Acme 7</Client></root>") },
  ]);
  const out = readZip(scrubDocx(src).buf)
    .find((e) => e.name === "customXml/item1.xml")
    .data.toString("utf8");
  assert.equal(out, "<root><Client>Xxxx 0</Client></root>");
});
