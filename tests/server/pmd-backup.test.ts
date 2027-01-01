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
import { docBackupSnapshotPath, listDocBackups } from "../../src/server/file-io/doc-backup.js";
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
    const back = restored(pmdBackupText(table({ type: "inlineCode", value: "a|b" })));
    expect(held(back)).toBe(held(table({ type: "text", value: "a|b" })));
  });

  // Kept by 1.6.0 and before, whose `|` the .pmd reader doesn't take in code.
  it("keeps the other cells and code of a table whose code holds a bar", () => {
    const back = held(restored("> | A | B |\n> | - | - |\n> | `a\\|*b*` | `c` |\n"));
    expect(back).toContain('"type":"table"');
    expect(back).toContain('"text","value":"a|*b*"');
    expect(back).toContain('"inlineCode","value":"c"');
    const code = "```\n| `a\\|b` |\n```\n";
    expect(held(restored(code))).toContain("| `a\\\\|b` |");
  });

  it.each(["%PMD:end", "\\%PMD:form", "a\n\\\\%PMD:end\n::: note"])(
    "keeps a code block holding %j, and the box beside it",
    (value) => {
      const box = { type: "html", value: "::: note" } as RootContent;
      const doc = typed(box, { type: "code", value } as RootContent, text("After."));
      expect(held(restored(pmdBackupText(doc)))).toBe(held(doc));
    },
  );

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

  it("one nested past what the .pmd reader follows is read as Markdown", async () => {
    const { file, id, doc, fragment } = await opened("One.\n\nTwo.");
    withBrowser(doc, () => fragment.delete(1, 1));
    await saveDocumentToDisk(id, "manual");
    withBrowser(doc, () => fragment.insert(1, [new Y.XmlElement("horizontalRule")]));
    const [saved] = await versions(file);
    await restoreDocumentFromBackup(id, saved.name, { keepUnsavedEdits: true });
    const kept = (await versions(file)).find((b) => b.kind === "unsaved");
    const at = kept && docBackupSnapshotPath(file, resolveAppDataDir(), kept.name);
    if (!at) throw new Error("the unsaved edits were not kept");
    await fs.writeFile(at, `${"> ".repeat(40)}deep *x*\n`);
    await restoreDocumentFromBackup(id, kept.name);
    expect(held(doc)).toContain('"emphasis"');
  });
});
