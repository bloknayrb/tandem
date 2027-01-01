/**
 * A `.pmd`'s unsaved-edits backup comes back as it was (`pmd/backup.ts`): its
 * boxes, form fields and keys as themselves, and what the user typed that only
 * looks like one as text.
 */
import { readdirSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Root, RootContent } from "mdast";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { openFromDisk } from "../../src/server/documents/open.js";
import { restoreDocumentFromBackup } from "../../src/server/documents/reload-family.js";
import { listDocBackups, snapshotUnsavedEdits } from "../../src/server/file-io/doc-backup.js";
import { loadMarkdown, pmdBackupText, saveMarkdown } from "../../src/server/file-io/markdown.js";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { backupAsPmd } from "../../src/server/file-io/pmd/backup.js";
import { loadPmd } from "../../src/server/file-io/pmd/file.js";
import { saveDocumentToDisk } from "../../src/server/mcp/document-service.js";
import { resolveAppDataDir } from "../../src/server/platform.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { withBrowser, withInternal } from "../../src/shared/origins.js";

const FIXTURES = path.join(import.meta.dirname, "../fixtures/pmd");

function docOf(tree: Root): Y.Doc {
  const doc = new Y.Doc();
  withInternal(doc, () => mdastToYDoc(doc, tree));
  return doc;
}

const fileOf = (body: string) => `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n%PMD:end\n`;
const fromPmd = (text: string) => docOf(loadPmd(text).tree);
/** What a document holds. The Markdown writer makes a line end inside a paragraph a space. */
const held = (doc: Y.Doc) => JSON.stringify(yDocToMdast(doc)).replaceAll("\\n", " ");

const restored = (backup: string) => fromPmd(backupAsPmd(backup));

const text = (value: string): RootContent =>
  ({ type: "paragraph", children: [{ type: "text", value }] }) as RootContent;
const typed = (...children: RootContent[]) => docOf({ type: "root", children });

const BODY = `# Order {#top}

Name: :field{name=who} and :kbd[Ctrl+S], a_b_c, 3 * 4.

::: note {.warn}
A *box* with **bold**.

::: figure
![Alt](asset:logo)
:::
:::

:: page-break

- one
  - ::: tip
    In a list.
    :::
- [x] done

> ::: note
> Quoted.
> :::

| Item | Count |
|:--|--:|
| a\\|b | :field{name=n type=number} |

\`\`\`
::: note
:field{name=code}
\`\`\`

<div>raw</div>

[a]: http://example.com
See [a] and &amp;amp; &lt;b&gt;.`;

