import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { loadPmd } from "../../../src/server/file-io/pmd/file.js";
import { PmdLayout } from "../../../src/server/file-io/pmd/layout-engine.js";
import { allowedLink, checkPdf } from "../../../src/server/file-io/pmd/pdf-check.js";
import { handle } from "../../../src/server/file-io/pmd-pages-worker.js";

/**
 * The gate a `.pmd`'s PDF passes before it leaves the worker (pmd-render PDF
 * export plan, rev 3). The engine's own output must pass; anything a viewer
 * could act on, or that the reader cannot account for, must not.
 */

const fixtures = resolve(import.meta.dirname, "../../fixtures/pmd");
const engine = new WebAssembly.Module(
  readFileSync(resolve(import.meta.dirname, "../../../vendor/pmd-web/pmd.wasm")),
);

function pdfOf(text: string) {
  return handle({
    id: 1,
    kind: "pdf",
    module: engine as never,
    diskText: text,
    // The file's own tree, as the editor loads it: nothing unsaved.
    editedJson: JSON.stringify(loadPmd(text).tree),
    maxComments: 1000,
    maxBytes: 50 * 1024 * 1024,
  });
}

/**
 * A PDF in the engine's shape: each body a top-level object, numbered from 1,
 * then a Flate cross-reference stream, `startxref` and `%%EOF`.
 */
