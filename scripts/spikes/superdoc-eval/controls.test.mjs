// Controls for the comparison tool (README.md, "Gate criteria": Gate 0). Each hand-made pair
// must be classified correctly before the tool is trusted on engine output.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compareDocx,
  gate2NeedsManualChecks,
  gate2Pass,
  paragraphDetail,
} from "./ooxml-compare.mjs";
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
  assert.equal(leakCount(readZip(src)), 4); // positive control: two text nodes, the author and the link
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

// --- Controls added for the PR 2757 review findings -------------------------
import { crc32, inflateSync } from "node:zlib";
import { scrubChars } from "./scrub.mjs";

const scrubOne = (name, xml) =>
  readZip(
    scrubDocx(
      writeZip([
        ...parts(body(BASE)).filter((e) => e.name !== name),
        { name, data: Buffer.from(xml) },
      ]),
    ).buf,
  )
    .find((e) => e.name === name)
    .data.toString("utf8");

test("leak check catches non-Latin text and numeric character references", () => {
  const doc = (t) => [
    { name: "word/document.xml", data: Buffer.from(`<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`) },
  ];
  assert.equal(leakCount(doc("Привет")), 1);
  assert.equal(leakCount(doc("&#1055;&#x440;")), 1);
  assert.equal(leakCount(doc("Xxx &amp; 00")), 0);
});

test("numeric character references are scrubbed, named entities kept", () => {
  assert.equal(scrubChars("&#1055;&#x440;и &amp; A1"), "Xxx &amp; X0");
});