describe("a .pmd's unsaved-edits backup", () => {
  const fixtures = readdirSync(FIXTURES).filter((f) => f.endsWith(".pmd"));
  it.each(fixtures)("%s comes back as it was", (name) => {
    const doc = fromPmd(readFileSync(path.join(FIXTURES, name), "utf8"));
    expect(held(restored(pmdBackupText(doc)))).toBe(held(doc));
  });

  it("keeps every mark of the format, in a backup from before this too", () => {
    const doc = fromPmd(fileOf(BODY));
    expect(held(doc)).toContain('"html","value":":field{name=who}"');
    expect(held(restored(pmdBackupText(doc)))).toBe(held(doc));
    expect(held(restored(saveMarkdown(doc, { math: false })))).toBe(held(doc));
  });

  it.each([
    "::: note",
    ":::",
    ":: page-break",
    "before\n::: note\nafter",
    ":field{name=who}",
    "a :kbd[x] b",
    "(:kbd[x])",
    "back\\:kbd[x] and \\\\:kbd[x]",
    "about ~5~ or so",
    "%PMD:end",
    "%PMD-0.1",
    "a\n%PMD:form\nb",
    "10:30, note: x, a:b",
  ])("keeps typed text as text: %j", (value) => {
    const doc = typed(text(value));
    const backup = pmdBackupText(doc);
    expect(held(restored(backup))).toBe(held(doc));
    const asMarkdown = new Y.Doc();
    loadMarkdown(asMarkdown, backup);
    expect(held(asMarkdown)).toBe(held(doc));
  });

  it("keeps braces at the end of a typed heading as text", () => {
    const doc = typed({
      type: "heading",
      depth: 2,
      children: [{ type: "text", value: "Set {#a}" }],
    });
    expect(held(restored(pmdBackupText(doc)))).toBe(held(doc));
  });

  // A save refuses each of these, so its backup is the only copy of the edit.
  it("keeps marks a save can't write", () => {
    const bold = (value: string) => ({ type: "strong", children: [{ type: "text", value }] });
    for (const children of [
      [bold("Note:"), { type: "text", value: "text" }],
      [bold("「重要」"), { type: "text", value: "です" }],
    ]) {
      const doc = typed({ type: "paragraph", children } as RootContent);
      expect(held(restored(pmdBackupText(doc)))).toBe(held(doc));
    }
  });

  it("keeps a table whose code holds a bar", () => {
    const cell = (child: object) => ({ type: "tableCell", children: [child] });
    const row = (child: object) => ({ type: "tableRow", children: [cell(child)] });
    const table = (code: object) =>
      typed({
        type: "table",
        align: [null],
        children: [row({ type: "text", value: "Op" }), row(code)],
      } as RootContent);
    const doc = table({ type: "inlineCode", value: "a|b" });
    expect(held(restored(pmdBackupText(doc)))).toBe(held(doc));
  });

  it("keeps the other cells and code of a table whose code holds a bar", () => {
    const back = held(restored("> | A | B |\n> | - | - |\n> | `a\\|*b*` | `c` |\n"));
    expect(back).toContain('"type":"table"');
    expect(back).toContain('"inlineCode","value":"a|*b*"');
    expect(back).toContain('"inlineCode","value":"c"');
    const code = "```\n| `a\\|b` |\n```\n";
    expect(held(restored(code))).toContain("| `a\\\\|b` |");
  });

  // What the next five held came back changed (the review of PR 3016).
  const code = (value: string) => ({ type: "code", value }) as RootContent;
  const inline = (value: string) => ({ type: "inlineCode", value });

  it.each(["%PMD:form", "\\%PMD:form", "- \\%PMD:form\n> %PMD:x"])(
    "keeps %j in code inside a quote and a list",
    (value) => {
      const item = { type: "listItem", spread: false, children: [code(value)] };
      const doc = typed(
        { type: "blockquote", children: [code(value)] } as RootContent,
        {
          type: "blockquote",
          children: [{ type: "list", ordered: true, start: 9, children: [item, item] }],
        } as RootContent,
      );
      expect(held(restored(pmdBackupText(doc)))).toBe(held(doc));
    },
  );

  it("keeps code with a barred backslash in a paragraph that starts with a bar", () => {
    const doc = typed({
      type: "paragraph",
      children: [{ type: "text", value: "|x see " }, inline("a\\|b")],
    } as RootContent);
    expect(held(restored(pmdBackupText(doc)))).toBe(held(doc));
  });

  it("does not take a paragraph that starts with code for a code block", () => {
    const row = (child: object) => ({
      type: "tableRow",
      children: [{ type: "tableCell", children: [child] }],
    });
    const doc = (cell: object) =>
      typed({ type: "paragraph", children: [inline("a`b``c")] } as RootContent, text("%PMD:x"), {
        type: "table",
        align: [null],
        children: [row({ type: "text", value: "Op" }), row(cell)],
      } as RootContent);
    const barred = doc(inline("a|b"));
    expect(held(restored(pmdBackupText(barred)))).toBe(held(barred));
  });

  it("keeps a table whose barred code follows a typed backslash", () => {
    const cells = (...children: object[]) => ({
      type: "tableRow",
      children: [{ type: "tableCell", children }],
    });
    const doc = (...cell: object[]) =>
      typed({
        type: "table",
        align: [null],
        children: [cells({ type: "text", value: "Path" }), cells(...cell)],
      } as RootContent);
    const barred = doc({ type: "text", value: "C:\\" }, inline("a|b"));
    expect(held(restored(pmdBackupText(barred)))).toBe(held(barred));
  });

  it.each(["a|b", "a\\|b", "|"])("keeps a directive in a cell whose text holds %j", (value) => {
    const cells = (child: object) => ({
      type: "tableRow",
      children: [{ type: "tableCell", children: [child] }],
    });
    const doc = typed({
      type: "table",
      align: [null],
      children: [cells(inline("Op")), cells({ type: "html", value: `:kbd[${value}]` })],
    } as RootContent);
    expect(held(restored(pmdBackupText(doc)))).toBe(held(doc));
  });

  it("does not take backticks in a raw block for a code block", () => {
    const back = held(
      restored("<pre>\n```\n</pre>\n\n| A |\n| - |\n| `a\\|b` |\n\n```\n| `c\\|d` |\n| - |\n```\n"),
    );
    expect(back).toContain('"inlineCode","value":"a|b"');
    expect(back).toContain("| `c\\\\|d` |");
  });

  it("keeps braces at the end of a heading with a line break in it", () => {
    const heading = (...children: object[]) =>
      typed({ type: "heading", depth: 1, children } as RootContent);
    const doc = heading(
      { type: "text", value: "Title" },
      { type: "break" },
      { type: "text", value: "Set {#a}" },
    );
    // A heading is written on one line.
    const line = heading({ type: "text", value: "Title Set {#a}" });
    expect(held(restored(pmdBackupText(doc)))).toBe(held(line));
  });

  it("keeps the spaces at the ends of code that holds a bar", () => {
    const back = (span: string) => held(restored(`| A |\n| - |\n| ${span} |\n`));
    expect(back("`  a\\|b`")).toContain('"inlineCode","value":"  a|b"');
    expect(back("`  a\\|b `")).toContain('"inlineCode","value":" a|b"');
  });

  it.each(["%PMD:end", "\\%PMD:form", "a\n\\\\%PMD:end\n::: note"])(
    "keeps a code block holding %j, and the box beside it",
    (value) => {
      const box = { type: "html", value: "::: note" } as RootContent;
      const doc = typed(box, { type: "code", value } as RootContent, text("After."));
      expect(held(restored(pmdBackupText(doc)))).toBe(held(doc));
    },
  );

  // What the Markdown writer does for other apps would change these in a `.pmd`.
  it.each([
    "[[<a@b.example>]]",
    "![$a\\*b$ and \\\\*c](p.png)",
    "| h |\n| - |\n| ![a\\|100](p.png) |",
    "[[p@2x.png]] and ~x~ \\~y\\~",
  ])("keeps %j as the file had it", (body) => {
    const doc = fromPmd(fileOf(body));
    expect(held(restored(pmdBackupText(doc)))).toBe(held(doc));
  });

  it("keeps braces typed after a key as text", () => {
    const key = { type: "html", value: ":kbd[x]" };
    const doc = typed({
      type: "paragraph",
      children: [key, { type: "text", value: "{a=b}" }],
    } as RootContent);
    expect(held(restored(pmdBackupText(doc)))).toBe(held(doc));
  });
});

