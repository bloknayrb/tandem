/**
 * Child-walk oracle (#2610).
 *
 * The read paths that walked a Y.XmlFragment / Y.XmlElement with
 * `for (i < x.length) x.get(i)` — `extractTextWithBreaks`, `flatDocLength`,
 * `collectBlocks`, `getElementText`, `collectXmlTexts`, `yDocToMdast`,
 * `mergeInlineTail` — now iterate `x.toArray()`. Both visit the countable,
 * undeleted items in list order, so the outputs must be identical; this file
 * proves it by running each function twice, once as shipped and once with
 * `toArray` replaced by the old indexed form (`get(0)`, `get(1)`, …), over the
 * frozen populate corpus plus shapes the corpus lacks (Y.XmlHook children).
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { getAdapter } from "../../../src/server/file-io/index.js";
import { yDocToMdast } from "../../../src/server/file-io/mdast-ydoc.js";
import {
  collectBlocks,
  collectXmlTexts,
  extractTextWithBreaks,
  flatDocLength,
  getElementText,
  mergeInlineTail,
} from "../../../src/server/mcp/document-model.js";
import { withInternal } from "../../../src/shared/origins.js";

const CORPUS_DIR = fileURLToPath(new URL("../../fixtures/populate-equivalence/", import.meta.url));

const corpus = (): Array<[string, string]> =>
  readdirSync(CORPUS_DIR)
    .sort()
    .flatMap((sub) =>
      readdirSync(path.join(CORPUS_DIR, sub))
        .filter((n) => n.endsWith(".md"))
        .sort()
        .map((n): [string, string] => [
          `${sub}/${n}`,
          readFileSync(path.join(CORPUS_DIR, sub, n), "utf-8"),
        ]),
    );

/** Run `f` with `toArray` answering through the pre-#2610 indexed `get(i)` walk. */
function withIndexedWalk<T>(f: () => T): T {
  const spy = vi.spyOn(Y.XmlFragment.prototype, "toArray").mockImplementation(function (
    this: Y.XmlFragment,
  ) {
    return Array.from({ length: this.length }, (_, i) => this.get(i));
  });
  try {
    return f();
  } finally {
    spy.mockRestore();
  }
}

function readAll(doc: Y.Doc) {
  const top = doc.getXmlFragment("default").toArray();
  const elements = top.filter((n): n is Y.XmlElement => n instanceof Y.XmlElement);
  return {
    flat: extractTextWithBreaks(doc),
    length: flatDocLength(doc),
    blocks: collectBlocks(doc),
    perElement: elements.map((el) => ({
      text: getElementText(el),
      texts: collectXmlTexts(el).map((t) => [t.xmlText.toString(), t.offsetFromStart]),
    })),
    mdast: yDocToMdast(doc),
  };
}

async function mdDoc(content: string): Promise<Y.Doc> {
  const doc = new Y.Doc();
  doc.clientID = 1;
  const adapter = getAdapter("md");
  const prepared = await adapter.parse(content);
  withInternal(doc, () => adapter.apply(doc, prepared, { fileName: "walk.md" }));
  return doc;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("child walks: toArray() is output-identical to the indexed get(i) loop (#2610)", () => {
  it.each(corpus())("read paths over %s", async (_name, content) => {
    const doc = await mdDoc(content);
    const indexed = withIndexedWalk(() => readAll(doc));
    expect(readAll(doc)).toEqual(indexed);
  });

  it("read paths over Y.XmlHook children, top-level and nested", async () => {
    const doc = await mdDoc("# h\n\n> quote\n\n- a  \n  b\n- c\n\npara\n");
    withInternal(doc, () => {
      const hook = () => new Y.XmlHook("widget") as unknown as Y.XmlElement;
      const fragment = doc.getXmlFragment("default");
      fragment.insert(1, [hook()]);
      fragment.insert(fragment.length, [hook()]);
      (fragment.get(2) as Y.XmlElement).insert(0, [hook()]); // inside the blockquote
      const para = fragment.get(fragment.length - 2) as Y.XmlElement;
      para.insert(para.length, [hook()]);
    });
    const indexed = withIndexedWalk(() => readAll(doc));
    expect(readAll(doc)).toEqual(indexed);
  });

  it("mergeInlineTail produces the same update bytes", async () => {
    const run = async (indexed: boolean) => {
      const doc = await mdDoc("**a**  \nb *c*\n\nd  \ne  \n**f**\n");
      const fragment = doc.getXmlFragment("default");
      const merge = () =>
        withInternal(doc, () =>
          mergeInlineTail(fragment.get(0) as Y.XmlElement, fragment.get(1) as Y.XmlElement),
        );
      if (indexed) withIndexedWalk(merge);
      else merge();
      return Y.encodeStateAsUpdate(doc);
    };
    expect(await run(false)).toEqual(await run(true));
  });
});