test("person and object names scrubbed on every tracked-change and drawing element", () => {
  const x = scrubOne(
    "word/document.xml",
    `<w:document ${W}><w:body><w:tblPrChange w:author="Jane Roe" w:id="1"/><w:moveFromRangeStart w:author="Jane Roe" w:name="move1"/><pic:cNvPr id="1" name="ClientX_photo.jpg" descr="Client"/></w:body></w:document>`,
  );
  assert.doesNotMatch(x, /Jane|Roe|ClientX|Client"/);
  assert.match(x, /w:name="move1"/); // move/bookmark names are structural, kept
});

test("chart caches, app.xml titles and document variables are scrubbed", () => {
  assert.doesNotMatch(
    scrubOne("word/charts/chart1.xml", "<c:chartSpace><c:v>Client Revenue</c:v></c:chartSpace>"),
    /Client/,
  );
  assert.doesNotMatch(
    scrubOne("docProps/app.xml", "<Properties><vt:lpstr>Merger Memo</vt:lpstr></Properties>"),
    /Merger/,
  );
  // The variable's value is scrubbed; its name is kept, since DOCVARIABLE fields refer to it.
  const dv = scrubOne(
    "word/settings.xml",
    `<w:settings ${W}><w:docVar w:name="Client" w:val="Acme"/></w:settings>`,
  );
  assert.doesNotMatch(dv, /Acme/);
  assert.match(dv, /w:name="Client"/);
});

test("thumbnail replaced; unknown binaries flagged and exit-worthy; fonts pass", () => {
  const thumb = { name: "docProps/thumbnail.jpeg", data: Buffer.from("secret-render") };
  const emf = { name: "word/media/image1.emf", data: Buffer.from("emf") };
  const font = { name: "word/fonts/font1.odttf", data: Buffer.from("font") };
  const { buf, summary } = scrubDocx(writeZip([...parts(body(BASE)), thumb, emf, font]));
  assert.notEqual(
    readZip(buf)
      .find((e) => e.name === thumb.name)
      .data.toString(),
    "secret-render",
  );
  assert.deepEqual(summary.flagged, ["word/media/image1.emf: binary not scrubbed"]);
});

test("placeholder PNG is well formed (chunk CRCs and IDAT size)", () => {
  const png = readZip(
    scrubDocx(
      writeZip([...parts(body(BASE)), { name: "word/media/image1.png", data: Buffer.from("x") }]),
    ).buf,
  ).find((e) => e.name === "word/media/image1.png").data;
  let p = 8;
  let idat = Buffer.alloc(0);
  while (p < png.length) {
    const len = png.readUInt32BE(p);
    const type = png.subarray(p + 4, p + 8);
    assert.equal(png.readUInt32BE(p + 8 + len), crc32(png.subarray(p + 4, p + 8 + len)));
    if (type.toString() === "IDAT") idat = Buffer.concat([idat, png.subarray(p + 8, p + 8 + len)]);
    p += 12 + len;
  }
  assert.equal(p, png.length);
  assert.equal(inflateSync(idat).length, 1 + 3); // one filter byte + one RGB pixel
});

test("bookmark names and REF/PAGEREF targets survive; quoted field text is scrubbed", () => {
  const x = scrubOne(
    "word/document.xml",
    `<w:document ${W}><w:body><w:bookmarkStart w:id="1" w:name="_Toc123"/><w:hyperlink w:anchor="_Toc123"/><w:instrText> PAGEREF _Toc123 \\h </w:instrText><w:instrText> HYPERLINK "https://client.example/a" </w:instrText></w:body></w:document>`,
  );
  assert.match(x, /w:name="_Toc123"/);
  assert.match(x, /w:anchor="_Toc123"/);
  assert.match(x, /PAGEREF _Toc123/);
  assert.doesNotMatch(x, /client/);
});

test("duplicate zip entries fail Gate 2; a missing part alone does not set orderChanged", () => {
  const ent = parts(body(BASE));
  const dup = writeZip([...ent, ent[2]]);
  const r = compareDocx(orig, dup);
  assert.deepEqual(r.duplicateEntryNames, ["saved:word/document.xml"]);
  assert.ok(!gate2Pass(r));
  const r2 = compareDocx(orig, writeZip(ent.filter((e) => e.name !== "word/numbering.xml")));
  assert.equal(r2.orderChanged, false);
});

test("a long document with one edit is compared, not refused", () => {
  const many = Array.from({ length: 8000 }, (_, i) => P(String(20000000 + i), `Para ${i}`));
  const edited = [...many];
  edited[4000] = P("20004000", "Para edited");
  const r = compareDocx(docx(many), docx(edited));
  assert.equal(r.document.changes.length, 1);
  assert.equal(r.document.changes[0].kind, "mod");
});

// --- Controls added for the PR 2757 review, round 2 ---------------------------

test("numeric references to markup characters stay escaped; bad code points don't throw", () => {
  assert.equal(scrubChars("a&#60;b&#38;c&#34;&#x3E;"), "x&#60;x&#38;x&#34;&#x3E;");
  assert.equal(scrubChars("&#x110000;&#99999999;"), "&#x110000;&#99999999;");
  const x = scrubOne(
    "word/document.xml",
    `<w:document ${W}><w:body><w:p><w:r><w:t>1 &#60; 2</w:t></w:r></w:p></w:body></w:document>`,
  );
  assert.match(x, /<w:t>0 &#60; 0<\/w:t>/);
});

test("field instructions split over runs are joined; unquoted names scrubbed; keywords kept", () => {
  const fld = (...instr) =>
    `<w:r><w:fldChar w:fldCharType="begin"/></w:r>${instr.map((t) => `<w:r><w:instrText xml:space="preserve">${t}</w:instrText></w:r>`).join("")}<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>shown</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`;
  const x = scrubOne(
    "word/document.xml",
    `<w:document ${W}><w:body><w:bookmarkStart w:id="1" w:name="_Ref9"/><w:p>${fld(" MERGEFIELD Client", "Name \\* MERGEFORMAT ")}${fld(" INCLUDETEXT C:\\\\Clients\\\\Acme.docx ")}${fld(' TOC \\o "1-3" \\h ')}${fld(' HYPERLINK \\l "_Ref9" \\o "Acme tip" ')}<w:r><w:delInstrText> MERGEFIELD Secret </w:delInstrText></w:r></w:p></w:body></w:document>`,
  );
  assert.doesNotMatch(x, /Client|Name|Acme|Secret/);
  assert.match(x, /> MERGEFIELD Xxxxxx</);
  assert.match(x, /\\\* MERGEFORMAT/);
  assert.match(x, /> INCLUDETEXT /);
  assert.match(x, /TOC \\o "1-3" \\h/);
  assert.match(x, /\\l "_Ref9"/);
  assert.equal(leakCount([{ name: "word/document.xml", data: Buffer.from(x) }]), 0);
  const raw = `<w:document ${W}><w:body><w:p>${fld(" MERGEFIELD Client", "Name ")}</w:p></w:body></w:document>`;
  // The field instruction and the shown result text.
  assert.equal(leakCount([{ name: "word/document.xml", data: Buffer.from(raw) }]), 2);
});

test("VML, DrawingML tooltips and single-quoted attributes are scrubbed and leak-checked", () => {
  const raw = `<w:document ${W}><w:body><v:shape id="s1" alt="Acme logo"><v:imagedata o:title="Acme"/><v:textpath string="Acme Draft"/></v:shape><a:hlinkClick r:id="rId1" tooltip="Acme site"/><w:ins w:id="2" w:author='Jane Roe'/></w:body></w:document>`;
  // The shape id "s1" is a user-visible name too.
  assert.equal(leakCount([{ name: "word/document.xml", data: Buffer.from(raw) }]), 6);
  const x = scrubOne("word/document.xml", raw);
  assert.doesNotMatch(x, /Acme|Jane|Roe/);
  assert.match(x, /w:author='Xxxx Xxx'/);
  assert.equal(leakCount([{ name: "word/document.xml", data: Buffer.from(x) }]), 0);
  assert.match(x, /v:shape id="x0"/);
});

test("two far-apart edits in a long document are both found", () => {
  const many = Array.from({ length: 8000 }, (_, i) => P(String(30000000 + i), `Para ${i}`));
  const edited = [...many];
  edited[100] = P("30000100", "Para edited A");
  edited[7900] = P("30007900", "Para edited B");
  const r = compareDocx(docx(many), docx(edited));
  assert.deepEqual(
    r.document.changes.map((c) => [c.kind, c.path]),
    [
      ["mod", "body/w:p[a100,b100]"],
      ["mod", "body/w:p[a7900,b7900]"],
    ],
  );
});

test("zip reader refuses a CRC mismatch, a size mismatch and a renamed local header", () => {
  const good = writeZip([{ name: "a.xml", data: Buffer.from("<a>hello</a>") }]);
  const cd = good.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  const crcBad = Buffer.from(good);
  crcBad.writeUInt32LE((crcBad.readUInt32LE(cd + 16) ^ 1) >>> 0, cd + 16);
  assert.throws(() => readZip(crcBad), /CRC mismatch/);
  const sizeBad = Buffer.from(good);
  sizeBad.writeUInt32LE(99, cd + 24);
  assert.throws(() => readZip(sizeBad), /size mismatch/);
  const nameBad = Buffer.from(good);
  nameBad[30] = "b".charCodeAt(0); // local header's file name
  assert.throws(() => readZip(nameBad), /local header names/);
});

test("a bookmark moved within a paragraph is caught, with or without an edit", () => {
  const a =
    '<w:p><w:r><w:t>Hello </w:t></w:r><w:bookmarkStart w:id="1" w:name="b"/><w:r><w:t>world</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>';
  const moved =
    '<w:p><w:bookmarkStart w:id="1" w:name="b"/><w:r><w:t>Hello </w:t></w:r><w:r><w:t>world</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>';
  assert.ok(!paragraphDetail(a, moved).markersSame);
  // An edit before the bookmark shifts it by the edit's length: allowed.
  const shifted = a.replace("Hello ", "Hello there ");
  assert.ok(paragraphDetail(a, shifted).markersSame);
  // An edit before the bookmark that leaves it at its old offset has moved it.
  const stale =
    '<w:p><w:r><w:t>Hi wor</w:t></w:r><w:bookmarkStart w:id="1" w:name="b"/><w:r><w:t>ld</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>';
  assert.ok(!paragraphDetail(a, stale).markersSame);
  assert.ok(
    paragraphDetail(
      a,
      '<w:p><w:r><w:t>Hi </w:t></w:r><w:bookmarkStart w:id="1" w:name="b"/><w:r><w:t>world</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>',
    ).markersSame,
  );
});

test("new run properties: the run's own rPr, not one inside w:rPrChange", () => {
  const a =
    '<w:p><w:r><w:rPr><w:b/><w:rPrChange w:id="1" w:author="x"><w:rPr/></w:rPrChange></w:rPr><w:t>A</w:t></w:r></w:p>';
  const b = a.replace("</w:p>", "<w:r><w:rPr><w:i/></w:rPr><w:t>B</w:t></w:r></w:p>");
  assert.deepEqual(paragraphDetail(a, b).newRunsForeignRPr, ["<w:rPr><w:i/></w:rPr>"]);
  const same = a.replace("</w:p>", a.slice(5, -6) + "</w:p>");
  assert.deepEqual(paragraphDetail(a, same).newRunsForeignRPr, []);
});

test("an inserted paragraph beside an edited one is paired by paraId", () => {
  const b = [...BASE];
  b.splice(1, 1, P("1000000A", "Inserted"), P("10000002", "Beta two edited"));
  const r = compareDocx(orig, docx(b));
  const kinds = r.document.changes.map((c) => `${c.kind}:${c.path}`).sort();
  assert.deepEqual(kinds, ["ins:body/w:p[1]", "mod:body/w:p[a1,b2]"]);
});

test("a container that differs only outside its children is still reported", () => {
  const b = [...BASE];
  // Only the closing tag differs: no child changes, so the fallback must fire.
  b[2] = b[2].replace("</w:tr></w:tbl>", "</w:tr></w:tbl >");
  const r = compareDocx(orig, docx(b));
  assert.ok(!gate2Pass(r));
  assert.deepEqual(
    r.document.changes.map((c) => [c.kind, c.tag]),
    [["mod", "w:tbl"]],
  );
});

test('Gate 2 "ids" mode: added paragraph ids pass; anything else, or a lost id, fails', () => {
  const noIds = (x) => x.replace(/ w14:(paraId|textId)="[0-9A-F]{8}"/g, "");
  const plain = docx(BASE.map(noIds));
  const withIds = docx(BASE);
  const r = compareDocx(plain, withIds, { exceptions: "ids" });
  assert.ok(gate2Pass(r, { manualChecksPassed: true }), JSON.stringify(r));
  assert.deepEqual(r.idsAddedParts, ["word/document.xml"]);
  assert.deepEqual(r.w14NotIgnorableParts, ["word/document.xml"]);
  assert.ok(!gate2Pass(compareDocx(plain, withIds)));
  // An id dropped from the original is not an addition.
  const dropped = [...BASE];
  dropped[1] = dropped[1].replace('w14:paraId="10000002"', "");
  assert.ok(!gate2Pass(compareDocx(withIds, docx(dropped), { exceptions: "ids" })));
  // Ids plus a text change still fail.
  const both = [...BASE];
  both[1] = both[1].replace("Beta", "Beta!");
  assert.ok(!gate2Pass(compareDocx(plain, docx(both), { exceptions: "ids" })));
});

// --- Controls added for the PR 2757 review, round 3 ---------------------------

test("a long document changed everywhere is reported, not refused", () => {
  const many = Array.from({ length: 6000 }, (_, i) => P(String(40000000 + i), `Para ${i}`));
  const all = many.map((p) => p.replace("Para", "Edit"));
  const r = compareDocx(docx(many), docx(all));
  assert.equal(r.document.changes.length, 6000);
  assert.ok(r.document.changes.every((c) => c.kind === "mod"));
});

test("fields keep bookmark targets across parts and in w:fldSimple", () => {
  const doc = `<w:document ${W}><w:body><w:bookmarkStart w:id="1" w:name="ClauseRef"/><w:fldSimple w:instr=" REF ClauseRef \\h "/></w:body></w:document>`;
  const hdr = `<w:hdr ${W}><w:p><w:r><w:instrText> REF ClauseRef \\h </w:instrText></w:r></w:p></w:hdr>`;
  const src = writeZip([...parts(doc), { name: "word/header1.xml", data: Buffer.from(hdr) }]);
  const { buf, summary } = scrubDocx(src);
  const out = Object.fromEntries(readZip(buf).map((e) => [e.name, e.data.toString("utf8")]));
  assert.match(out["word/document.xml"], /w:instr=" REF ClauseRef \\h "/);
  assert.match(out["word/header1.xml"], /REF ClauseRef/);
  assert.equal(summary.leakedTextNodes, 0);
});

test("a UNC path in a field is scrubbed; only one-character switches are kept", () => {
  const instr = " INCLUDEPICTURE \\\\acme-fs\\clients\\AcmeCorp\\logo.png \\d ";
  const x = scrubOne(
    "word/document.xml",
    `<w:document ${W}><w:body><w:r><w:instrText>${instr}</w:instrText></w:r></w:body></w:document>`,
  );
  assert.doesNotMatch(x, /acme|clients|logo/i);
  assert.match(x, / \\d </);
  assert.equal(leakCount([{ name: "word/document.xml", data: Buffer.from(x) }]), 0);
  assert.equal(
    leakCount([
      { name: "word/document.xml", data: Buffer.from(`<w:instrText>${instr}</w:instrText>`) },
    ]),
    1,
  );
});

test("style, property and formula arguments of fields are kept", () => {
  const f = (t) =>
    scrubOne(
      "word/document.xml",
      `<w:document ${W}><w:body><w:r><w:instrText>${t}</w:instrText></w:r></w:body></w:document>`,
    );
  assert.match(f(' STYLEREF "Heading 1" '), / STYLEREF "Heading 1" /);
  assert.match(f(' TOC \\t "Heading 1,1" \\o "1-3" '), /\\t "Heading 1,1"/);
  assert.match(f(" DOCPROPERTY Title "), / DOCPROPERTY Title /);
  assert.match(f(" = SUM(ABOVE) "), / = SUM\(ABOVE\) /);
  assert.match(f(" = Total*7 "), / = Xxxxx\*0 /);
});

test("form fields: text-input default scrubbed; checkbox and dropdown values kept", () => {
  const x = scrubOne(
    "word/document.xml",
    `<w:document ${W}><w:body><w:ffData><w:checkBox><w:default w:val="true"/></w:checkBox></w:ffData><w:ffData><w:ddList><w:result w:val="2"/><w:listEntry w:val="Acme"/></w:ddList></w:ffData><w:ffData><w:textInput><w:default w:val="Jane Roe"/></w:textInput></w:ffData></w:body></w:document>`,
  );
  assert.match(x, /<w:default w:val="true"\/>/);
  assert.match(x, /<w:result w:val="2"\/>/);
  assert.doesNotMatch(x, /Acme|Jane|Roe/);
  assert.equal(leakCount([{ name: "word/document.xml", data: Buffer.from(x) }]), 0);
});

test("dropdowns, smart tags, custom XML attributes, level text, template and mail merge", () => {
  const doc = `<w:document ${W}><w:body><w:listItem w:displayText="Acme Holdings" w:value="Acme"/><w:smartTagPr><w:attr w:name="Street" w:val="12 Main St"/></w:smartTagPr></w:body></w:document>`;
  const num = `<w:numbering ${W}><w:lvl><w:lvlText w:val="Article %1."/></w:lvl></w:numbering>`;
  const settings = `<w:settings ${W}><w:mailMerge><w:connectString w:val="Provider=Acme;Data Source=C:\\Acme.xlsx"/><w:query w:val="SELECT * FROM Clients"/></w:mailMerge></w:settings>`;
  const custom = '<root xmlns:c="urn:x"><Client name="Acme" c:id="7">Acme</Client></root>';
  const app =
    "<Properties><Template>AcmeTemplate.dotm</Template><HyperlinkBase>https://acme.example</HyperlinkBase></Properties>";
  const src = [
    ...parts(doc, { "word/numbering.xml": num, "word/settings.xml": settings }),
    { name: "customXml/item1.xml", data: Buffer.from(custom) },
    { name: "docProps/app.xml", data: Buffer.from(app) },
  ];
  assert.ok(leakCount(src) >= 9);
  const { buf, summary } = scrubDocx(writeZip(src));
  const all = readZip(buf)
    .map((e) => e.data.toString("utf8"))
    .join("\n");
  assert.doesNotMatch(all, /Acme|Main|Clients|Article/);
  assert.match(all, /w:name="Street"/);
  assert.match(all, /w:val="Xxxxxxx %1\."/);
  assert.match(all, /xmlns:c="urn:x"/);
  assert.equal(summary.leakedTextNodes, 0);
});

test("a new run inside w:ins with foreign formatting is reported", () => {
  const a = "<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>A</w:t></w:r></w:p>";
  const b = a.replace(
    "</w:p>",
    '<w:ins w:id="1" w:author="x"><w:r><w:rPr><w:i/></w:rPr><w:t>B</w:t></w:r></w:ins></w:p>',
  );
  assert.deepEqual(paragraphDetail(a, b).newRunsForeignRPr, ["<w:rPr><w:i/></w:rPr>"]);
});

test("an added timestamp element fails Gate 2; a changed value passes", () => {
  const noMod = docx(BASE, {
    "docProps/core.xml": '<cp:coreProperties xmlns:cp="c" xmlns:dcterms="d"></cp:coreProperties>',
  });
  const withMod = docx(BASE, {
    "docProps/core.xml":
      '<cp:coreProperties xmlns:cp="c" xmlns:dcterms="d"><dcterms:modified>2026-12-17</dcterms:modified></cp:coreProperties>',
  });
  assert.ok(!gate2Pass(compareDocx(noMod, withMod)));
});

test("a third copy of an already-duplicated id, and single-quoted ids, are caught", () => {
  const twice = [...BASE, P("10000002", "dup")];
  const thrice = [...twice, P("10000002", "dup again")];
  assert.deepEqual(compareDocx(docx(twice), docx(thrice)).newDuplicateIds, ["paraId:10000002"]);
  const single = [...BASE, "<w:p w14:paraId='10000001'><w:r><w:t>x</w:t></w:r></w:p>"];
  assert.deepEqual(compareDocx(orig, docx(single)).newDuplicateIds, ["paraId:10000001"]);
});

// --- Controls added for the PR 2757 review, round 4 ---------------------------

const W_NO14 = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const idDoc = (root, ps) =>
  `<?xml version="1.0"?>\n<w:document ${root}><w:body>${ps.join("")}</w:body></w:document>`;
const p0 = (t, ids = "") => `<w:p${ids}><w:r><w:t>${t}</w:t></w:r></w:p>`;
const idsPass = (a, b) =>
  gate2Pass(compareDocx(writeZip(parts(a)), writeZip(parts(b)), { exceptions: "ids" }), {
    manualChecksPassed: true,
  });

test('"ids" mode: a moved, swapped or changed id fails', () => {
  const a = idDoc(W, [p0("one", ' w14:paraId="0000000A" w14:textId="0000000B"'), p0("two")]);
  const moved = idDoc(W, [p0("one"), p0("two", ' w14:paraId="0000000A" w14:textId="0000000B"')]);
  const textIdChanged = idDoc(W, [
    p0("one", ' w14:paraId="0000000A" w14:textId="0000000C"'),
    p0("two"),
  ]);
  const added = idDoc(W, [
    p0("one", ' w14:paraId="0000000A" w14:textId="0000000B"'),
    p0("two", ' w14:paraId="0000000D" w14:textId="77777777"'),
  ]);
  assert.ok(!idsPass(a, moved));
  assert.ok(!idsPass(a, textIdChanged));
  assert.ok(idsPass(a, added));
});

test('"ids" mode: the w14 declaration may be added, never dropped or changed', () => {
  const a = idDoc(W, [p0("one", ' w14:paraId="0000000A"')]);
  const dropped = idDoc(W_NO14, [p0("one", ' w14:paraId="0000000A"')]);
  const changed = idDoc(`${W_NO14} xmlns:w14="urn:other"`, [p0("one", ' w14:paraId="0000000A"')]);
  assert.ok(!idsPass(a, dropped));
  assert.ok(!idsPass(a, changed));
});

test('"ids" mode: adding w14 with mc:Ignorable passes and is not flagged', () => {
  const a = idDoc(W_NO14, [p0("one")]);
  const MC = 'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
  const good = idDoc(`${W_NO14} ${MC} xmlns:w14="${W.split('xmlns:w14="')[1]} mc:Ignorable="w14"`, [
    p0("one", ' w14:paraId="0000000A"'),
  ]);
  const r = compareDocx(writeZip(parts(a)), writeZip(parts(good)), { exceptions: "ids" });
  assert.ok(gate2Pass(r, { manualChecksPassed: true }), JSON.stringify(r));
  assert.deepEqual(r.w14NotIgnorableParts, []);
  const risky = idDoc(W, [p0("one", ' w14:paraId="0000000A"')]);
  const r2 = compareDocx(writeZip(parts(a)), writeZip(parts(risky)), { exceptions: "ids" });
  assert.ok(gate2Pass(r2, { manualChecksPassed: true }));
  assert.deepEqual(r2.w14NotIgnorableParts, ["word/document.xml"]);
  const unbound = idDoc(`${W} mc:Ignorable="w14"`, [p0("one", ' w14:paraId="0000000A"')]);
  assert.ok(!idsPass(a, unbound));
});

test("edit exceptions: a change before the root element is not allowed", () => {
  const s1 = `<?xml version="1.0" standalone="yes"?><w:settings ${W}><w:rsids><w:rsid w:val="00A1"/></w:rsids></w:settings>`;
  const s2 = `<?xml version="1.0"?><w:settings ${W}><w:rsids><w:rsid w:val="00A1"/><w:rsid w:val="00B2"/></w:rsids></w:settings>`;
  const r = compareDocx(
    docx(BASE, { "word/settings.xml": s1 }),
    docx(BASE, { "word/settings.xml": s2 }),
    {
      exceptions: "edit",
    },
  );
  assert.deepEqual(r.partsChanged, ["word/settings.xml"]);
});

test("formula fields keep bookmark names", () => {
  const x = scrubOne(
    "word/document.xml",
    `<w:document ${W}><w:body><w:bookmarkStart w:id="1" w:name="Price"/><w:r><w:instrText> = Price * Qty </w:instrText></w:r></w:body></w:document>`,
  );
  assert.match(x, / = Price \* Xxx /);
});

test("combining marks are scrubbed and leak-checked", () => {
  assert.equal(scrubChars("नमस्ते"), "xxxxxx");
  assert.equal(
    leakCount([{ name: "word/document.xml", data: Buffer.from("<w:t>xx\u094dx</w:t>") }]),
    1,
  );
});

test("a self-closing text input does not reach a later checkbox", () => {
  const x = scrubOne(
    "word/document.xml",
    `<w:document ${W}><w:body><w:ffData><w:textInput/></w:ffData><w:ffData><w:checkBox><w:default w:val="1"/></w:checkBox></w:ffData><w:ffData><w:textInput><w:default w:val="Acme"/></w:textInput></w:ffData></w:body></w:document>`,
  );
  assert.match(x, /<w:checkBox><w:default w:val="1"\/>/);
  assert.doesNotMatch(x, /Acme/);
});

test("leak check covers core properties, VML links and external relationship targets", () => {
  const core =
    '<cp:coreProperties xmlns:cp="c" xmlns:dc="d"><dc:creator>Jane Roe</dc:creator><dc:identifier>Matter 117</dc:identifier></cp:coreProperties>';
  const rels =
    '<Relationships xmlns="x"><Relationship Id="r" Target="https://acme.example" TargetMode="External"/></Relationships>';
  const doc = `<w:document ${W}><w:body><v:shape href="https://acme.example/deal"/></w:body></w:document>`;
  const src = parts(doc, { "docProps/core.xml": core, "word/_rels/document.xml.rels": rels });
  assert.equal(leakCount(src), 4);
  const { buf, summary } = scrubDocx(writeZip(src));
  assert.equal(summary.leakedTextNodes, 0);
  assert.doesNotMatch(
    readZip(buf)
      .map((e) => e.data.toString("utf8"))
      .join(""),
    /Jane|Matter|acme/,
  );
});

// --- Controls added for the PR 2757 review, round 5 ---------------------------

test("text in CDATA sections and comments is scrubbed and leak-checked", () => {
  const raw = `<w:document ${W}><w:body><!-- Client: Acme --><w:p><w:r><w:t><![CDATA[Acme Corp]]></w:t></w:r></w:p></w:body></w:document>`;
  // The comment, the CDATA text, and the part still needing normalization.
  assert.equal(leakCount([{ name: "word/document.xml", data: Buffer.from(raw) }]), 3);
  const x = scrubOne("word/document.xml", raw);
  assert.doesNotMatch(x, /Acme|Client|<!--|CDATA/);
  assert.match(x, /<w:t>Xxxx Xxxx<\/w:t>/);
});

test("table alt text, content-control last values and typed custom properties are scrubbed", () => {
  const doc = `<w:document ${W}><w:body><w:tblCaption w:val="Acme"/><w:tblDescription w:val="Acme settlement"/><w:comboBox w:lastValue="Acme"/></w:body></w:document>`;
  const custom =
    '<Properties xmlns:vt="v"><property name="MatterNo"><vt:i4>117</vt:i4></property><property name="Client"><vt:bstr>Acme</vt:bstr></property></Properties>';
  const src = [...parts(doc), { name: "docProps/custom.xml", data: Buffer.from(custom) }];
  assert.equal(leakCount(src), 5);
  const { buf, summary } = scrubDocx(writeZip(src));
  const all = readZip(buf)
    .map((e) => e.data.toString("utf8"))
    .join("");
  assert.doesNotMatch(all, /Acme|117/);
  assert.match(all, /<vt:i4>0<\/vt:i4>/);
  assert.equal(summary.leakedTextNodes, 0);
});

test("edit exceptions: an added relationship or style that reuses a key fails", () => {
  const rels = (extra) =>
    `<Relationships xmlns="x"><Relationship Id="rId1" Target="settings.xml"/>${extra}</Relationships>`;
  const a = docx(BASE);
  const dup = docx(BASE, {
    "word/_rels/document.xml.rels": rels('<Relationship Id="rId1" Target="comments.xml"/>'),
  });
  const fresh = writeZip([
    ...parts(body(BASE), {
      "word/_rels/document.xml.rels": rels(
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>',
      ),
    }),
    { name: "word/comments.xml", data: Buffer.from(`<w:comments ${W}/>`) },
  ]);
  assert.deepEqual(compareDocx(a, dup, { exceptions: "edit" }).partsChanged, [
    "word/_rels/document.xml.rels",
  ]);
  assert.deepEqual(compareDocx(a, fresh, { exceptions: "edit" }).partsChanged, []);
});

test('"ids" mode: an added id must be valid hex below 0x80000000 and on w:p or w:tr', () => {
  const a = idDoc(W, [p0("one")]);
  assert.ok(!idsPass(a, idDoc(W, [p0("one", ' w14:paraId="FFFFFFFF"')])));
  assert.ok(!idsPass(a, idDoc(W, [p0("one", ' w14:paraId="abc"')])));
  assert.ok(!idsPass(a, idDoc(W, ['<w:p><w:r w14:paraId="0000000A"><w:t>one</w:t></w:r></w:p>'])));
  assert.ok(idsPass(a, idDoc(W, [p0("one", ' w14:paraId="7FFFFFFF"')])));
});

test("a bookmark moved across a drawing or a page break is caught", () => {
  const a = '<w:p><w:bookmarkStart w:id="1"/><w:r><w:drawing/></w:r><w:r><w:t>Hi</w:t></w:r></w:p>';
  const b = '<w:p><w:r><w:drawing/></w:r><w:bookmarkStart w:id="1"/><w:r><w:t>Hi</w:t></w:r></w:p>';
  assert.ok(!paragraphDetail(a, b).markersSame);
  const c = a.replace("<w:drawing/>", '<w:br w:type="page"/>');
  const d = b.replace("<w:drawing/>", '<w:br w:type="page"/>');
  assert.ok(!paragraphDetail(c, d).markersSame);
});

test("DOCVARIABLE fields keep the variable name", () => {
  const x = scrubOne(
    "word/document.xml",
    `<w:document ${W}><w:body><w:docVar w:name="Client" w:val="Acme"/><w:r><w:instrText> DOCVARIABLE Client </w:instrText></w:r></w:body></w:document>`,
  );
  assert.match(x, / DOCVARIABLE Client /);
  assert.doesNotMatch(x, /Acme/);
});

test("leak check reads upper-case part names", () => {
  assert.equal(leakCount([{ name: "word/Header1.XML", data: Buffer.from("<w:t>Acme</w:t>") }]), 1);
});

test("custom XML keeps xsi: and xml: attributes", () => {
  const out = readZip(
    scrubDocx(
      writeZip([
        ...parts(body(BASE)),
        {
          name: "customXml/item1.xml",
          data: Buffer.from(
            '<r xmlns:xsi="i"><Field xsi:nil="true" xml:space="preserve" owner="Acme"/></r>',
          ),
        },
      ]),
    ).buf,
  )
    .find((e) => e.name === "customXml/item1.xml")
    .data.toString("utf8");
  assert.match(out, /xsi:nil="true" xml:space="preserve" owner="Xxxx"/);
});

// --- Controls added for the PR 2757 review, round 6 ---------------------------

const fieldDoc = (instr, extra = "") =>
  scrubOne(
    "word/document.xml",
    `<w:document ${W}><w:body>${extra}<w:r><w:instrText>${instr}</w:instrText></w:r></w:body></w:document>`,
  );

test("w:fldData payloads are zeroed and leak-checked", () => {
  const payload = Buffer.from("<EndNote>Acme v. Roe</EndNote>").toString("base64");
  const raw = `<w:document ${W}><w:body><w:r><w:fldChar w:fldCharType="begin"><w:fldData xml:space="preserve">${payload}</w:fldData></w:fldChar></w:r></w:body></w:document>`;
  assert.equal(leakCount([{ name: "word/document.xml", data: Buffer.from(raw) }]), 1);
  const x = scrubOne("word/document.xml", raw);
  const out = /<w:fldData[^>]*>([^<]*)</.exec(x)[1];
  assert.equal(Buffer.from(out, "base64").length, Buffer.from(payload, "base64").length);
  assert.equal(leakCount([{ name: "word/document.xml", data: Buffer.from(x) }]), 0);
});

test("formula fields keep cell references, switches and underscored bookmark names", () => {
  assert.match(fieldDoc(" = SUM(A1:A3) \\* MERGEFORMAT "), / = SUM\(A1:A3\) \\\* MERGEFORMAT /);
  assert.match(
    fieldDoc(" = Unit_Price * 2 ", '<w:bookmarkStart w:id="1" w:name="Unit_Price"/>'),
    / = Unit_Price \* 0 /,
  );
});

test("dates in custom properties and date controls, and glossary names, are replaced", () => {
  const custom =
    '<Properties xmlns:vt="v"><property name="ClosingDate"><vt:filetime>2027-03-01T00:00:00Z</vt:filetime></property></Properties>';
  const doc = `<w:document ${W}><w:body><w:sdtPr><w:date w:fullDate="2027-03-01T00:00:00Z"/></w:sdtPr></w:body></w:document>`;
  const gloss = `<w:glossaryDocument ${W}><w:docParts><w:docPart><w:docPartPr><w:name w:val="Acme Signature Block"/><w:category><w:name w:val="Acme"/></w:category><w:description w:val="For Acme"/></w:docPartPr></w:docPart></w:docParts></w:glossaryDocument>`;
  const src = [
    ...parts(doc),
    { name: "docProps/custom.xml", data: Buffer.from(custom) },
    { name: "word/glossary/document.xml", data: Buffer.from(gloss) },
  ];
  assert.equal(leakCount(src), 5);
  const { buf, summary } = scrubDocx(writeZip(src));
  const all = readZip(buf)
    .map((e) => e.data.toString("utf8"))
    .join("");
  assert.doesNotMatch(all, /2027|Acme/);
  assert.match(all, /<vt:filetime>2000-01-01T00:00:00Z<\/vt:filetime>/);
  assert.equal(summary.leakedTextNodes, 0);
});

test("paragraph scan ignores tab stops in w:pPr and text inside a drawing", () => {
  const a =
    '<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Hello</w:t></w:r><w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>Box</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r></w:p>';
  assert.equal(paragraphDetail(a, a).textBefore, "Hello\uFFFC");
  const b = a.replace("</w:tabs>", '<w:tab w:val="left" w:pos="1440"/></w:tabs>');
  const d = paragraphDetail(a, b);
  assert.ok(d.markersSame && !d.pPrSame);
});

test("SEQ names, TOC \\c names and ADDIN field types are kept", () => {
  assert.match(fieldDoc(" SEQ Table \\* ARABIC "), / SEQ Table /);
  assert.match(fieldDoc(' TOC \\c "Figure" '), /\\c "Figure"/);
  const z = fieldDoc(' ADDIN ZOTERO_ITEM CSL_CITATION {"title":"Acme"} ');
  assert.match(z, / ADDIN ZOTERO_ITEM /);
  assert.doesNotMatch(z, /Acme/);
});

test("edit exceptions: two sibling containers each gaining an allowed child pass", () => {
  const s1 = `<w:settings ${W}><w:rsids><w:rsid w:val="00A1"/></w:rsids><w:rsids><w:rsid w:val="00C1"/></w:rsids></w:settings>`;
  const s2 = `<w:settings ${W}><w:rsids><w:rsid w:val="00A1"/><w:rsid w:val="00A2"/></w:rsids><w:rsids><w:rsid w:val="00C1"/><w:rsid w:val="00C2"/></w:rsids></w:settings>`;
  const r = compareDocx(
    docx(BASE, { "word/settings.xml": s1 }),
    docx(BASE, { "word/settings.xml": s2 }),
    { exceptions: "edit" },
  );
  assert.deepEqual(r.partsChanged, []);
  assert.deepEqual(r.partsChangedAllowed, ["word/settings.xml"]);
});

// --- Controls added for the PR 2757 review, round 7 ---------------------------

test("a UTF-16 part is refused and counted as a leak", () => {
  const utf16 = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from('<?xml version="1.0" encoding="UTF-16"?><r>Привет</r>', "utf16le"),
  ]);
  const src = [...parts(body(BASE)), { name: "customXml/item1.xml", data: utf16 }];
  assert.equal(leakCount(src), leakCount(parts(body(BASE))) + 1);
  const { buf, summary } = scrubDocx(writeZip(src));
  assert.ok(summary.flagged.includes("customXml/item1.xml: not UTF-8, not scrubbed"));
  assert.ok(summary.leakedTextNodes > 0);
  // Passed through byte for byte, not mangled.
  assert.ok(
    readZip(buf)
      .find((e) => e.name === "customXml/item1.xml")
      .data.equals(utf16),
  );
});