describe("restoring it into the open document", () => {
  const opened = async (body: string) => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "pmd-backup-")), "a.pmd");
    await fs.writeFile(file, fileOf(body).replace("%PMD:end\n", "%PMD:form\nwho: Ann\n%PMD:end\n"));
    const { documentId: id } = await openFromDisk(file);
    const doc = getOrCreateDocument(id);
    return { file, id, doc, fragment: doc.getXmlFragment("default") };
  };
  const versions = (file: string) => listDocBackups(file, resolveAppDataDir());

  it("a save then writes the boxes and the fields, and keeps the answer", async () => {
    const { file, id, doc, fragment } = await opened(
      "Name: :field{name=who}\n\n::: note\nBox :kbd[x] text\n:::\n\nOne.\n\nTwo.",
    );
    const dropLast = () => withBrowser(doc, () => fragment.delete(fragment.length - 1, 1));
    dropLast();
    await saveDocumentToDisk(id, "manual");
    const [saved] = await versions(file);
    dropLast();
    await restoreDocumentFromBackup(id, saved.name, { keepUnsavedEdits: true });
    const kept = (await versions(file)).find((b) => b.kind === "unsaved");
    if (!kept) throw new Error("the unsaved edits were not kept");
    await restoreDocumentFromBackup(id, kept.name);
    await saveDocumentToDisk(id, "manual");
    expect(await fs.readFile(file, "utf8")).toBe(
      fileOf("Name: :field{name=who}\n\n::: note\nBox :kbd[x] text\n:::").replace(
        "%PMD:end\n",
        "%PMD:form\nwho: Ann\n%PMD:end\n",
      ),
    );
  });

  it("one kept by an earlier version can start with a typed file header", async () => {
    const { file, id, doc } = await opened("One.");
    await snapshotUnsavedEdits(file, "%PMD-0.1\n\n::: note\n\nTwo.\n\n:::\n", {
      appDataDir: resolveAppDataDir(),
    });
    const [kept] = await versions(file);
    await restoreDocumentFromBackup(id, kept.name);
    expect(held(doc)).toContain('"text","value":"%PMD-0.1"');
    expect(held(doc)).toContain('"html","value":"::: note"');
  });

  it("one of text that older rules read does not escape the file's own marks", async () => {
    const { file, id, doc } = await opened("One.\n\n:::note\n\nTwo.\n\n:::");
    await snapshotUnsavedEdits(file, "One, edited.\n\n\\:::note\n\nTwo.\n\n:::\n", {
      appDataDir: resolveAppDataDir(),
    });
    const [kept] = await versions(file);
    await restoreDocumentFromBackup(id, kept.name);
    expect(held(doc)).toContain('"text","value":":::note"');
    await saveDocumentToDisk(id, "manual");
    expect(await fs.readFile(file, "utf8")).toContain("One, edited.\n\n:::note\n\nTwo.");
  });

  it("one of today's text is taken as it is, and shows nothing of how it was read", async () => {
    const { file, id, doc, fragment } = await opened("One.\n\n:::note\n\nTwo.\n\n:::");
    withBrowser(doc, () => {
      const line = new Y.XmlElement("paragraph");
      line.insert(0, [new Y.XmlText(":::note")]);
      fragment.delete(1, 1);
      fragment.insert(1, [line]);
    });
    const before = held(doc);
    const disk = await fs.readFile(file, "utf8");
    await openFromDisk(file, { force: true, keepUnsavedEdits: {} });
    const [kept] = await versions(file);
    await restoreDocumentFromBackup(id, kept.name);
    expect(held(doc)).toBe(before);
    expect(await fs.readFile(file, "utf8")).toBe(disk);
    await saveDocumentToDisk(id, "manual");
    expect(await fs.readFile(file, "utf8")).toContain("One.\n\n\\:::note\n\nTwo.");
  });

  // A .pmd can't hold it as quotes either, and read as Markdown every box would be text.
  it("text nested past what a .pmd can hold does not cost the boxes", () => {
    const back = held(restored(`${"> ".repeat(40)}deep *x*\n\n::: note\nA\n:::\n`));
    expect(back).toContain("deep *x*");
    expect(back).toContain('"html","value":"::: note"');
  });
});