function build(bodies: string[], opts: { tail?: string; shift?: number } = {}): Uint8Array {
  let out = "%PDF-1.7\n%\xE2\xE3\xCF\xD3\n";
  const places: number[] = [];
  bodies.forEach((body, i) => {
    places.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const start = out.length;
  const size = bodies.length + 2;
  const rows = [Buffer.from([0, 0, 0, 0xff, 0xff])];
  for (const p of [...places, start])
    rows.push(Buffer.from([1, (p + (opts.shift ?? 0)) >> 8, (p + (opts.shift ?? 0)) & 0xff, 0, 0]));
  const table = deflateSync(Buffer.concat(rows));
  const head = Buffer.from(out, "latin1");
  const xref = Buffer.from(
    `${size - 1} 0 obj\n<< /Type /XRef /Size ${size} /W [1 2 2] /Root 1 0 R /Filter /FlateDecode /Length ${table.length} >>\nstream\n`,
    "latin1",
  );
  const end = Buffer.from(
    `\nendstream\nendobj\nstartxref\n${start}\n%%EOF\n${opts.tail ?? ""}`,
    "latin1",
  );
  return Uint8Array.from(Buffer.concat([head, xref, table, end]));
}

const PAGE = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Annots [4 0 R] >>";
const minimal = (catalog: string, annot: string, extra: string[] = []) =>
  build([
    `<< /Type /Catalog /Pages 2 0 R ${catalog} >>`,
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    PAGE,
    annot,
    ...extra,
  ]);
const LINK = (a: string) => `<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] ${a} >>`;

describe("the engine's own PDFs", () => {
  for (const name of ["article", "form", "invoice", "report"]) {
    it(`${name}.pmd exports and passes`, () => {
      const r = pdfOf(readFileSync(resolve(fixtures, `${name}.pmd`), "utf8"));
      expect(r).toMatchObject({ ok: true });
      const pdf = (r as { pdf: Uint8Array }).pdf;
      expect(Buffer.from(pdf.subarray(0, 5)).toString()).toBe("%PDF-");
    });
  }

  it("leaves the file's comments out, which the checker would refuse", () => {
    const text = readFileSync(resolve(fixtures, "report.pmd"), "utf8");
    // As the engine draws it with its comments: highlight and note annotations.
    const withComments = new PmdLayout(engine as never, text).pdf();
    expect(checkPdf(withComments)).toEqual({ ok: false, reason: "unreadable" });
    expect(pdfOf(text)).toMatchObject({ ok: true });
  });

  it("refuses links a PDF from Tandem may not carry, naming them in order", () => {
    const text = readFileSync(resolve(fixtures, "article.pmd"), "utf8").replace(
      "%PMD:body\n",
      "%PMD:body\nSee [a](javascript:alert(1)), [b](https://ok.example/) and <file:///etc/passwd>.\n\n",
    );
    expect(pdfOf(text)).toMatchObject({
      ok: false,
      failure: "links",
      links: ["javascript:alert(1)", "file:///etc/passwd"],
    });
  });
});

describe("checkPdf on hand-built files", () => {
  it("passes a plain link", () => {
    expect(checkPdf(minimal("", LINK("/A << /S /URI /URI (https://example.com/) >>")))).toEqual({
      ok: true,
    });
  });

  it("names a link to another scheme, and refuses a hex or UTF-16 one", () => {
    expect(checkPdf(minimal("", LINK("/A << /S /URI /URI (smb://host/x) >>")))).toEqual({
      ok: false,
      reason: "links",
      links: ["smb://host/x"],
    });
    expect(
      checkPdf(minimal("", LINK("/A << /S /URI /URI <68747470733A2F2F612E62> >>"))),
    ).toMatchObject({
      reason: "links",
    });
    expect(checkPdf(minimal("", LINK("/A << /S /URI /URI (\xFE\xFF\0h) >>")))).toMatchObject({
      reason: "links",
    });
  });

  it.each([
    ["an open action", "/OpenAction << /S /JavaScript /JS (x) >>", LINK("")],
    ["catalog actions", "/AA << >>", LINK("")],
    ["a launch action", "", LINK("/A << /S /Launch /F (calc.exe) >>")],
    ["a JavaScript action", "", LINK("/A << /S /JavaScript /JS (app.alert(1)) >>")],
    [
      "a chained action of another kind",
      "",
      LINK("/A << /S /URI /URI (https://a.b) /Next << /S /Launch >> >>"),
    ],
    ["a file specification as /F", "", LINK("/F (evil.exe)")],
    ["annotation actions", "", LINK("/AA << >>")],
    ["a file attachment", "", "<< /Type /Annot /Subtype /FileAttachment /Rect [0 0 1 1] >>"],
    ["a #-escaped key", "", LINK("/#4F#70enAction 1")],
    ["an XFA form", "/AcroForm << /Fields [] /XFA (x) >>", LINK("")],
    [
      "a key named like an object's own member",
      "",
      LINK("/constructor << /S /JavaScript /JS (x) >>"),
    ],
    ["a /toString key", "", LINK("/toString 1")],
  ])("refuses %s", (_what, catalog, annot) => {
    expect(checkPdf(minimal(catalog, annot))).toEqual({ ok: false, reason: "unreadable" });
  });

  it("takes /F as an annotation's flags", () => {
    expect(checkPdf(minimal("", LINK("/F 4")))).toEqual({ ok: true });
  });

  it("refuses an action key inside structure attributes", () => {
    const file = minimal("/StructTreeRoot 5 0 R", LINK(""), [
      "<< /Type /StructTreeRoot /K 6 0 R >>",
      "<< /S /P /P 5 0 R /A << /O /Layout /S /URI >> >>",
    ]);
    expect(checkPdf(file)).toEqual({ ok: false, reason: "unreadable" });
    const fine = minimal("/StructTreeRoot 5 0 R", LINK(""), [
      "<< /Type /StructTreeRoot /K 6 0 R >>",
      "<< /S /Table /P 5 0 R /A << /O /Table /Scope /Column >> >>",
    ]);
    expect(checkPdf(fine)).toEqual({ ok: true });
  });

  it("refuses a structure tree that loops back on itself", () => {
    const tree = (k: string) =>
      minimal("/StructTreeRoot 5 0 R", LINK(""), [
        "<< /Type /StructTreeRoot /K 6 0 R >>",
        `<< /S /P /P 5 0 R ${k} >>`,
      ]);
    expect(checkPdf(tree(""))).toEqual({ ok: true });
    expect(checkPdf(tree("/K 6 0 R"))).toEqual({ ok: false, reason: "unreadable" });
  });

  it("names an empty link", () => {
    expect(checkPdf(minimal("", LINK("/A << /S /URI /URI () >>")))).toEqual({
      ok: false,
      reason: "links",
      links: ["(empty link)"],
    });
  });

  it("takes only the attribute keys the engine writes", () => {
    const attrs = (a: string) =>
      minimal("/StructTreeRoot 5 0 R", LINK(""), [
        "<< /Type /StructTreeRoot /K 6 0 R >>",
        `<< /S /P /P 5 0 R /A ${a} >>`,
      ]);
    expect(checkPdf(attrs("<< /O /List /ListNumbering /Disc >>"))).toEqual({ ok: true });
    expect(checkPdf(attrs("<< /O /Layout /BBox [0 0 1 1] >>"))).toEqual({ ok: true });
    expect(checkPdf(attrs("<< /O /Layout /JS (x) >>"))).toEqual({
      ok: false,
      reason: "unreadable",
    });
    expect(checkPdf(attrs("<< /O /constructor /BBox [0 0 1 1] >>"))).toEqual({
      ok: false,
      reason: "unreadable",
    });
    expect(checkPdf(attrs("<< /O /Other /BBox [0 0 1 1] >>"))).toEqual({
      ok: false,
      reason: "unreadable",
    });
  });

  it("refuses a page tree or outline that loops back on itself", () => {
    const pages = build([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Count 1 /Kids [3 0 R 2 0 R] >>",
      PAGE.replace(" /Annots [4 0 R]", ""),
    ]);
    expect(checkPdf(pages)).toEqual({ ok: false, reason: "unreadable" });
    const outline = (next: string) =>
      minimal("/Outlines 5 0 R", LINK(""), [
        "<< /Type /Outlines /First 6 0 R /Last 6 0 R /Count 1 >>",
        `<< /Title (a) /Parent 5 0 R /Dest [3 0 R /XYZ 0 0 0] ${next} >>`,
      ]);
    expect(checkPdf(outline(""))).toEqual({ ok: true });
    expect(checkPdf(outline("/Next 6 0 R"))).toEqual({ ok: false, reason: "unreadable" });
  });

  it("takes an image's colour-key mask, and only as numbers in pairs", () => {
    const image = (mask: string) => {
      const data = "\xFF\xD8 startxref\n1\n%%EOF \xFF\xD9";
      return build([
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /XObject << /I 4 0 R >> >> /Contents 5 0 R >>",
        `<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 ${mask} /Filter /DCTDecode /Length ${data.length} >>\nstream\n${data}\nendstream`,
        "<< /Length 0 >>\nstream\n\nendstream",
      ]);
    };
    expect(checkPdf(image("/Mask [1 1 2 2 3 3]"))).toEqual({ ok: true });
    expect(checkPdf(image("/Mask [1 1 2]"))).toEqual({ ok: false, reason: "unreadable" });
    expect(checkPdf(image("/Mask 5 0 R"))).toEqual({ ok: false, reason: "unreadable" });
  });

  it("refuses an object nothing reaches", () => {
    expect(checkPdf(minimal("", LINK(""), ["<< /S /JavaScript /JS (x) >>"]))).toEqual({
      ok: false,
      reason: "unreadable",
    });
  });

  it("refuses a table that points elsewhere, and bytes after the end", () => {
    expect(checkPdf(minimal("", LINK("")))).toEqual({ ok: true });
    const bodies = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
      PAGE.replace(" /Annots [4 0 R]", ""),
    ];
    expect(checkPdf(build(bodies))).toEqual({ ok: true });
    expect(checkPdf(build(bodies, { shift: 1 }))).toEqual({ ok: false, reason: "unreadable" });
    expect(checkPdf(build(bodies, { tail: "1 0 obj\n<< >>\nendobj\n" }))).toEqual({
      ok: false,
      reason: "unreadable",
    });
  });

  it("refuses what is not a PDF", () => {
    expect(checkPdf(new TextEncoder().encode("<html>"))).toEqual({
      ok: false,
      reason: "unreadable",
    });
    expect(checkPdf(new Uint8Array())).toEqual({ ok: false, reason: "unreadable" });
  });
});

describe("allowedLink", () => {
  it.each([
    ["https://example.com/x", true],
    ["HTTP://example.com", true],
    ["mailto:a@b.c", true],
    ["mailto:a@b.c?subject=x", false],
    ["mailto:a%40b.c", false],
    ["https:///x", false],
    ["https://", false],
    ["//example.com", false],
    ["ftp://example.com", false],
    ["file:///etc/passwd", false],
    ["javascript:alert(1)", false],
  ])("%s → %s", (link, ok) => {
    expect(allowedLink(link)).toBe(ok);
  });
});