test("building-block references are scrubbed with the glossary name's mapping", () => {
  const doc = `<w:document ${W}><w:body><w:sdt><w:sdtPr><w:placeholder><w:docPart w:val="Acme Signature Block"/></w:placeholder></w:sdtPr></w:sdt></w:body></w:document>`;
  const gloss = `<w:glossaryDocument ${W}><w:docParts><w:docPart><w:docPartPr><w:name w:val="Acme Signature Block"/></w:docPartPr></w:docPart></w:docParts></w:glossaryDocument>`;
  const src = [...parts(doc), { name: "word/glossary/document.xml", data: Buffer.from(gloss) }];
  const out = Object.fromEntries(
    readZip(scrubDocx(writeZip(src)).buf).map((e) => [e.name, e.data.toString("utf8")]),
  );
  const ref = /<w:docPart w:val="([^"]*)"/.exec(out["word/document.xml"])[1];
  const name = /<w:name w:val="([^"]*)"/.exec(out["word/glossary/document.xml"])[1];
  assert.equal(ref, name);
  assert.doesNotMatch(ref, /Acme/);
});

test("damage beside the edit inside one hyperlink is not contiguous", () => {
  const run = (rpr, t) => `<w:r>${rpr}<w:t>${t}</w:t></w:r>`;
  const a = `<w:p><w:hyperlink r:id="rId1">${run("<w:rPr><w:b/></w:rPr>", "One")}${run("", " two ")}${run("<w:rPr><w:b/></w:rPr>", "three")}</w:hyperlink></w:p>`;
  const b = `<w:p><w:hyperlink r:id="rId1">${run("<w:rPr><w:b/></w:rPr>", "Uno")}${run("", " two ")}${run("", "three")}</w:hyperlink></w:p>`;
  assert.equal(paragraphDetail(a, b).changedBlockContiguous, false);
  const clean = a.replace(">One<", ">Uno<");
  assert.equal(paragraphDetail(a, clean).changedBlockContiguous, true);
});

