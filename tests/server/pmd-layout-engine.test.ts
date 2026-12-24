import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { PMD_SPEC_COMMIT } from "../../src/server/file-io/pmd/container.js";
import {
  checkPageSvg,
  PmdEngineError,
  PmdLayout,
  placeholderSvg,
  prepareForLayout,
  readInfo,
} from "../../src/server/file-io/pmd/layout-engine.js";

const root = path.resolve(import.meta.dirname, "../..");
const fixture = (name: string) => readFileSync(path.join(root, "tests/fixtures/pmd", name), "utf8");
const pin = JSON.parse(readFileSync(path.join(root, "vendor/pmd-web/pin.json"), "utf8")) as {
  sha256: string;
  maxMemoryBytes: number;
  specCommit: string;
};
const wasm = readFileSync(path.join(root, "vendor/pmd-web/pmd.wasm"));
let module: WebAssembly.Module;
beforeAll(async () => {
  module = await WebAssembly.compile(wasm);
});

function layout(text: string): PmdLayout {
  const prepared = prepareForLayout(text);
  if (!prepared.ok) throw new Error("not a .pmd");
  return new PmdLayout(module, prepared.text);
}

describe("the vendored module", () => {
  it("is the file pin.json names", () => {
    expect(createHash("sha256").update(wasm).digest("hex")).toBe(pin.sha256);
  });

  it("implements the spec version Tandem's reader follows", () => {
    // A spec bump moves PMD_SPEC_COMMIT; the engine must be rebuilt from a
    // pmd-rs commit whose spec submodule matches (scripts/build-pmd-wasm.mjs).
    expect(pin.specCommit).toBe(PMD_SPEC_COMMIT);
  });

  it("imports nothing", () => {
    expect(WebAssembly.Module.imports(module)).toEqual([]);
  });

  it("cannot grow past its memory cap", () => {
    const instance = new WebAssembly.Instance(module, {});
    const memory = instance.exports.memory as WebAssembly.Memory;
    const pages = memory.buffer.byteLength / 65536;
    expect(() => memory.grow(pin.maxMemoryBytes / 65536 - pages + 1)).toThrow(RangeError);
  });
});

describe("laying out the samples", () => {
  it.each([
    ["article.pmd", 4],
    ["report.pmd", 2],
    ["invoice.pmd", 1],
    ["form.pmd", 1],
  ])("%s has %i pages, each drawn as the writer's grammar", (name, pages) => {
    const l = layout(fixture(name));
    expect(l.info.pages).toBe(pages);
    expect(l.info.problems.filter((p) => !p.warning)).toEqual([]);
    for (let i = 0; i < pages; i++) expect(checkPageSvg(l.page(i))).toBe(true);
  });

  it("a file with no fonts has no pages and says why", () => {
    const l = layout(fixture("minimal.pmd"));
    expect(l.info.pages).toBe(0);
    expect(l.info.problems.map((p) => p.code)).toContain("no-font");
  });

  it("refuses a page that does not exist", () => {
    const l = layout(fixture("invoice.pmd"));
    expect(() => l.page(1)).toThrow(PmdEngineError);
    expect(() => l.page(-1)).toThrow(PmdEngineError);
  });
});

describe("what goes in", () => {
  it("removes a recorded layout, so pages come from the body", () => {
    const text = fixture("invoice.pmd").replace("%PMD:end\n", "%PMD:layout\nversion 1\n%PMD:end\n");
    const prepared = prepareForLayout(text);
    expect(prepared.ok && prepared.hadLayout).toBe(true);
    expect(prepared.ok && prepared.text.includes("%PMD:layout")).toBe(false);
  });

  it("replaces an SVG image with an empty box of its size", () => {
    const prepared = prepareForLayout(fixture("report.pmd"));
    if (!prepared.ok) throw new Error("not a .pmd");
    expect(prepared.replacedImages).toBe(1);
    const asset = prepared.text.split("\n%PMD:asset revenue-chart ")[1].split("\n%PMD:")[0];
    expect(asset).toBe(
      'image/svg+xml utf8\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 130 60"><rect width="100%" height="100%" fill="#e6e6e6"/></svg>',
    );
    expect(asset).not.toContain("<path");
  });

  it("copies only plain numbers from an SVG's root", () => {
    expect(placeholderSvg({ width: "10px", height: "5px" })).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10px" height="5px"><rect width="100%" height="100%" fill="#e6e6e6"/></svg>',
    );
    const text = fixture("report.pmd").replace(
      /%PMD:asset revenue-chart image\/svg\+xml utf8\n<svg[^>]*>/,
      '%PMD:asset revenue-chart image/svg+xml utf8\n<svg xmlns="http://www.w3.org/2000/svg" width="10" height="5&quot; onload=&quot;x">',
    );
    const prepared = prepareForLayout(text);
    expect(prepared.ok && prepared.text).not.toContain("onload");
  });

  it("says a file that is not PMD is not one", () => {
    expect(prepareForLayout("# hi\n")).toEqual({ ok: false, reason: "not-pmd" });
  });
});

describe("what comes out", () => {
  const page = () => layout(fixture("report.pmd")).page(0);

  it("refuses anything the writer does not draw", () => {
    const svg = page();
    expect(checkPageSvg(svg.replace("</defs>\n", "</defs>\n<script>x</script>\n"))).toBe(false);
    expect(checkPageSvg(svg.replace("<defs>", '<defs><a href="javascript:x">'))).toBe(false);
    expect(checkPageSvg(svg.replace('fill="#fff"', 'fill="url(http://x)"'))).toBe(false);
    expect(checkPageSvg(svg.slice(0, -1))).toBe(false);
  });

  it("refuses an SVG image that is not a placeholder", () => {
    const evil = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>').toString(
      "base64",
    );
    const line = `<image x="0.000" y="0.000" width="1.000" height="1.000" preserveAspectRatio="none" href="data:image/svg+xml;base64,${evil}"/>`;
    expect(checkPageSvg(page().replace("</svg>\n", `${line}\n</svg>\n`))).toBe(false);
  });

  it("allows the placeholder it made", () => {
    expect(page()).toContain("data:image/svg+xml;base64,");
    expect(checkPageSvg(page())).toBe(true);
  });
});

describe("readInfo", () => {
  it("calls an answer that is not a JSON object the module's bad output", () => {
    for (const bad of ["not json", "null", "3"]) {
      expect(() => readInfo(bad)).toThrow(
        expect.objectContaining({ name: expect.any(String), kind: "bad-output" }),
      );
    }
  });
});