test("only a real date picture after \\@ is kept", () => {
  const f = (t) =>
    scrubOne(
      "word/document.xml",
      `<w:document ${W}><w:body><w:r><w:instrText>${t}</w:instrText></w:r></w:body></w:document>`,
    );
  assert.match(f(' DATE \\@ "MMMM d, yyyy" '), /"MMMM d, yyyy"/);
  assert.match(f(' DATE \\@ "h:mm AM/PM" '), /"h:mm AM\/PM"/);
  assert.doesNotMatch(f(' DATE \\@ "Mammy" '), /Mammy/);
});

test("written zip entries carry a valid DOS date (1980-01-01)", () => {
  const z = writeZip([{ name: "a.xml", data: Buffer.from("<a/>") }]);
  assert.equal(z.readUInt16LE(12), 0x0021); // local header date
  const cd = z.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.equal(z.readUInt16LE(cd + 14), 0x0021); // central header date
});

// --- Controls added for the PR 2757 review, round 8 ---------------------------

test("fail closed: text under an unexpected prefix or element is counted", () => {
  const ns0 =
    '<ns0:document xmlns:ns0="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><ns0:body><ns0:p><ns0:r><ns0:t>Acme Corp settlement</ns0:t></ns0:r></ns0:p></ns0:body></ns0:document>';
  // The text, and the main namespace bound to a prefix other than "w".
  assert.equal(leakCount([{ name: "word/document.xml", data: Buffer.from(ns0) }]), 2);
  const { summary } = scrubDocx(
    writeZip([
      ...parts(body(BASE)).filter((e) => e.name !== "word/document.xml"),
      { name: "word/document.xml", data: Buffer.from(ns0) },
    ]),
  );
  assert.ok(summary.leakedTextNodes > 0);
  // Structural text (numbers, app metadata, enumerations) is not a leak.
  const app =
    "<Properties><Application>Microsoft Office Word</Application><Pages>3</Pages></Properties>";
  assert.equal(leakCount([{ name: "docProps/app.xml", data: Buffer.from(app) }]), 0);
});

test("custom XML parts are found case-insensitively", () => {
  const out = readZip(
    scrubDocx(
      writeZip([
        ...parts(body(BASE)),
        {
          name: "CustomXML/item1.xml",
          data: Buffer.from('<r><Client name="Acme">Acme Holdings</Client></r>'),
        },
      ]),
    ).buf,
  )
    .find((e) => e.name === "CustomXML/item1.xml")
    .data.toString("utf8");
  assert.doesNotMatch(out, /Acme/);
});

test("web add-in settings and chart references are scrubbed", () => {
  const we =
    '<we:webextension><we:properties><we:property name="matter" value="&quot;Acme v. Roe 117&quot;"/></we:properties></we:webextension>';
  const chart = "<c:chartSpace><c:f>Clients!$A$1</c:f></c:chartSpace>";
  const src = [
    ...parts(body(BASE)),
    { name: "word/webextensions/webextension1.xml", data: Buffer.from(we) },
    { name: "word/charts/chart1.xml", data: Buffer.from(chart) },
  ];
  const { buf, summary } = scrubDocx(writeZip(src));
  const all = readZip(buf)
    .map((e) => e.data.toString("utf8"))
    .join("");
  assert.doesNotMatch(all, /Acme|Roe|Clients/);
  assert.match(all, /we:property name="matter"/);
  assert.equal(summary.leakedTextNodes, 0);
});

test('an attribute value holding a raw ">" is still scrubbed', () => {
  const x = scrubOne(
    "word/document.xml",
    `<w:document ${W}><w:body><wp:docPr id="1" name="Pic" descr="Acme > Beta logo"/></w:body></w:document>`,
  );
  assert.doesNotMatch(x, /Acme|Beta/);
  assert.match(x, /descr="Xxxx > Xxxx xxxx"/);
});

test("glossary styles keep their names; only the glossary document is scrubbed", () => {
  const styles = `<w:styles ${W}><w:style w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`;
  const out = readZip(
    scrubDocx(
      writeZip([
        ...parts(body(BASE)),
        { name: "word/glossary/styles.xml", data: Buffer.from(styles) },
      ]),
    ).buf,
  )
    .find((e) => e.name === "word/glossary/styles.xml")
    .data.toString("utf8");
  assert.match(out, /w:val="heading 1"/);
});

test("a media file with a prototype-key extension does not crash", () => {
  const { summary } = scrubDocx(
    writeZip([
      ...parts(body(BASE)),
      { name: "docProps/thumbnail.constructor", data: Buffer.from("x") },
    ]),
  );
  assert.ok(summary.flagged.includes("docProps/thumbnail.constructor: binary not scrubbed"));
});

test("directory entries pass through without a flag", () => {
  const { summary } = scrubDocx(
    writeZip([...parts(body(BASE)), { name: "word/", data: Buffer.alloc(0) }]),
  );
  assert.deepEqual(summary.flagged, []);
});

test("a container's closing-tag change is reported alongside its child changes", () => {
  const b = [...BASE];
  b[2] = b[2].replace("Cell A", "Cell A edited").replace("</w:tr></w:tbl>", "</w:tr></w:tbl >");
  const r = compareDocx(orig, docx(b));
  assert.ok(r.document.changes.some((c) => c.tag === "w:tbl" && c.kind === "mod"));
  assert.ok(r.document.changes.some((c) => c.path.includes("w:tc")));
});

// --- Controls added for the PR 2757 review, round 9 ---------------------------
import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const one = (name, x) => [{ name, data: Buffer.from(x) }];

test("fail closed: booleans pass; digits and mixed-content text are counted", () => {
  const custom =
    '<Properties><property name="x"><vt:bool>true</vt:bool></property><property name="y"><vt:filetime>2000-01-01T00:00:00Z</vt:filetime></property></Properties>';
  assert.equal(leakCount(one("docProps/custom.xml", custom)), 0);
  assert.equal(leakCount(one("word/document.xml", "<ns0:p><ns0:t>117</ns0:t></ns0:p>")), 1);
  assert.equal(leakCount(one("word/document.xml", "<ns0:p>Acme<ns0:r/></ns0:p>")), 1);
});

test("an ADDIN payload glued to its type (Citavi) is scrubbed", () => {
  const z = fieldDoc(" ADDIN CitaviPlaceholder{eyJBY21lIjoiUm9lIn0=} ");
  assert.match(z, / ADDIN /);
  assert.doesNotMatch(z, /eyJ|Citavi/);
});

test("numeric property values are scrubbed in custom.xml only", () => {
  const vals = "<vt:vector><vt:i4>3</vt:i4></vt:vector>";
  assert.match(
    scrubOne("docProps/app.xml", `<Properties><HeadingPairs>${vals}</HeadingPairs></Properties>`),
    /<vt:i4>3</,
  );
  assert.match(
    scrubOne(
      "docProps/custom.xml",
      '<Properties><property name="Matter"><vt:i4>117</vt:i4></property></Properties>',
    ),
    /<vt:i4>0</,
  );
  assert.equal(leakCount(one("docProps/app.xml", `<Properties>${vals}</Properties>`)), 0);
  assert.equal(
    leakCount(one("docProps/custom.xml", "<Properties><vt:i4>117</vt:i4></Properties>")),
    1,
  );
});

test("a row whose own tag changed is still descended into its cells", () => {
  const b = [...BASE];
  b[2] = b[2].replace("<w:tr>", '<w:tr w:rsidR="00A1">').replace("Cell B", "Cell Q");
  const r = compareDocx(orig, docx(b));
  assert.ok(r.document.changes.some((c) => c.tag === "w:tr" && c.kind === "mod"));
  assert.ok(r.document.changes.some((c) => c.path.includes("w:tc") && /Cell Q/.test(c.b ?? "")));
});

test("id-less paragraphs pair by similarity when counts differ", () => {
  const NP = (t) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
  const a = [NP("Alpha one is a long opening paragraph"), NP("Beta two")];
  const b = [NP("Inserted"), NP("Alpha one is a long opening paragraph, edited"), NP("Beta two")];
  const ch = compareDocx(docx(a), docx(b)).document.changes;
  assert.ok(ch.some((c) => c.kind === "ins" && /Inserted/.test(c.b)));
  assert.ok(ch.some((c) => c.kind === "mod" && /edited/.test(c.b) && /Alpha/.test(c.a)));
});

test("edit mode: a part named like a prototype key does not crash", () => {
  const a = writeZip([...parts(body(BASE)), { name: "constructor", data: Buffer.from("<a></a>") }]);
  const b = writeZip([
    ...parts(body(BASE)),
    { name: "constructor", data: Buffer.from("<a><b/></a>") },
  ]);
  const r = compareDocx(a, b, { exceptions: "edit" });
  assert.ok(r.partsChanged.includes("constructor"));
});

test("the scrub CLI prints usage when a path is missing", () => {
  const script = fileURLToPath(new URL("./scrub.mjs", import.meta.url));
  const r = spawnSync(process.execPath, [script, "in.docx"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage:/);
});

// --- Controls added for the PR 2757 review, round 10 --------------------------

test("text beside a comment or CDATA inside a scrubbed element is scrubbed", () => {
  const raw = `<w:document ${W}><w:body><w:p><w:r><w:t>Acme Holdings <!--x--></w:t><w:t>Acme <![CDATA[Corp]]></w:t></w:r><w:r><w:instrText> HYPERLINK "https://acme.example"<!-- --></w:instrText></w:r></w:p></w:body></w:document>`;
  assert.ok(leakCount(one("word/document.xml", raw)) > 0);
  const x = scrubOne("word/document.xml", raw);
  assert.doesNotMatch(x, /Acme|Corp|acme/);
  assert.equal(leakCount(one("word/document.xml", x)), 0);
});

test("alt text on any DrawingML cNvPr (groups, SmartArt, chart shapes) is scrubbed", () => {
  for (const el of ["wpg:cNvPr", "wpc:cNvPr", "dsp:cNvPr", "cdr:cNvPr"]) {
    const raw = `<r><${el} id="0" name="" descr="Acme v. Roe chart"/></r>`;
    assert.equal(leakCount(one("word/diagrams/drawing1.xml", raw)), 1, el);
    assert.doesNotMatch(scrubOne("word/diagrams/drawing1.xml", raw), /Acme|Roe/);
  }
});

test("attributes written with spaces around = are scrubbed and checked", () => {
  const doc = `<w:document ${W}><w:body><w:ins w:id="1" w:author = "Jane Roe"><w:r><w:t>x</w:t></w:r></w:ins></w:body></w:document>`;
  assert.ok(leakCount(one("word/document.xml", doc)) > 0);
  assert.doesNotMatch(scrubOne("word/document.xml", doc), /Jane|Roe/);
  const rels =
    '<Relationships xmlns="x"><Relationship Id="r9" Target = "https://acme.example/deal" TargetMode = "External"/></Relationships>';
  assert.ok(leakCount(one("word/_rels/document.xml.rels", rels)) > 0);
  assert.match(
    scrubOne("word/_rels/document.xml.rels", rels),
    /Target="https:\/\/example\.com\/x"/,
  );
});

test("media named by its producer is renamed, with its references", () => {
  const rels =
    '<Relationships xmlns="x"><Relationship Id="rId1" Target="settings.xml"/><Relationship Id="rId7" Target="media/AcmeCorp_signature.png"/></Relationships>';
  const ct =
    '<Types xmlns="x"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/media/AcmeCorp_signature.png" ContentType="image/png"/></Types>';
  const src = writeZip(
    parts(body(BASE))
      .map((e) =>
        e.name === "word/_rels/document.xml.rels"
          ? { ...e, data: Buffer.from(rels) }
          : e.name === "[Content_Types].xml"
            ? { ...e, data: Buffer.from(ct) }
            : e,
      )
      .concat([
        { name: "word/media/AcmeCorp_signature.png", data: Buffer.from("x") },
        { name: "word/media/image1.png", data: Buffer.from("x") },
      ]),
  );
  assert.ok(leakCount(readZip(src)) > 0);
  const { buf, summary } = scrubDocx(src);
  assert.equal(summary.leakedTextNodes, 0);
  const out = readZip(buf);
  const all = out.map((e) => `${e.name}\n${e.data.toString("latin1")}`).join("\n");
  assert.doesNotMatch(all, /Acme/);
  assert.ok(out.some((e) => e.name === "word/media/m1.png"));
  assert.ok(out.some((e) => e.name === "word/media/image1.png"));
  assert.match(all, /Target="media\/m1\.png"/);
  assert.match(all, /PartName="\/word\/media\/m1\.png"/);
});

test("quoted and escaped literals in chart number formats are scrubbed", () => {
  const raw =
    '<c:chartSpace><c:numFmt formatCode="0&quot; Acme units&quot;" sourceLinked="0"/><c:formatCode>#,##0" Acme units";[Red]\\R0</c:formatCode></c:chartSpace>';
  assert.equal(leakCount(one("word/charts/chart1.xml", raw)), 2);
  const x = scrubOne("word/charts/chart1.xml", raw);
  assert.doesNotMatch(x, /Acme/);
  assert.match(x, /#,##0" Xxxx xxxxx";\[Red\]\\X0/);
  assert.match(x, /formatCode="0&quot; Xxxx xxxxx&quot;"/);
  assert.equal(leakCount(one("word/charts/chart1.xml", "<c:formatCode>0.00%</c:formatCode>")), 0);
});

test("nested comment fragments are removed until none is left", () => {
  const raw = `<w:document ${W}><w:body><w:p><w:r><w:t>x<!<!---->-- Acme --></w:t></w:r></w:p></w:body></w:document>`;
  const x = scrubOne("word/document.xml", raw);
  assert.doesNotMatch(x, /Acme|<!--/);
});

// --- Controls added for the PR 2757 review, round 11 --------------------------

test("an escaped operator in a formula field stays a valid entity", () => {
  const x = fieldDoc(" = IF(Total &lt; 100, 1, 0) ");
  assert.match(x, /&lt;/);
  assert.doesNotMatch(x, /Total|&xx;/);
});

test("signature-line signers and editing-permission users are scrubbed", () => {
  const raw = `<w:document ${W}><w:body><w:permStart w:id="1" w:ed="jroe@acme.com"/><v:shape><o:signatureline v:ext="edit" o:suggestedsigner="Jane Roe" o:suggestedsigner2="General Counsel" o:suggestedsigneremail="jane@acme.com"/></v:shape></w:body></w:document>`;
  assert.equal(leakCount(one("word/document.xml", raw)), 4);
  assert.doesNotMatch(scrubOne("word/document.xml", raw), /Roe|acme|Counsel/);
});

test("attribute values with raw newlines are scrubbed and checked", () => {
  const raw = `<w:document ${W}><w:body><wp:docPr id="1" name="Pic" descr="Acme Corp\nsettlement chart"/></w:body></w:document>`;
  assert.equal(leakCount(one("word/document.xml", raw)), 2); // name and descr
  assert.doesNotMatch(scrubOne("word/document.xml", raw), /Acme|settlement/);
});

test("a Word namespace under another prefix is refused", () => {
  const people =
    '<ns1:people xmlns:ns1="http://schemas.microsoft.com/office/word/2012/wordml"><ns1:person ns1:author="Jane Roe"/></ns1:people>';
  assert.ok(leakCount(one("word/people.xml", people)) > 0);
  const { summary } = scrubDocx(
    writeZip([...parts(body(BASE)), { name: "word/people.xml", data: Buffer.from(people) }]),
  );
  assert.ok(
    summary.flagged.includes("word/people.xml: non-standard namespace prefix, not scrubbed"),
  );
  // Person attributes are matched under any prefix too.
  assert.doesNotMatch(scrubOne("word/x.xml", '<r><q:c q:author="Jane Roe"/></r>'), /Jane/);
});

test("a renamed media file never takes an existing name", () => {
  const { buf } = scrubDocx(
    writeZip([
      ...parts(body(BASE)),
      { name: "word/media/m1.png", data: Buffer.from("x") },
      { name: "word/media/AcmeLogo.png", data: Buffer.from("x") },
    ]),
  );
  const names = readZip(buf).map((e) => e.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.includes("word/media/m2.png"));
});

test("repeated identical paragraphs re-paired by the fallback are not reported", () => {
  const NP = (t) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
  const a = ["<w:p/>", NP("One"), "<w:p/>", NP("Two"), "<w:p/>"];
  const b = ["<w:p/>", NP("Uno"), "<w:p/>", NP("Dos"), "<w:p/>"];
  const ch = compareDocx(docx(a), docx(b)).document.changes;
  assert.ok(ch.every((c) => c.a !== c.b));
});

test("a zip entry name without the UTF-8 flag is read as CP437", () => {
  // A stored one-entry archive, flags 0, with "é" as CP437 byte 0x82.
  const name = Buffer.from([...Buffer.from("word/media/caf"), 0x82, ...Buffer.from(".png")]);
  const data = Buffer.from("x");
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(1, 18);
  local.writeUInt32LE(1, 22);
  local.writeUInt16LE(name.length, 26);
  const cen = Buffer.alloc(46);
  cen.writeUInt32LE(0x02014b50, 0);
  cen.writeUInt32LE(crc, 16);
  cen.writeUInt32LE(1, 20);
  cen.writeUInt32LE(1, 24);
  cen.writeUInt16LE(name.length, 28);
  const cdStart = 30 + name.length + 1;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + name.length, 12);
  end.writeUInt32LE(cdStart, 16);
  const zip = Buffer.concat([local, name, data, cen, name, end]);
  assert.equal(readZip(zip)[0].name, "word/media/caf\u00e9.png");
});

// --- Controls added for the PR 2757 review, round 12 --------------------------

test("an end tag with trailing space does not hide text", () => {
  const raw = `<w:document ${W}><w:body><w:p><w:r><w:t>Acme Holdings</w:t ></w:r><w:r><w:instrText> HYPERLINK "https://acme.example" </w:instrText ></w:r></w:p></w:body></w:document>`;
  assert.ok(leakCount(one("word/document.xml", raw)) > 0);
  const x = scrubOne("word/document.xml", raw);
  assert.doesNotMatch(x, /Acme|acme/);
  assert.equal(leakCount(one("word/document.xml", x)), 0);
});

test("a prefixed relationships part is refused", () => {
  const rels =
    '<p:Relationships xmlns:p="http://schemas.openxmlformats.org/package/2006/relationships"><p:Relationship Id="rId9" Target="https://acme-client.example/deal" TargetMode="External"/></p:Relationships>';
  assert.ok(leakCount(one("word/_rels/document.xml.rels", rels)) > 0);
  const { summary } = scrubDocx(
    writeZip([
      ...parts(body(BASE)).filter((e) => e.name !== "word/_rels/document.xml.rels"),
      { name: "word/_rels/document.xml.rels", data: Buffer.from(rels) },
    ]),
  );
  assert.ok(
    summary.flagged.includes(
      "word/_rels/document.xml.rels: non-standard namespace prefix, not scrubbed",
    ),
  );
});

test("percent-encoded media names are renamed with their links", () => {
  const rels =
    '<Relationships xmlns="x"><Relationship Id="rId1" Target="settings.xml"/><Relationship Id="rId7" Target="media/Acme%20Logo.png"/></Relationships>';
  const src = writeZip([
    ...parts(body(BASE), { "word/_rels/document.xml.rels": rels }),
    { name: "word/media/Acme%20Logo.png", data: Buffer.from("x") },
  ]);
  const { buf, summary } = scrubDocx(src);
  assert.equal(summary.leakedTextNodes, 0);
  const all = readZip(buf)
    .map((e) => `${e.name}\n${e.data.toString("latin1")}`)
    .join("\n");
  assert.doesNotMatch(all, /Acme/);
  assert.match(all, /Target="media\/m1\.png"/);
  // A link left pointing at a producer's name is counted.
  assert.equal(leakCount(one("word/_rels/document.xml.rels", rels)), 1);
});

test("relative positioning offsets are structural", () => {
  const raw = `<w:document ${W}><w:body><wp:positionH relativeFrom="margin"><wp14:pctPosHOffset>45000</wp14:pctPosHOffset></wp:positionH></w:body></w:document>`;
  assert.equal(leakCount(one("word/document.xml", raw)), 0);
});

test("a bookmark named with spaced = keeps its field references", () => {
  const x = fieldDoc(" REF Price \\h ", '<w:bookmarkStart w:id="1" w:name = "Price"/>');
  assert.match(x, / REF Price /);
});

test("edit mode: rels additions only in the document rels, and only to real parts", () => {
  const rels = (extra) =>
    `<Relationships xmlns="x"><Relationship Id="rId1" Target="settings.xml"/>${extra}</Relationships>`;
  const dangling = docx(BASE, {
    "word/_rels/document.xml.rels": rels('<Relationship Id="rId2" Target="missing.xml"/>'),
  });
  assert.deepEqual(compareDocx(orig, dangling, { exceptions: "edit" }).partsChanged, [
    "word/_rels/document.xml.rels",
  ]);
  const pkg = docx(BASE, {
    "_rels/.rels":
      '<Relationships xmlns="x"><Relationship Id="rId1" Target="word/document.xml"/><Relationship Id="rId2" Target="word/settings.xml"/></Relationships>',
  });
  assert.deepEqual(compareDocx(orig, pkg, { exceptions: "edit" }).partsChanged, ["_rels/.rels"]);
});

// --- Controls added for the PR 2757 review, round 13 --------------------------

test("custom XML attributes with non-ASCII names are scrubbed", () => {
  const x = scrubOne("customXml/item1.xml", '<r><Mandant Straße="Hauptstraße 12, Acme GmbH"/></r>');
  assert.doesNotMatch(x, /Acme|Haupt/);
  assert.equal(
    leakCount(one("customXml/item1.xml", '<r><Mandant Straße="Acme GmbH"/></r>')) > 0,
    true,
  );
});

test("prolog processing instructions other than the XML declaration are removed", () => {
  const raw =
    '<?xml version="1.0"?><?mso-infoPathSolution href="file:///C:/Users/JaneRoe/Acme.xsn"?><r><x>xx</x></r>';
  assert.ok(leakCount(one("customXml/item1.xml", raw)) > 0);
  const x = scrubOne("customXml/item1.xml", raw);
  assert.doesNotMatch(x, /JaneRoe|Acme|infoPath/);
  assert.match(x, /^<\?xml version="1\.0"\?>/);
});

test("a VML shape's user-visible id is scrubbed; Word's internal ids are kept", () => {
  const raw = `<w:document ${W}><w:body><v:shapetype id="_x0000_t202"/><v:shape id="Acme Signature Panel" type="#_x0000_t202" o:spid="_x0000_s1026"/></w:body></w:document>`;
  assert.equal(leakCount(one("word/document.xml", raw)), 1);
  const x = scrubOne("word/document.xml", raw);
  assert.doesNotMatch(x, /Acme/);
  assert.match(x, /id="_x0000_t202"/);
});

test("edit mode: only comment relationships and Overrides for real parts may be added", () => {
  const rels = (extra) =>
    `<Relationships xmlns="x"><Relationship Id="rId1" Target="settings.xml"/>${extra}</Relationships>`;
  const ext = docx(BASE, {
    "word/_rels/document.xml.rels": rels(
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://x.example" TargetMode="External"/>',
    ),
  });
  assert.deepEqual(compareDocx(orig, ext, { exceptions: "edit" }).partsChanged, [
    "word/_rels/document.xml.rels",
  ]);
  const ghost = docx(BASE, {
    "[Content_Types].xml":
      '<Types xmlns="x"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/ghost.xml" ContentType="x"/></Types>',
  });
  assert.deepEqual(compareDocx(orig, ghost, { exceptions: "edit" }).partsChanged, [
    "[Content_Types].xml",
  ]);
  const caseDup = docx(BASE, {
    "[Content_Types].xml":
      '<Types xmlns="x"><Default Extension="xml" ContentType="application/xml"/><Default Extension="XML" ContentType="application/xml"/></Types>',
  });
  assert.deepEqual(compareDocx(orig, caseDup, { exceptions: "edit" }).partsChanged, [
    "[Content_Types].xml",
  ]);
});

test("a percent-encoded media PartName is renamed and checked", () => {
  const ct =
    '<Types xmlns="x"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/media/Acme%20Logo.png" ContentType="image/png"/></Types>';
  const { buf, summary } = scrubDocx(
    writeZip([
      ...parts(body(BASE), { "[Content_Types].xml": ct }),
      { name: "word/media/Acme Logo.png", data: Buffer.from("x") },
    ]),
  );
  assert.equal(summary.leakedTextNodes, 0);
  const out = readZip(buf)
    .find((e) => e.name === "[Content_Types].xml")
    .data.toString("utf8");
  assert.match(out, /PartName="\/word\/media\/m1\.png"/);
  assert.equal(leakCount(one("[Content_Types].xml", ct)), 1);
});

test("a building-block category reference is scrubbed like the glossary name", () => {
  const x = scrubOne(
    "word/document.xml",
    `<w:document ${W}><w:body><w:docPartObj><w:docPartCategory w:val="Acme Clauses"/></w:docPartObj></w:body></w:document>`,
  );
  assert.match(x, /w:docPartCategory w:val="Xxxx Xxxxxxx"/);
});

// --- Controls added for the PR 2757 review, round 14 --------------------------

test("a marker shifted by an insert that repeats the next letters is kept", () => {
  const a =
    '<w:p><w:r><w:t>Hello </w:t></w:r><w:bookmarkStart w:id="1"/><w:r><w:t>world</w:t></w:r></w:p>';
  const b =
    '<w:p><w:r><w:t>Hello wide </w:t></w:r><w:bookmarkStart w:id="1"/><w:r><w:t>world</w:t></w:r></w:p>';
  assert.ok(paragraphDetail(a, b).markersSame);
  const moved =
    '<w:p><w:r><w:t>Hello wide wor</w:t></w:r><w:bookmarkStart w:id="1"/><w:r><w:t>ld</w:t></w:r></w:p>';
  assert.ok(!paragraphDetail(a, moved).markersSame);
});

test("edit mode: an added Override must be a comment part this save added", () => {
  const ct = (extra) =>
    `<Types xmlns="x"><Default Extension="xml" ContentType="application/xml"/>${extra}</Types>`;
  const retype = docx(BASE, {
    "[Content_Types].xml": ct(
      '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>',
    ),
  });
  assert.deepEqual(compareDocx(orig, retype, { exceptions: "edit" }).partsChanged, [
    "[Content_Types].xml",
  ]);
  const good = writeZip([
    ...parts(body(BASE), {
      "[Content_Types].xml": ct(
        '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>',
      ),
    }),
    { name: "word/comments.xml", data: Buffer.from(`<w:comments ${W}/>`) },
  ]);
  assert.deepEqual(compareDocx(orig, good, { exceptions: "edit" }).partsChanged, []);
});

test("mail-merge subject and field mappings, doc locations and invalid URLs are scrubbed", () => {
  const settings = `<w:settings ${W}><w:mailMerge><w:mailSubject w:val="Your Acme settlement"/><w:odso><w:fieldMapData><w:name w:val="AcmeClientName"/><w:mappedName w:val="Acme Last"/></w:fieldMapData></w:odso></w:mailMerge></w:settings>`;
  assert.equal(leakCount(one("word/settings.xml", settings)), 3);
  assert.doesNotMatch(scrubOne("word/settings.xml", settings), /Acme/);
  const doc = `<w:document ${W}><w:body><w:hyperlink w:docLocation="Acme deal"/><a:hlinkClick r:id="" invalidUrl="acme://x"/></w:body></w:document>`;
  assert.equal(leakCount(one("word/document.xml", doc)), 2);
  assert.doesNotMatch(scrubOne("word/document.xml", doc), /Acme|acme/);
  // A form field's w:name outside a field map is still kept.
  const ff = `<w:document ${W}><w:body><w:ffData><w:name w:val="Text1"/></w:ffData></w:body></w:document>`;
  assert.match(scrubOne("word/document.xml", ff), /w:name w:val="Text1"/);
});

test("a part with a DOCTYPE is refused", () => {
  const raw = '<!DOCTYPE r SYSTEM "file:///C:/Acme/intake.dtd"><r/>';
  assert.equal(leakCount(one("customXml/item1.xml", raw)), 1);
  const { summary } = scrubDocx(
    writeZip([...parts(body(BASE)), { name: "customXml/item1.xml", data: Buffer.from(raw) }]),
  );
  assert.ok(summary.flagged.includes("customXml/item1.xml: DOCTYPE, not scrubbed"));
});

test("the CLI removes a stale output on refusal and names no entry on a bad zip", () => {
  const dir = mkdtempSync(join(tmpdir(), "scrub-"));
  const script = fileURLToPath(new URL("./scrub.mjs", import.meta.url));
  const out = join(dir, "out.docx");
  writeFileSync(out, "stale");
  const bad = join(dir, "bad.docx");
  writeFileSync(bad, Buffer.from("PK not a zip AcmeCorp_signature.png"));
  const r = spawnSync(process.execPath, [script, bad, out], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.ok(!existsSync(out));
  assert.doesNotMatch(r.stderr + r.stdout, /Acme/);
  rmSync(dir, { recursive: true, force: true });
});

// --- Controls added for the PR 2757 review, round 15 --------------------------

test("a CDATA opener inside a comment does not swallow real markup", () => {
  const raw = `<w:document ${W}><w:body><!-- <![CDATA[ --><w:p><w:r><w:t>Acme Corp</w:t></w:r></w:p><w:p><w:r><w:t><![CDATA[x]]></w:t></w:r></w:p></w:body></w:document>`;
  const x = scrubOne("word/document.xml", raw);
  assert.doesNotMatch(x, /Acme/);
  assert.match(x, /<w:t>Xxxx Xxxx<\/w:t>/);
  assert.equal(leakCount(one("word/document.xml", x)), 0);
});

test("the CLI refuses to scrub a file onto itself and keeps it", () => {
  const dir = mkdtempSync(join(tmpdir(), "scrub-"));
  const script = fileURLToPath(new URL("./scrub.mjs", import.meta.url));
  const f = join(dir, "client.docx");
  writeFileSync(f, orig);
  const r = spawnSync(process.execPath, [script, f, f], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.ok(existsSync(f));
  rmSync(dir, { recursive: true, force: true });
});

test("a UTF-16 rels part stays refused after a media rename", () => {
  const rels = Buffer.from(
    '\ufeff<Relationships><Relationship Id="r" Target="https://acme.example" TargetMode="External"/></Relationships>',
    "utf16le",
  );
  const { summary } = scrubDocx(
    writeZip([
      ...parts(body(BASE)).filter((e) => e.name !== "word/_rels/document.xml.rels"),
      { name: "word/_rels/document.xml.rels", data: rels },
      { name: "word/media/AcmeLogo.png", data: Buffer.from("x") },
    ]),
  );
  assert.ok(summary.flagged.includes("word/_rels/document.xml.rels: not UTF-8, not scrubbed"));
  assert.ok(leakCount([{ name: "word/_rels/document.xml.rels", data: rels }]) > 0);
});

test("hover tooltips, control names, custom schema elements and macro names are scrubbed", () => {
  const raw = `<w:document ${W}><w:body><a:rPr><a:hlinkMouseOver r:id="" tooltip="Acme v. Roe"/></a:rPr><w:customXml w:element="AcmeMatter"/><w:control w:name="AcmeClientPicker"/><w:entryMacro w:val="AcmeFill"/></w:body></w:document>`;
  assert.equal(leakCount(one("word/document.xml", raw)), 4);
  assert.doesNotMatch(scrubOne("word/document.xml", raw), /Acme/);
});

test("a field or payload element holding a child element is counted", () => {
  const raw = `<w:document ${W}><w:body><w:r><w:instrText> HYPERLINK "https://acme.example/deal"<w:tab/></w:instrText></w:r></w:body></w:document>`;
  assert.ok(leakCount(one("word/document.xml", raw)) > 0);
  const { summary } = scrubDocx(
    writeZip([
      ...parts(body(BASE)).filter((e) => e.name !== "word/document.xml"),
      { name: "word/document.xml", data: Buffer.from(raw) },
    ]),
  );
  assert.ok(summary.leakedTextNodes > 0);
});

test("part names not shaped like Word's are counted and never printed", () => {
  const { summary } = scrubDocx(
    writeZip([
      ...parts(body(BASE)),
      { name: "word/activeX/AcmeClientPicker.bin", data: Buffer.from("x") },
      { name: "word/embeddings/Microsoft_AcmeMergerModel.xlsx", data: Buffer.from("x") },
    ]),
  );
  assert.ok(summary.leakedTextNodes > 0);
  assert.doesNotMatch(JSON.stringify(summary), /Acme/);
  // Word's own embedding names stay generic.
  assert.equal(
    leakCount([
      { name: "word/embeddings/Microsoft_Excel_Worksheet1.xlsx", data: Buffer.from("x") },
    ]),
    0,
  );
});

test("edit mode: a changed closing tag on an allowed part fails", () => {
  const s2 = `<w:settings ${W}><w:rsids><w:rsid w:val="00A1"/><w:rsid w:val="00B2"/></w:rsids ></w:settings>`;
  assert.deepEqual(
    compareDocx(orig, docx(BASE, { "word/settings.xml": s2 }), { exceptions: "edit" }).partsChanged,
    ["word/settings.xml"],
  );
});

test("duplicate ids are counted in upper-case .XML parts too", () => {
  const hdr = (ps) => `<w:hdr ${W}>${ps}</w:hdr>`;
  const a = writeZip([
    ...parts(body(BASE)),
    { name: "word/Header1.XML", data: Buffer.from(hdr("")) },
  ]);
  const b = writeZip([
    ...parts(body(BASE)),
    { name: "word/Header1.XML", data: Buffer.from(hdr(P("10000002", "Dup"))) },
  ]);
  assert.ok(compareDocx(a, b).newDuplicateIds.length > 0);
});

// --- Controls added for the PR 2757 review, round 16 --------------------------

const SCRIPT = fileURLToPath(new URL("./scrub.mjs", import.meta.url));

test("the CLI knows the input by identity, not spelling (a hard link)", () => {
  const dir = mkdtempSync(join(tmpdir(), "scrub-"));
  const f = join(dir, "Client.docx");
  writeFileSync(f, orig);
  const alias = join(dir, "client-alias.docx");
  linkSync(f, alias);
  const r = spawnSync(process.execPath, [SCRIPT, f, alias], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.ok(existsSync(f) && existsSync(alias));
  rmSync(dir, { recursive: true, force: true });
});

test("an unreadable input still removes a stale output", () => {
  const dir = mkdtempSync(join(tmpdir(), "scrub-"));
  const out = join(dir, "out.docx");
  writeFileSync(out, "stale");
  const r = spawnSync(process.execPath, [SCRIPT, join(dir, "missing.docx"), out], {
    encoding: "utf8",
  });
  assert.equal(r.status, 2);
  assert.ok(!existsSync(out));
  rmSync(dir, { recursive: true, force: true });
});

test("the CLI runs when reached through a symlinked directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "scrub-"));
  const link = join(dir, "tools");
  // A junction needs no privilege on Windows; elsewhere the type is ignored.
  symlinkSync(dirname(SCRIPT), link, process.platform === "win32" ? "junction" : "dir");
  const r = spawnSync(process.execPath, [join(link, "scrub.mjs"), "only-one-arg"], {
    encoding: "utf8",
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage:/);
  rmSync(dir, { recursive: true, force: true });
});

test('"ids" mode: text that looks like an id attribute still counts as a change', () => {
  const a = idDoc(W, [p0("Total")]);
  assert.ok(!idsPass(a, idDoc(W, [p0('Total w14:textId="0000000A"')])));
});

test('"ids" mode: any added id needs the Word and validator checks', () => {
  const a = idDoc(W, [p0("one")]);
  const r = compareDocx(
    writeZip(parts(a)),
    writeZip(parts(idDoc(W, [p0("one", ' w14:paraId="0000000A"')]))),
    {
      exceptions: "ids",
    },
  );
  assert.ok(
    !gate2Pass(r) && gate2Pass(r, { manualChecksPassed: true }) && gate2NeedsManualChecks(r),
  );
  assert.ok(
    !gate2NeedsManualChecks(
      compareDocx(writeZip(parts(a)), writeZip(parts(a)), { exceptions: "ids" }),
    ),
  );
});

test("app-property names are structural only in docProps/app.xml", () => {
  assert.equal(leakCount(one("docProps/app.xml", "<Properties><Lines>12</Lines></Properties>")), 0);
  assert.equal(
    leakCount(one("word/webextensions/webextension1.xml", "<r><Lines>Acme Holdings</Lines></r>")),
    1,
  );
});

test("sensitivity labels, chartEx parts and glossary media are Word's own", () => {
  assert.equal(leakCount([{ name: "docMetadata/LabelInfo.xml", data: Buffer.from("<r/>") }]), 0);
  assert.equal(leakCount([{ name: "word/charts/chartEx1.xml", data: Buffer.from("<r/>") }]), 0);
  const { summary } = scrubDocx(
    writeZip([
      ...parts(body(BASE)),
      { name: "word/glossary/media/image1.png", data: Buffer.from("x") },
    ]),
  );
  assert.deepEqual(summary.flagged, []);
  assert.equal(summary.mediaReplaced, 1);
});

// --- Controls added for the PR 2757 review, round 17 --------------------------

test("ActiveX values, section titles, placeholders, address fields and diagram prompts are scrubbed", () => {
  const ax = '<ax:ocx><ax:ocxPr ax:name="Caption" ax:value="Acme Corp approve"/></ax:ocx>';
  assert.equal(leakCount(one("word/activeX/activeX1.xml", ax)), 1);
  assert.doesNotMatch(scrubOne("word/activeX/activeX1.xml", ax), /Acme/);
  assert.match(scrubOne("word/activeX/activeX1.xml", ax), /ax:name="Caption"/);
  const doc = `<w:document ${W}><w:body><w15:sectionTitle w15:val="Acme parties"/><w:customXmlPr><w:placeholder w:val="Acme name"/></w:customXmlPr></w:body></w:document>`;
  assert.equal(leakCount(one("word/document.xml", doc)), 2);
  assert.doesNotMatch(scrubOne("word/document.xml", doc), /Acme/);
  const st = `<w:settings ${W}><w:mailMerge><w:addressFieldName w:val="AcmeClient"/></w:mailMerge></w:settings>`;
  assert.doesNotMatch(scrubOne("word/settings.xml", st), /Acme/);
  const dgm = '<dgm:dataModel><dgm:prSet phldrT="Acme step"/></dgm:dataModel>';
  assert.doesNotMatch(scrubOne("word/diagrams/data1.xml", dgm), /Acme/);
});

test("a marker moved across tracked-deleted text is caught", () => {
  const a = '<w:p><w:r><w:t>a</w:t></w:r><w:bookmarkStart w:id="1"/><w:r><w:t>bc</w:t></w:r></w:p>';
  const b =
    '<w:p><w:bookmarkStart w:id="1"/><w:del><w:r><w:delText>a</w:delText></w:r></w:del><w:r><w:t>bc</w:t></w:r></w:p>';
  assert.ok(!paragraphDetail(a, b).markersSame);
});

test("internal relationship targets must name Word-shaped parts", () => {
  const rels =
    '<Relationships xmlns="x"><Relationship Id="r5" Type="t" Target="../Clients/AcmeMatter117.xml"/></Relationships>';
  assert.equal(leakCount(one("word/_rels/document.xml.rels", rels)), 1);
  const ok =
    '<Relationships xmlns="x"><Relationship Id="r5" Type="t" Target="../customXml/item1.xml"/><Relationship Id="r6" Type="t" Target="theme/themeOverride1.xml"/></Relationships>';
  assert.equal(leakCount(one("word/_rels/document.xml.rels", ok)), 0);
});

test("edit mode: an allowed element added under the wrong parent fails", () => {
  const s2 = `<w:settings ${W}><w:docVars><w:rsid w:val="00FF"/></w:docVars><w:rsids><w:rsid w:val="00A1"/></w:rsids></w:settings>`;
  const s1 = `<w:settings ${W}><w:docVars></w:docVars><w:rsids><w:rsid w:val="00A1"/></w:rsids></w:settings>`;
  assert.deepEqual(
    compareDocx(docx(BASE, { "word/settings.xml": s1 }), docx(BASE, { "word/settings.xml": s2 }), {
      exceptions: "edit",
    }).partsChanged,
    ["word/settings.xml"],
  );
});

test("an unknown exceptions value is an error", () => {
  assert.throws(() => compareDocx(orig, orig, { exceptions: "Edit" }), /exceptions must be/);
});

// --- Controls added for the PR 2757 review, round 18 --------------------------

test("with unequal counts and no ids, a del pairs with the ins it matches best", () => {
  const X = "<w:p><w:r><w:t>Xavier wrote the opening paragraph here</w:t></w:r></w:p>";
  const Y = "<w:p><w:r><w:t>Yolanda wrote the closing paragraph</w:t></w:r></w:p>";
  const Y2 = "<w:p><w:r><w:t>Yolanda wrote the closing paragraph, edited</w:t></w:r></w:p>";
  const r = compareDocx(docx([X, Y]), docx([Y2]));
  const kinds = r.document.changes.map((c) => `${c.kind} ${c.path.replace(/^.*\//, "")}`);
  assert.deepEqual(kinds.sort(), ["del w:p[0]", "mod w:p[a1,b0]"]);
});

test("a bracketed currency literal in a number format is scrubbed and counted", () => {
  const chart =
    '<c:chartSpace><c:numFmt formatCode="[$Acme Corp-409]#,##0"/><c:formatCode>[$Acme-409]0</c:formatCode></c:chartSpace>';
  assert.equal(leakCount(one("word/charts/chart1.xml", chart)), 2);
  const out = scrubOne("word/charts/chart1.xml", chart);
  assert.doesNotMatch(out, /Acme/);
  assert.match(out, /\[\$Xxxx Xxxx-409\]#,##0/);
});

test("schema-library file paths in settings are scrubbed and counted", () => {
  const st = `<w:settings ${W} xmlns:sl="http://schemas.openxmlformats.org/schemaLibrary/2006/main"><sl:schemaLibrary><sl:schema sl:uri="urn:x" sl:manifestLocation="C:\\Users\\JaneRoe\\AcmeMatter\\m.xml" sl:schemaLocation="D:\\Acme\\s.xsd"/></sl:schemaLibrary></w:settings>`;
  assert.equal(leakCount(one("word/settings.xml", st)), 2);
  assert.doesNotMatch(scrubOne("word/settings.xml", st), /Acme|JaneRoe/);
});

test("Strict and web-extension namespaces under another prefix are refused", () => {
  const strict =
    '<ns0:document xmlns:ns0="http://purl.oclc.org/ooxml/wordprocessingml/main"><ns0:body/></ns0:document>';
  assert.ok(leakCount(one("word/document.xml", strict)) > 0);
  const we =
    '<x:webextension xmlns:x="http://schemas.microsoft.com/office/webextensions/webextension/2010/11"><x:properties><x:property name="m" value="Acme"/></x:properties></x:webextension>';
  assert.ok(leakCount(one("word/webextensions/webextension1.xml", we)) > 0);
});

test("an encoding declaration with spaces around = is still read as not UTF-8", () => {
  const data = Buffer.concat([
    Buffer.from('<?xml version="1.0" encoding = "windows-1252"?><r>'),
    Buffer.from([0xe9]),
    Buffer.from("</r>"),
  ]);
  const { summary } = scrubDocx(
    writeZip([...parts(body(BASE)), { name: "customXml/item1.xml", data }]),
  );
  assert.ok(
    summary.flagged.some((f) => /not UTF-8/.test(f)),
    summary.flagged.join("\n"),
  );
});

test("a floating-point custom property scrubs to a valid number", () => {
  const props =
    '<Properties xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><property name="p"><vt:r8>1.5E+10</vt:r8></property></Properties>';
  assert.match(scrubOne("docProps/custom.xml", props), /<vt:r8>0<\/vt:r8>/);
});

test("a field keeps a bookmark name written in another case", () => {
  const doc = `<w:document ${W}><w:body><w:p><w:bookmarkStart w:id="1" w:name="Price"/><w:r><w:instrText> REF price \\h </w:instrText></w:r></w:p></w:body></w:document>`;
  assert.match(scrubOne("word/document.xml", doc), / REF price \\h /);
});

test("a comment holding '<' before the root is removed by the scrub", () => {
  const doc = `<?xml version="1.0"?><!-- see <b> --><w:document ${W}><w:body/></w:document>`;
  const out = scrubOne("word/document.xml", doc);
  assert.doesNotMatch(out, /see/);
  assert.equal(leakCount(one("word/document.xml", out)), 0);
});

test('"ids" mode treats an upper-case .XML part like any other', () => {
  const h = (id) =>
    `<w:hdr ${W}><w:p${id ? ` w14:paraId="${id}"` : ""}><w:r><w:t>Head</w:t></w:r></w:p></w:hdr>`;
  const withPart = (x) =>
    writeZip([...parts(body(BASE)), { name: "word/Header1.XML", data: Buffer.from(x) }]);
  const r = compareDocx(withPart(h("")), withPart(h("2A2B2C2D")), { exceptions: "ids" });
  assert.deepEqual(r.idsAddedParts, ["word/Header1.XML"]);
});

// --- Controls added for the PR 2757 review, round 19 --------------------------

test("a part name with an extra dotted segment is not Word-shaped", () => {
  assert.equal(
    leakCount([{ name: "word/footer1.AcmeHoldings.xml", data: Buffer.from("<r/>") }]),
    1,
  );
  const rels =
    '<Relationships xmlns="x"><Relationship Id="r5" Type="t" Target="footer1.AcmeHoldings.xml"/></Relationships>';
  assert.equal(leakCount(one("word/_rels/document.xml.rels", rels)), 1);
});

test("an orphan content-type Override naming a client is counted", () => {
  const ct = (p) =>
    `<Types xmlns="x"><Override PartName="${p}" ContentType="application/xml"/></Types>`;
  assert.equal(leakCount(one("[Content_Types].xml", ct("/customXml/AcmeMatter117.xml"))), 1);
  assert.equal(leakCount(one("[Content_Types].xml", ct("/word/document.xml"))), 0);
});

test("a SmartArt custT flag survives the scrub", () => {
  const out = scrubOne(
    "word/diagrams/data1.xml",
    '<dgm:dataModel><dgm:prSet phldrT="Acme step" custT="1"/></dgm:dataModel>',
  );
  assert.match(out, /custT="1"/);
  assert.doesNotMatch(out, /Acme/);
});

const editChanged = (name, a, b) =>
  compareDocx(docx(BASE, { [name]: a }), docx(BASE, { [name]: b }), { exceptions: "edit" })
    .partsChanged;

test("edit mode: an added abstractNum after a num breaks schema order and fails", () => {
  const n = (inner) => `<w:numbering ${W}>${inner}</w:numbering>`;
  const a = n('<w:abstractNum w:abstractNumId="0"/><w:num w:numId="1"/>');
  assert.deepEqual(
    editChanged(
      "word/numbering.xml",
      a,
      n(
        '<w:abstractNum w:abstractNumId="0"/><w:num w:numId="1"/><w:abstractNum w:abstractNumId="9"/>',
      ),
    ),
    ["word/numbering.xml"],
  );
  assert.deepEqual(
    editChanged(
      "word/numbering.xml",
      a,
      n(
        '<w:abstractNum w:abstractNumId="0"/><w:abstractNum w:abstractNumId="9"/><w:num w:numId="1"/>',
      ),
    ),
    [],
  );
});

test("edit mode: whitespace added with no allowed element fails", () => {
  const s = (inner) => `<w:settings ${W}><w:rsids>${inner}</w:rsids></w:settings>`;
  assert.deepEqual(
    editChanged("word/settings.xml", s('<w:rsid w:val="00A1"/>'), s('<w:rsid w:val="00A1"/>\n')),
    ["word/settings.xml"],
  );
  assert.deepEqual(
    editChanged(
      "word/settings.xml",
      s('<w:rsid w:val="00A1"/>'),
      s('<w:rsid w:val="00A1"/>\n<w:rsid w:val="00B2"/>'),
    ),
    [],
  );
});

test("edit mode: an empty parent may gain its first allowed child", () => {
  assert.deepEqual(
    editChanged(
      "word/settings.xml",
      `<w:settings ${W}><w:rsids/></w:settings>`,
      `<w:settings ${W}><w:rsids><w:rsid w:val="00B2"/></w:rsids></w:settings>`,
    ),
    [],
  );
});

// --- Controls added for the PR 2757 review, round 20 --------------------------

test("letters written as character references in formulas and formats are scrubbed", () => {
  const doc = `<w:document ${W}><w:body><w:p><w:r><w:instrText> = x&#x41;&#x63;&#x6D;&#x65; * 2 </w:instrText></w:r></w:p></w:body></w:document>`;
  assert.equal(leakCount(one("word/document.xml", doc)), 1);
  const out = scrubOne("word/document.xml", doc);
  assert.doesNotMatch(out, /&#x41;|&#x63;/);
  assert.equal(leakCount(one("word/document.xml", out)), 0);
  const chart = "<c:chartSpace><c:formatCode>0\\&#x41;</c:formatCode></c:chartSpace>";
  assert.equal(leakCount(one("word/charts/chart1.xml", chart)), 1);
  assert.doesNotMatch(scrubOne("word/charts/chart1.xml", chart), /&#x41;/);
});

test("text or an unknown attribute in a relationship part is counted", () => {
  const rel = '<Relationship Id="rId1" Type="t" Target="styles.xml"/>';
  assert.equal(
    leakCount(
      one(
        "word/_rels/document.xml.rels",
        `<Relationships xmlns="x">${rel}Acme v. Roe</Relationships>`,
      ),
    ),
    1,
  );
  assert.equal(
    leakCount(
      one(
        "word/_rels/document.xml.rels",
        '<Relationships xmlns="x"><Relationship Id="rId1" Type="t" Target="styles.xml" Note="Acme"/></Relationships>',
      ),
    ),
    1,
  );
});

test("a linked VML text box keeps its chain, and distinct ids stay distinct", () => {
  const doc = `<w:document ${W} xmlns:v="urn:schemas-microsoft-com:vml"><w:body><v:shape id="Text Box 2"><v:textbox style="mso-next-textbox:#Text Box 3"/></v:shape><v:shape id="Text Box 3"><v:textbox/></v:shape></w:body></w:document>`;
  assert.equal(leakCount(one("word/document.xml", doc)), 3);
  const out = scrubOne("word/document.xml", doc);
  const [id2, id3] = [...out.matchAll(/<v:shape id="([^"]*)"/g)].map((m) => m[1]);
  assert.notEqual(id2, id3);
  assert.equal(/mso-next-textbox:#([^"]*)"/.exec(out)[1], id3);
  assert.equal(leakCount(one("word/document.xml", out)), 0);
});

test("edit mode: two siblings that swap places fail even with allowed additions", () => {
  const s = (inner) => `<w:settings ${W}>${inner}</w:settings>`;
  assert.deepEqual(
    editChanged(
      "word/settings.xml",
      s('<w:rsids><w:rsid w:val="00A1"/></w:rsids><w:rsids><w:rsid w:val="00A2"/></w:rsids>'),
      s(
        '<w:rsids><w:rsid w:val="00A2"/><w:rsid w:val="00B2"/></w:rsids><w:rsids><w:rsid w:val="00A1"/><w:rsid w:val="00B1"/></w:rsids>',
      ),
    ),
    ["word/settings.xml"],
  );
});

test("edit mode: an original already out of schema order is not blamed on the edit", () => {
  const n = (inner) => `<w:numbering ${W}>${inner}</w:numbering>`;
  assert.deepEqual(
    editChanged(
      "word/numbering.xml",
      n('<w:num w:numId="1"/><w:abstractNum w:abstractNumId="0"/>'),
      n('<w:num w:numId="1"/><w:abstractNum w:abstractNumId="0"/><w:num w:numId="2"/>'),
    ),
    [],
  );
});

// --- Controls added for the PR 2757 review, round 21 --------------------------

test('"ids" mode: an existing id moved, re-quoted or re-spaced fails', () => {
  const doc = (p) => body([p]);
  const ids = (a, b) =>
    compareDocx(
      docx([], { "word/document.xml": doc(a) }),
      docx([], { "word/document.xml": doc(b) }),
      {
        exceptions: "ids",
      },
    ).idsAddedParts;
  const orig = '<w:p w14:paraId="0A1B2C3D" w:rsidR="00A1"><w:r><w:t>x</w:t></w:r></w:p>';
  for (const saved of [
    '<w:p w:rsidR="00A1" w14:paraId="0A1B2C3D"><w:r><w:t>x</w:t></w:r></w:p>',
    "<w:p w14:paraId='0A1B2C3D' w:rsidR=\"00A1\"><w:r><w:t>x</w:t></w:r></w:p>",
    '<w:p\tw14:paraId="0A1B2C3D" w:rsidR="00A1"><w:r><w:t>x</w:t></w:r></w:p>',
  ])
    assert.deepEqual(ids(orig, saved), [], saved);
  assert.deepEqual(
    ids(
      '<w:p w:rsidR="00A1"><w:r><w:t>x</w:t></w:r></w:p>',
      '<w:p w:rsidR="00A1" w14:paraId="0A1B2C3D"><w:r><w:t>x</w:t></w:r></w:p>',
    ),
    ["word/document.xml"],
  );
});

// --- Controls added for the PR 2757 review, round 22 --------------------------

test("distinct building-block names and people keep distinct placeholders", () => {
  const doc = `<w:document ${W}><w:body><w:docPart w:val="Clause 1"/><w:docPart w:val="Clause 2"/><w:ins w:author="Jane Roe"/><w:ins w:author="John Doe"/></w:body></w:document>`;
  const out = scrubOne("word/document.xml", doc);
  const parts2 = [...out.matchAll(/w:docPart w:val="([^"]*)"/g)].map((m) => m[1]);
  const people = [...out.matchAll(/w:author="([^"]*)"/g)].map((m) => m[1]);
  assert.notEqual(parts2[0], parts2[1]);
  assert.notEqual(people[0], people[1]);
  assert.equal(leakCount(one("word/document.xml", out)), 0);
});

test("a chart cache number in exponent form scrubs to a valid number", () => {
  const out = scrubOne(
    "word/charts/chart1.xml",
    "<c:chartSpace><c:numCache><c:pt><c:v>1.4999999999999999E-2</c:v></c:pt></c:numCache></c:chartSpace>",
  );
  assert.match(out, /<c:v>0<\/c:v>/);
});

// styles.xml is not in the base package, so it is added to both sides.
const stylesChanged = (a, b) => {
  const z = (x) =>
    writeZip([...parts(body(BASE)), { name: "word/styles.xml", data: Buffer.from(x) }]);
  return compareDocx(z(a), z(b), { exceptions: "edit" }).partsChanged;
};

test("edit mode: an added default style or a copied style name fails", () => {
  const st = (extra) =>
    `<w:styles ${W}><w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style>${extra}</w:styles>`;
  const a = st("");
  assert.deepEqual(
    stylesChanged(
      a,
      st(
        '<w:style w:type="paragraph" w:default="1" w:styleId="SDNormal"><w:name w:val="SD"/></w:style>',
      ),
    ),
    ["word/styles.xml"],
  );
  assert.deepEqual(
    stylesChanged(
      a,
      st('<w:style w:type="paragraph" w:styleId="N2"><w:name w:val="normal"/></w:style>'),
    ),
    ["word/styles.xml"],
  );
  assert.deepEqual(
    stylesChanged(
      a,
      st('<w:style w:type="character" w:styleId="Em"><w:name w:val="Emphasis"/></w:style>'),
    ),
    [],
  );
});

test('"ids" mode: gate2Pass needs the manual checks to have passed', () => {
  const withIds = [...BASE];
  const plain = BASE.map((p) => p.replace(/ w14:paraId="\w+"/g, ""));
  const r = compareDocx(docx(plain), docx(withIds), { exceptions: "ids" });
  assert.ok(gate2NeedsManualChecks(r));
  assert.ok(!gate2Pass(r));
  assert.ok(gate2Pass(r, { manualChecksPassed: true }));
});

test("a single-character bullet is kept; longer level text is scrubbed", () => {
  const n = `<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="1"><w:lvlText w:val="o"/></w:lvl><w:lvl w:ilvl="2"><w:lvlText w:val="Article %1."/></w:lvl></w:abstractNum></w:numbering>`;
  const out = scrubOne("word/numbering.xml", n);
  assert.match(out, /w:lvlText w:val="o"/);
  assert.match(out, /w:lvlText w:val="Xxxxxxx %1\."/);
});

test("the CLI refuses a directory as the output path with exit 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "scrub-dir-"));
  try {
    const inp = join(dir, "in.docx");
    writeFileSync(inp, orig);
    const outDir = join(dir, "out");
    mkdirSync(outDir);
    writeFileSync(join(outDir, "keep"), "x");
    const r = spawnSync(process.execPath, [SCRIPT, inp, outDir], { encoding: "utf8" });
    assert.equal(r.status, 2, r.stderr);
    assert.doesNotMatch(r.stderr, /at .*\(/); // no stack trace
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Controls added for the PR 2757 review, round 23 --------------------------

test("custom XML text scrub leaves a tag with a raw '>' in an attribute intact", () => {
  const item =
    '<r xmlns:xsi="i"><Field note="a > b" xsi:nil="true" xmlns:ns1="urn:acme">v</Field></r>';
  const out = scrubOne("customXml/item1.xml", item);
  assert.match(out, /xsi:nil="xxxx"|xsi:nil="true"/);
  assert.match(out, /xmlns:ns1="urn:acme"/);
  assert.match(out, />x<\/Field>/);
});

test("gate2Pass refuses a result computed in edit mode", () => {
  const s2 = `<w:settings ${W}><w:rsids><w:rsid w:val="00A1"/><w:rsid w:val="00B2"/></w:rsids></w:settings>`;
  const r = compareDocx(orig, docx(BASE, { "word/settings.xml": s2 }), { exceptions: "edit" });
  assert.deepEqual(r.partsChanged, []);
  assert.ok(!gate2Pass(r, { manualChecksPassed: true }));
});

test('"ids" mode: a namespace declaration added with no id fails', () => {
  const a = `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:styleId="A"/></w:styles>`;
  const b = `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:style w:styleId="A"/></w:styles>`;
  const z = (x) =>
    writeZip([...parts(body(BASE)), { name: "word/styles.xml", data: Buffer.from(x) }]);
  const r = compareDocx(z(a), z(b), { exceptions: "ids" });
  assert.deepEqual(r.partsChanged, ["word/styles.xml"]);
});

test("unique placeholders stay unique for digit-only names", () => {
  const doc = `<w:document ${W} xmlns:v="urn:schemas-microsoft-com:vml"><w:body><v:shape id="1"/><v:shape id="2"/><v:shape id="3"/></w:body></w:document>`;
  const out = scrubOne("word/document.xml", doc);
  const ids = [...out.matchAll(/<v:shape id="([^"]*)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, 3, ids.join());
  assert.equal(leakCount(one("word/document.xml", out)), 0);
});

test("edit mode: a relationship type that only ends in /comments is not a comment link", () => {
  const rels = (extra) =>
    `<Relationships xmlns="x"><Relationship Id="rId1" Target="settings.xml"/>${extra}</Relationships>`;
  const ct = (extra) =>
    `<Types xmlns="x"><Default Extension="xml" ContentType="application/xml"/>${extra}</Types>`;
  const mk = (relExtra, ctExtra, withPart) =>
    writeZip([
      ...parts(body(BASE), {
        "word/_rels/document.xml.rels": rels(relExtra),
        "[Content_Types].xml": ct(ctExtra),
      }),
      ...(withPart ? [{ name: "word/comments.xml", data: Buffer.from("<w:comments/>") }] : []),
    ]);
  const ov =
    '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>';
  const bad = compareDocx(
    mk("", "", false),
    mk(
      '<Relationship Id="rId9" Type="http://example.com/x/comments" Target="comments.xml"/>',
      ov,
      true,
    ),
    { exceptions: "edit" },
  );
  assert.ok(bad.partsChanged.includes("word/_rels/document.xml.rels"), JSON.stringify(bad));
  const good = compareDocx(
    mk("", "", false),
    mk(
      '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>',
      ov,
      true,
    ),
    { exceptions: "edit" },
  );
  assert.ok(!good.partsChanged.includes("word/_rels/document.xml.rels"), JSON.stringify(good));
});

// --- Controls added for the PR 2757 review, round 24 --------------------------

test("a name already shaped like a placeholder is reserved, not shared", () => {
  const doc = `<w:document ${W} xmlns:v="urn:schemas-microsoft-com:vml"><w:body><v:shape id="0"/><v:shape id="1"/></w:body></w:document>`;
  const ids = [...scrubOne("word/document.xml", doc).matchAll(/<v:shape id="([^"]*)"/g)].map(
    (m) => m[1],
  );
  assert.equal(new Set(ids).size, 2, ids.join());
});

test("malformed XML in a saved part is reported, not thrown", () => {
  const bad = docx(BASE, { "word/settings.xml": `<w:settings ${W}><w:rsids>` });
  const r = compareDocx(orig, bad);
  assert.deepEqual(r.partsUnparsable, []); // settings.xml is compared as bytes here
  assert.ok(r.partsChanged.includes("word/settings.xml"));
  const badDoc = writeZip(
    parts(body(BASE)).map((e) =>
      e.name === "word/document.xml"
        ? { name: e.name, data: Buffer.from("<w:document><w:body>") }
        : e,
    ),
  );
  const r2 = compareDocx(orig, badDoc);
  assert.deepEqual(r2.partsUnparsable, ["word/document.xml"]);
  assert.ok(!gate2Pass(r2));
});

test("edit mode: a comment-typed entry must name a comment part", () => {
  const rels = (extra) =>
    `<Relationships xmlns="x"><Relationship Id="rId1" Target="settings.xml"/>${extra}</Relationships>`;
  const mk = (extra, withPart) =>
    writeZip([
      ...parts(body(BASE), { "word/_rels/document.xml.rels": rels(extra) }),
      ...(withPart ? [{ name: "word/media/image9.png", data: Buffer.from("x") }] : []),
    ]);
  const r = compareDocx(
    mk("", false),
    mk(
      '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="media/image9.png"/>',
      true,
    ),
    { exceptions: "edit" },
  );
  assert.ok(r.partsChanged.includes("word/_rels/document.xml.rels"), JSON.stringify(r));
});

test('"ids" mode: an id written inside another attribute\'s value is not an id', () => {
  const r = compareDocx(
    docx([], { "word/document.xml": body(['<w:p w:x="a"><w:r><w:t>x</w:t></w:r></w:p>']) }),
    docx([], {
      "word/document.xml": body([
        "<w:p w:x=\"a w14:paraId='0000000A'\"><w:r><w:t>x</w:t></w:r></w:p>",
      ]),
    }),
    { exceptions: "ids" },
  );
  assert.deepEqual(r.idsAddedParts, []);
  assert.ok(!gate2Pass(r, { manualChecksPassed: true }));
});
